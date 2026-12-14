import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import BillOfLading from '../models/BillOfLading.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { toDate, fmtDay } from '../utils/dates.js';

// Export → Container Depot Out: take FIVEM's empty containers out of the depot for a booking line.

const LEG_KEYS = ['inlandFrom', 'portOfLoading', 'transhipment1', 'transhipment2', 'transhipment3', 'portOfDestination', 'inlandTo'];
const CONTAINER_FIELDS = 'containerNo size containerType depot line inDate outDate portDoNo booking bookingLine status portInDate sailDate';

const ids = (list, label) => {
  if (!Array.isArray(list) || !list.length) throw new AppError(`Choose at least one container to ${label}`);
  if (list.length > 500) throw new AppError('Too many containers at once (500 at most)');
  if (!list.every((id) => mongoose.isValidObjectId(id))) throw new AppError('A chosen container is not valid');
  return [...new Set(list.map(String))];
};

async function findBooking(id) {
  const booking = mongoose.isValidObjectId(id) && (await Booking.findById(id));
  if (!booking) throw new AppError('Booking not found', 404);
  return booking;
}

/** GET /api/depot-out/bookings — bookings that have a container line with a depot, for the three pickers. */
export const depotOutBookings = asyncHandler(async (_req, res) => {
  const data = await Booking.find({ 'lines.depotId': { $ne: null }, status: { $ne: 'Cancelled' } })
    .select('bookingNo doNo refNo bookingDate')
    .sort({ bookingDate: -1, createdAt: -1 })
    .limit(2000)
    .lean();
  res.json({ data });
});

/**
 * GET /api/depot-out/:bookingId?line=<lineId>
 * The booking's details, its lines with how many containers are out for each, and for the chosen line
 * (default: the first line with a depot) the available containers and the containers already out.
 */
export const depotOutDetails = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.bookingId)) throw new AppError('Booking not found', 404);
  const booking = await Booking.findById(req.params.bookingId)
    .populate([
      { path: 'bookingParty', select: 'partyCode partyName' },
      ...LEG_KEYS.map((k) => ({ path: `${k}.place`, select: 'code name' })),
      { path: 'lines.vessel', select: 'vesselCode vesselName' },
      { path: 'lines.depotId', select: 'name' },
    ])
    .lean();
  if (!booking) throw new AppError('Booking not found', 404);

  const outRows = await Container.aggregate([
    { $match: { booking: booking._id, status: 'Depot Out' } },
    { $group: { _id: '$bookingLine', n: { $sum: 1 } } },
  ]);
  const outByLine = Object.fromEntries(outRows.map((r) => [String(r._id), r.n]));
  const lines = booking.lines.map((l, i) => ({ ...l, no: i + 1, outCount: outByLine[String(l._id)] || 0 }));

  const line =
    lines.find((l) => String(l._id) === String(req.query.line) && l.depotId) || lines.find((l) => l.depotId) || null;

  let available = [];
  let out = [];
  if (line) {
    [available, out] = await Promise.all([
      Container.find({
        status: 'Available',
        depot: line.depotId._id,
        size: line.size,
        containerType: line.containerType,
      })
        .select(CONTAINER_FIELDS)
        .populate('depot', 'name')
        .sort({ inDate: 1, containerNo: 1 })
        .lean(),
      Container.find({ booking: booking._id, bookingLine: line._id, status: 'Depot Out' })
        .select(`${CONTAINER_FIELDS} outBy`)
        .populate([
          { path: 'depot', select: 'name' },
          { path: 'outBy', select: 'name' },
        ])
        .sort({ outDate: 1, containerNo: 1 })
        .lean(),
    ]);
  }
  res.json({ booking: { ...booking, lines }, line, available, out });
});

/**
 * POST /api/depot-out/:bookingId/out  { lineId, containers: [id], outDate, portDoNo }
 * Every chosen container must still be Available in the line's depot with the line's size and type,
 * and the line cannot get more containers than its quantity.
 */
