import mongoose from 'mongoose';
import Container, { CONTAINER_STAGES, LIVE, stageFilter } from '../models/Container.js';
import Depot from '../models/Depot.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { toDate } from '../utils/dates.js';
import { containerNoProblem } from '../utils/validators.js';
import { runInBranch } from '../utils/branchModel.js';
import { BRANCH_CODES } from '../utils/branches.js';
import { checkContainerNoFree, containerHistory, containersElsewhere } from '../utils/containerTrips.js';

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const POPULATE = [
  { path: 'depot', select: 'name location', populate: { path: 'location', select: 'code name' } },
  { path: 'booking', select: 'bookingNo doNo refNo' },
];
// Fields that cannot change while the container is out of its depot for a booking.
const LOCKED_WHEN_OUT = [
  ['containerNo', 'Container No'],
  ['size', 'Size'],
  ['containerType', 'Type'],
  ['depot', 'Depot'],
];

const findOr404 = async (id) => {
  const container = mongoose.isValidObjectId(id) && (await Container.findById(id));
  if (!container) throw new AppError('Container not found', 404);
  return container;
};

/** Only the container's current record can change; past trips stay as they were for old BLs and invoices. */
const findLiveOr404 = async (id) => {
  const container = await findOr404(id);
  if (container.live === false) throw new AppError(`This is a past trip of ${container.containerNo} and cannot change`, 409);
  return container;
};

/** Builds the stored fields from the form; the line is always FIVEM SHIPPING. */
function cleanContainer(body) {
  const data = {
    containerNo: String(body.containerNo || '').trim().toUpperCase(),
    size: String(body.size || ''),
    containerType: String(body.containerType || ''),
    depot: body.depot || null,
    purchaseDate: toDate(body.purchaseDate, 'Purchase Date'),
    inDate: toDate(body.inDate, 'In Date'),
  };
  const errors = [];
  const noProblem = containerNoProblem(data.containerNo);
  if (noProblem) errors.push(noProblem);
  if (data.depot && !mongoose.isValidObjectId(data.depot)) errors.push('Depot is not valid');
  if (data.purchaseDate && data.inDate && data.inDate < data.purchaseDate) {
    errors.push('In Date cannot be before the Purchase Date');
  }
  if (errors.length) throw new AppError(errors.join('. '), 400, errors);
  return data;
}

/** A container number may be live only once across all branches. */
const checkUnique = (containerNo, excludeId) => checkContainerNoFree(containerNo, excludeId);

async function checkDepot(depotId) {
  if (depotId && !(await Depot.exists({ _id: depotId }))) throw new AppError('The chosen Depot no longer exists');
}

/**
 * GET /api/containers?search=&depot=&location=&size=&type=&status=&page=&limit=
 * Also returns how many of the matching containers are at each stage (ignoring the status filter).
 */
export const listContainers = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 100);
  const filter = { ...LIVE }; // past trips are not stock
  const search = String(req.query.search || '').trim();
  if (search) filter.containerNo = { $regex: escapeRegex(search), $options: 'i' };
  if (mongoose.isValidObjectId(req.query.depot)) filter.depot = new mongoose.Types.ObjectId(req.query.depot);
  else if (mongoose.isValidObjectId(req.query.location)) {
    filter.depot = { $in: await Depot.find({ location: req.query.location }).distinct('_id') };
  }
  if (req.query.size) filter.size = String(req.query.size);
  if (req.query.type) filter.containerType = String(req.query.type);
  // status here is the stage the screens show: Available, Depot Out, Port In or Sailed.
  const withStatus = CONTAINER_STAGES.includes(req.query.status) ? { ...filter, ...stageFilter(req.query.status) } : filter;

  const [data, total, counts, elsewhere] = await Promise.all([
    Container.find(withStatus)
      .sort({ containerNo: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate(POPULATE)
      .lean(),
    Container.countDocuments(withStatus),
    Container.aggregate([
      { $match: filter },
      {
        $group: {
          _id: {
            $cond: [
              { $ne: ['$status', 'Depot Out'] },
              '$status',
              { $cond: [{ $ne: [{ $ifNull: ['$sailDate', null] }, null] }, 'Sailed', { $cond: [{ $ne: [{ $ifNull: ['$portInDate', null] }, null] }, 'Port In', 'Depot Out'] }] },
            ],
          },
          n: { $sum: 1 },
        },
      },
    ]),
    // "This container is in Dubai – depot X": the same number at another branch (view only).
    search.length >= 4 ? containersElsewhere(search) : [],
  ]);
  const count = (s) => counts.find((c) => c._id === s)?.n || 0;
  res.json({
    data,
    total,
    page,
    limit,
    pages: Math.max(Math.ceil(total / limit), 1),
    counts: { available: count('Available'), depotOut: count('Depot Out'), portIn: count('Port In'), sailed: count('Sailed') },
    elsewhere,
  });
});

/** GET /api/containers/history/:containerNo: every move of the container, in all branches. */
export const getContainerHistory = asyncHandler(async (req, res) => {
  const no = String(req.params.containerNo || '').trim().toUpperCase();
  const history = await containerHistory(no);
  if (!history.events.length) throw new AppError(`No history for container ${no}`, 404);
  res.json(history);
});

export const getContainer = asyncHandler(async (req, res) => {
  const container = await findOr404(req.params.id);
  await container.populate(POPULATE);
  res.json(container);
});

/** POST (Admin): a new container starts as Available in its depot. */
export const createContainer = asyncHandler(async (req, res) => {
  const data = cleanContainer(req.body);
  await Promise.all([checkUnique(data.containerNo), checkDepot(data.depot)]);
  const container = await Container.create({ ...data, createdBy: req.user._id, updatedBy: req.user._id });
  res.status(201).json(container);
});

/** PUT (Admin): while a container is out for a booking, its number, size, type and depot are locked. */
export const updateContainer = asyncHandler(async (req, res) => {
  const container = await findLiveOr404(req.params.id);
  const data = cleanContainer(req.body);
  if (container.status === 'Depot Out') {
    const changed = LOCKED_WHEN_OUT.filter(([k]) => String(data[k] ?? '') !== String(container[k] ?? '')).map(([, l]) => l);
    if (changed.length) {
      await container.populate('booking', 'bookingNo');
      throw new AppError(
        `${container.containerNo} is out of the depot for booking ${container.booking?.bookingNo || ''}. ` +
          `${changed.join(', ')} cannot change until it is put back in Container Depot Out.`,
        409
      );
    }
  }
  await Promise.all([checkUnique(data.containerNo, container._id), checkDepot(data.depot)]);
  const oldNo = container.containerNo;
  container.set(data);
  container.updatedBy = req.user._id;
  await container.save();
  // A corrected number also goes on its past trips, so its history stays together.
  if (oldNo !== container.containerNo) {
    for (const code of BRANCH_CODES) {
      await runInBranch(code, async () => await Container.updateMany({ containerNo: oldNo, live: false }, { $set: { containerNo: container.containerNo } }));
    }
  }
  res.json(container);
});

/** DELETE (Admin): not while the container is out for a booking. */
export const deleteContainer = asyncHandler(async (req, res) => {
  const container = await findLiveOr404(req.params.id);
  if (container.status === 'Depot Out') {
    await container.populate('booking', 'bookingNo');
    throw new AppError(
      `${container.containerNo} is out of the depot for booking ${container.booking?.bookingNo || ''} and cannot be deleted`,
      409
    );
  }
  await container.deleteOne();
  res.json({ message: `Container ${container.containerNo} deleted` });
});
