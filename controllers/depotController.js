import mongoose from 'mongoose';
import Depot from '../models/Depot.js';
import Port from '../models/Port.js';
import Container, { LIVE } from '../models/Container.js';
import Booking from '../models/Booking.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery, paginate, pick } from '../utils/listQuery.js';

const EDITABLE = ['name', 'location', 'address', 'phone', 'email'];
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const findOr404 = async (id) => {
  const depot = await Depot.findById(id);
  if (!depot) throw new AppError('Depot not found', 404);
  return depot;
};

/** The location must exist in Port Master, and a depot name is used once per location. */
async function checkDepot({ name, location }, excludeId) {
  if (!location) return; // schema validation reports a missing location
  if (!mongoose.isValidObjectId(location)) throw new AppError('Location is not valid');
  const port = await Port.findById(location).select('name').lean();
  if (!port) throw new AppError('The chosen Location no longer exists in Port Master');
  const n = String(name || '').trim();
  if (!n) return;
  const taken = await Depot.exists({
    location,
    name: { $regex: `^${escapeRegex(n)}$`, $options: 'i' },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  });
  if (taken) throw new AppError(`Depot ${n.toUpperCase()} already exists at ${port.name}`, 409);
}

/** How many containers each depot holds, as { depotId: { available, out } }. */
async function stockByDepot(depotIds) {
  const rows = await Container.aggregate([
    { $match: { ...LIVE, depot: { $in: depotIds } } },
    { $group: { _id: { depot: '$depot', status: '$status' }, n: { $sum: 1 } } },
  ]);
  const out = new Map();
  for (const r of rows) {
    const key = String(r._id.depot);
    const s = out.get(key) || { available: 0, out: 0 };
    if (r._id.status === 'Available') s.available += r.n;
    else s.out += r.n;
    out.set(key, s);
  }
  return out;
}

/** GET /api/depots?search=&location=&page=&limit= — search covers the depot and its location's name or code. */
export const listDepots = asyncHandler(async (req, res) => {
  const q = parseListQuery(req.query, ['name', 'address', 'phone', 'email']);
  const search = String(req.query.search || '').trim();
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    const portIds = await Port.find({ $or: [{ name: rx }, { code: rx }] }).distinct('_id');
    q.filter = { $or: [...q.filter.$or, { location: { $in: portIds } }] };
  }
  if (mongoose.isValidObjectId(req.query.location)) q.filter.location = req.query.location;
  const result = await paginate(Depot, q, { name: 1 });
  await Depot.populate(result.data, { path: 'location', select: 'code name type' });
  const stock = await stockByDepot(result.data.map((d) => d._id));
  res.json({
    ...result,
    data: result.data.map((d) => ({ ...d.toObject(), ...(stock.get(String(d._id)) || { available: 0, out: 0 }) })),
  });
});

/** GET /api/depots/options — every depot with its location, for dropdowns. */
export const depotOptions = asyncHandler(async (_req, res) => {
  const data = await Depot.find()
    .select('name location')
    .populate('location', 'code name')
    .sort({ name: 1 })
    .collation({ locale: 'en', numericOrdering: true })
    .lean();
  res.json({ data, total: data.length });
});

export const getDepot = asyncHandler(async (req, res) => {
  res.json(await findOr404(req.params.id));
});

export const createDepot = asyncHandler(async (req, res) => {
  const data = pick(req.body, EDITABLE);
  await checkDepot(data);
  const depot = await Depot.create({ ...data, createdBy: req.user._id, updatedBy: req.user._id });
  res.status(201).json(depot);
});

export const updateDepot = asyncHandler(async (req, res) => {
  const depot = await findOr404(req.params.id);
  const data = pick(req.body, EDITABLE);
  const merged = { name: data.name ?? depot.name, location: data.location ?? String(depot.location) };
  await checkDepot(merged, depot._id);
  // Moving a depot to another location would put its containers and bookings at the wrong port.
  if (String(merged.location) !== String(depot.location)) {
    const [containers, bookings] = await Promise.all([
      Container.countDocuments({ depot: depot._id }),
      Booking.countDocuments({ 'lines.depotId': depot._id }),
    ]);
    if (containers || bookings) {
      throw new AppError(
        `The location of ${depot.name} cannot change: it has ${containers} container(s) and is used on ${bookings} booking(s)`,
        409
      );
    }
  }
  depot.set(data);
  depot.updatedBy = req.user._id;
  await depot.save();
  res.json(depot);
});

/** DELETE (Admin): not while containers belong to it or bookings use it. */
export const deleteDepot = asyncHandler(async (req, res) => {
  const depot = await findOr404(req.params.id);
  const [containers, bookings] = await Promise.all([
    Container.countDocuments({ depot: depot._id }),
    Booking.countDocuments({ 'lines.depotId': depot._id }),
  ]);
  if (containers || bookings) {
    const why = [containers && `${containers} container(s) belong to it`, bookings && `${bookings} booking(s) use it`]
      .filter(Boolean)
      .join(' and ');
    throw new AppError(`${depot.name} cannot be deleted: ${why}`, 409);
  }
  await depot.deleteOne();
  res.json({ message: `${depot.name} deleted` });
});
