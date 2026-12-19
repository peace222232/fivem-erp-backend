import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { toDate, todayLocal, fmtDay } from '../utils/dates.js';
import { finalBlsHolding } from '../utils/blReady.js';

// Export → Container Port IN: the day a container taken out of the depot reaches the port.
// Left list: out of the depot, not at the port yet. Right list: at the port, not sailed yet.

const LIMIT = 1000;
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FIELDS = 'containerNo size containerType booking bookingLine outDate portInDate portInBy';

/** A list of container ids from the request: 1 to 500, each valid. */
export function pickIds(list, label) {
  if (!Array.isArray(list) || !list.length) throw new AppError(`Choose at least one container to ${label}`);
  if (list.length > 500) throw new AppError('Too many containers at once (500 at most)');
  if (!list.every((id) => mongoose.isValidObjectId(id))) throw new AppError('A chosen container is not valid');
  return [...new Set(list.map(String))];
}

/** A date from the request: required, not in the future (India time). */
export function pickDate(v, label) {
  const date = toDate(v, label);
  if (!date) throw new AppError(`${label} is required`);
  if (date > todayLocal()) throw new AppError(`${label} cannot be in the future`);
  return date;
}

/** Each container with its booking's number and its line's vessel, voyage and cut-off. */
export async function withBookingInfo(containers) {
  const bookingIds = [...new Set(containers.map((c) => String(c.booking)))];
  const bookings = await Booking.find({ _id: { $in: bookingIds } })
    .select('bookingNo status lines._id lines.vessel lines.voyage lines.cutOffDate lines.cutOffTime portOfDestination')
    .populate([
      { path: 'lines.vessel', select: 'vesselName' },
      { path: 'portOfDestination.place', select: 'code name' },
    ])
    .lean();
  const byId = new Map(bookings.map((b) => [String(b._id), b]));
  return containers.map((c) => {
    const b = byId.get(String(c.booking));
    const line = b?.lines.find((l) => String(l._id) === String(c.bookingLine));
    return {
      ...c,
      bookingNo: b?.bookingNo || '',
      vesselName: line?.vessel?.vesselName || '',
      voyage: line?.voyage || '',
      cutOffDate: line?.cutOffDate || null,
      cutOffTime: line?.cutOffTime || '',
      pod: b?.portOfDestination?.place?.name || '',
    };
  });
}

/** GET /api/port-in/bookings: bookings with containers waiting for Port In or at the port, for the Booking No picker. */
export const portInBookings = asyncHandler(async (_req, res) => {
  const rows = await Container.aggregate([
    { $match: { status: 'Depot Out', booking: { $ne: null }, sailDate: null } },
    {
      $group: {
        _id: '$booking',
        waiting: { $sum: { $cond: [{ $eq: ['$portInDate', null] }, 1, 0] } },
        portedIn: { $sum: { $cond: [{ $eq: ['$portInDate', null] }, 0, 1] } },
      },
    },
  ]);
  const bookings = await Booking.find({ _id: { $in: rows.map((r) => r._id) } }).select('bookingNo bookingDate').lean();
  const counts = new Map(rows.map((r) => [String(r._id), r]));
  const data = bookings
    .map((b) => ({ ...b, waiting: counts.get(String(b._id))?.waiting || 0, portedIn: counts.get(String(b._id))?.portedIn || 0 }))
    .sort((a, b) => String(b.bookingDate).localeCompare(String(a.bookingDate)));
  res.json({ data });
});

/** GET /api/port-in?booking=&search=: { waiting, portedIn } */
export const portInLists = asyncHandler(async (req, res) => {
  const filter = { status: 'Depot Out', booking: { $ne: null }, sailDate: null };
  if (req.query.booking) {
    if (!mongoose.isValidObjectId(req.query.booking)) throw new AppError('Booking not found', 404);
    filter.booking = new mongoose.Types.ObjectId(String(req.query.booking));
  }
  const search = String(req.query.search || '').trim();
  if (search) filter.containerNo = { $regex: escapeRegex(search), $options: 'i' };

  const [waiting, portedIn] = await Promise.all([
    Container.find({ ...filter, portInDate: null }).select(FIELDS).sort({ outDate: 1, containerNo: 1 }).limit(LIMIT).lean(),
    Container.find({ ...filter, portInDate: { $ne: null } })
      .select(FIELDS)
      .populate('portInBy', 'name')
      .sort({ portInDate: -1, containerNo: 1 })
      .limit(LIMIT)
      .lean(),
  ]);
  res.json({ waiting: await withBookingInfo(waiting), portedIn: await withBookingInfo(portedIn), limit: LIMIT });
});

/** POST /api/port-in  { containers: [id], portInDate } */
export const portIn = asyncHandler(async (req, res) => {
  const chosen = pickIds(req.body.containers, 'port in');
  const portInDate = pickDate(req.body.portInDate, 'Port In Date');

  const found = await Container.find({ _id: { $in: chosen } }).select('containerNo status booking portInDate outDate').lean();
  const problems = [];
  for (const c of found) {
    if (c.status !== 'Depot Out' || !c.booking) problems.push(`${c.containerNo} is not out of the depot for a booking`);
    else if (c.portInDate) problems.push(`${c.containerNo} is already ported in (${fmtDay(c.portInDate)})`);
    else if (c.outDate && portInDate < c.outDate) {
      problems.push(`${c.containerNo} left the depot on ${fmtDay(c.outDate)}, so Port In Date cannot be earlier`);
    }
  }
  if (found.length !== chosen.length) problems.push(`${chosen.length - found.length} chosen container(s) no longer exist`);
  if (problems.length) throw new AppError(`${problems.join('. ')}. Press Refresh and try again.`, 409, problems);

  const { modifiedCount } = await Container.updateMany(
    { _id: { $in: chosen }, status: 'Depot Out', portInDate: null },
    { $set: { portInDate, portInBy: req.user._id } }
  );
  res.json({ message: `${modifiedCount} container(s) ported in on ${fmtDay(portInDate)}` });
});

/** POST /api/port-in/undo (Admin)  { containers: [id] }: back to "waiting for Port In"; not once sailed. */
export const undoPortIn = asyncHandler(async (req, res) => {
  const chosen = pickIds(req.body.containers, 'undo');
  const sailed = await Container.find({ _id: { $in: chosen }, sailDate: { $ne: null } }).select('containerNo').lean();
  if (sailed.length) {
    throw new AppError(
      `${sailed.map((c) => c.containerNo).join(', ')} already sailed. Undo it on Vessel Sailing first.`,
      409
    );
  }
  const finals = await finalBlsHolding(chosen);
  if (finals.length) {
    throw new AppError(`Port In cannot be undone while the BL is RFS or SOB. Change it back to DRAFT first. ${finals.join('; ')}`, 409);
  }
  const { modifiedCount } = await Container.updateMany(
    { _id: { $in: chosen }, status: 'Depot Out', portInDate: { $ne: null } },
    { $set: { portInDate: null, portInBy: null } }
  );
  if (!modifiedCount) throw new AppError('None of the chosen containers are ported in. Press Refresh.', 409);
  res.json({ message: `Port In undone for ${modifiedCount} container(s)` });
});