export const takeOut = asyncHandler(async (req, res) => {
  const booking = await findBooking(req.params.bookingId);
  if (booking.status === 'Cancelled') throw new AppError(`Booking ${booking.bookingNo} is cancelled`);
  const line = booking.lines.id(req.body.lineId);
  if (!line) throw new AppError('Choose a container line of this booking');
  if (!line.depotId) throw new AppError('This container line has no depot. Choose its depot in Booking Shipment first.');
  const chosen = ids(req.body.containers, 'take out');
  const outDate = toDate(req.body.outDate, 'Out Date');
  if (!outDate) throw new AppError('Out Date is required');
  const portDoNo = String(req.body.portDoNo || '').trim().slice(0, 30);

  const already = await Container.countDocuments({ booking: booking._id, bookingLine: line._id, status: 'Depot Out' });
  if (already + chosen.length > line.quantity) {
    const left = Math.max(line.quantity - already, 0);
    throw new AppError(
      `This line needs ${line.quantity} container(s) and ${already} are already out, so only ${left} more can be taken out`
    );
  }

  const match = {
    _id: { $in: chosen },
    status: 'Available',
    depot: line.depotId,
    size: line.size,
    containerType: line.containerType,
  };
  const ok = await Container.find(match).select('containerNo').lean();
  if (ok.length !== chosen.length) {
    throw new AppError(
      `${chosen.length - ok.length} of the chosen containers are no longer available in this depot for ${line.size}${line.containerType}. Press Refresh and choose again.`,
      409
    );
  }
  const { modifiedCount } = await Container.updateMany(match, {
    $set: { status: 'Depot Out', booking: booking._id, bookingLine: line._id, outDate, portDoNo, outBy: req.user._id },
  });
  res.json({ message: `${modifiedCount} container(s) taken out of the depot for booking ${booking.bookingNo}` });
});

/** POST /api/depot-out/:bookingId/back  { containers: [id] } — puts containers back as Available. */
export const putBack = asyncHandler(async (req, res) => {
  const booking = await findBooking(req.params.bookingId);
  const chosen = ids(req.body.containers, 'put back');
  // A container that reached the port must have its Port In undone first (Export → Container Port IN, Admin).
  const atPort = await Container.find({ _id: { $in: chosen }, portInDate: { $ne: null } }).select('containerNo portInDate').lean();
  if (atPort.length) {
    throw new AppError(
      `${atPort.map((c) => `${c.containerNo} was ported in on ${fmtDay(c.portInDate)}`).join(', ')}. An Admin must undo its Port In on Container Port IN before it can be put back.`,
      409
    );
  }
  // A container on a Bill of Lading must come off the BL first (Bill of Lading → Split or Merge BL).
  const onBl = await BillOfLading.find({ 'containers.container': { $in: chosen } }).select('blNo containers.container containers.containerNo').lean();
  if (onBl.length) {
    const which = onBl.flatMap((bl) =>
      bl.containers.filter((c) => chosen.includes(String(c.container))).map((c) => `${c.containerNo} is on BL ${bl.blNo}`)
    );
    throw new AppError(`${which.join(', ')}. Take it off the BL on Split or Merge BL before putting it back.`, 409);
  }
  const { modifiedCount } = await Container.updateMany(
    { _id: { $in: chosen }, booking: booking._id, status: 'Depot Out' },
    {
      $set: {
        status: 'Available', booking: null, bookingLine: null, outDate: null, portDoNo: '', outBy: null,
        portInDate: null, portInBy: null, sailDate: null, sailBy: null, sailVessel: null, sailVoyage: '', updatedBy: req.user._id,
      },
    }
  );
  if (!modifiedCount) throw new AppError('None of the chosen containers are out for this booking. Press Refresh.', 409);
  res.json({ message: `${modifiedCount} container(s) put back as Available` });
});
