import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import Vessel from '../models/Vessel.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { fmtDay } from '../utils/dates.js';
import { pickIds, pickDate, withBookingInfo } from './portInController.js';
import { finalBlsHolding } from '../utils/blReady.js';
import { tsArrivedHolding } from '../utils/transhipment.js';

// Export → Vessel Sailing: the day a vessel leaves with the containers that were ported in for it.
// A container belongs to the vessel and voyage of its booking line. When every container a booking needs
// has sailed, the booking becomes Done; undoing a sailing puts a Done booking back to Pending.

const ROUTE = [
  ['icdFrom', 'inlandFrom'],
  ['pol', 'portOfLoading'],
  ['ts1', 'transhipment1'],
  ['ts2', 'transhipment2'],
  ['ts3', 'transhipment3'],
  ['fpod', 'portOfDestination'],
  ['icdTo', 'inlandTo'],
];
const FIELDS = 'containerNo size containerType booking bookingLine outDate portInDate sailDate sailBy';

function pickVoyage(q) {
  if (!mongoose.isValidObjectId(q.vessel)) throw new AppError('Choose a vessel');
  const voyage = String(q.voyage || '').trim();
  if (!voyage) throw new AppError('Choose a voyage');
  return { vessel: new mongoose.Types.ObjectId(String(q.vessel)), voyage };
}

/** The bookings with a line on this vessel and voyage, and the ids of those lines. */
async function voyageBookings(vessel, voyage) {
  const bookings = await Booking.find({ lines: { $elemMatch: { vessel, voyage } } })
    .select(`bookingNo status lines._id lines.vessel lines.voyage ${ROUTE.map(([, k]) => `${k}.place`).join(' ')}`)
    .populate(ROUTE.map(([, k]) => ({ path: `${k}.place`, select: 'code name' })))
    .lean();
  const lineIds = bookings.flatMap((b) =>
    b.lines.filter((l) => String(l.vessel) === String(vessel) && l.voyage === voyage).map((l) => l._id)
  );
  return { bookings, lineIds };
}

/** Each route box: the place, or every different place joined with " / " when the bookings differ. */
function routeOf(bookings) {
  return Object.fromEntries(
    ROUTE.map(([key, leg]) => {
      const names = [...new Set(bookings.map((b) => b[leg]?.place && `${b[leg].place.name} (${b[leg].place.code})`).filter(Boolean))];
      return [key, names.join(' / ')];
    })
  );
}

/**
 * Pending bookings whose containers have all sailed become Done; with `undo`, Done bookings that no longer
 * have every container sailed go back to Pending. Returns the booking numbers that changed.
 */
async function updateBookingStatus(bookingIds, userId, undo = false) {
  const bookings = await Booking.find({ _id: { $in: bookingIds }, status: undo ? 'Done' : 'Pending' }).select('bookingNo lines.quantity');
  const changed = [];
  for (const b of bookings) {
    const needed = b.lines.reduce((n, l) => n + (l.quantity || 0), 0);
    const sailed = await Container.countDocuments({ booking: b._id, status: 'Depot Out', sailDate: { $ne: null } });
    const allSailed = needed > 0 && sailed >= needed;
    if (allSailed === undo) continue;
    await Booking.updateOne({ _id: b._id }, { $set: { status: undo ? 'Pending' : 'Done', updatedBy: userId } });
    changed.push(b.bookingNo);
  }
  return changed;
}

/**
 * GET /api/vessel-sailing/vessels: every vessel and voyage that has containers out for a booking,
 * with how many are not ported in yet, waiting to sail, and sailed.
 */
export const sailingVessels = asyncHandler(async (_req, res) => {
  const containers = await Container.find({ status: 'Depot Out', booking: { $ne: null } })
    .select('booking bookingLine portInDate sailDate sailVessel sailVoyage')
    .lean();
  const bookings = await Booking.find({ _id: { $in: [...new Set(containers.map((c) => String(c.booking)))] } })
    .select('lines._id lines.vessel lines.voyage')
    .lean();
  const lineOf = new Map(bookings.flatMap((b) => b.lines.map((l) => [String(l._id), l])));

  const groups = new Map(); // "vesselId|voyage" → counts
  for (const c of containers) {
    const line = lineOf.get(String(c.bookingLine));
    const vessel = c.sailDate ? c.sailVessel : line?.vessel;
    const voyage = c.sailDate ? c.sailVoyage : line?.voyage;
    if (!vessel || !voyage) continue;
    const key = `${vessel}|${voyage}`;
    const g = groups.get(key) || { vessel: String(vessel), voyage, notPortedIn: 0, waiting: 0, sailed: 0 };
    if (c.sailDate) g.sailed += 1;
    else if (c.portInDate) g.waiting += 1;
    else g.notPortedIn += 1;
    groups.set(key, g);
  }
  const vessels = await Vessel.find({ _id: { $in: [...new Set([...groups.values()].map((g) => g.vessel))] } })
    .select('vesselName vesselCode')
    .sort({ vesselName: 1 })
    .lean();
  const data = vessels.map((v) => ({
    ...v,
    voyages: [...groups.values()]
      .filter((g) => g.vessel === String(v._id))
      .map(({ vessel, ...g }) => g)
      .sort((a, b) => a.voyage.localeCompare(b.voyage)),
  }));
  res.json({ data });
});

/** GET /api/vessel-sailing?vessel=&voyage=: the route, containers ready to sail, and containers sailed. */
export const sailingLists = asyncHandler(async (req, res) => {
  const { vessel, voyage } = pickVoyage(req.query);
  const { bookings, lineIds } = await voyageBookings(vessel, voyage);
  const onVoyage = { status: 'Depot Out', bookingLine: { $in: lineIds }, sailDate: null };
  const [available, notPortedIn, sailed] = await Promise.all([
    Container.find({ ...onVoyage, portInDate: { $ne: null } }).select(FIELDS).sort({ portInDate: 1, containerNo: 1 }).lean(),
    Container.countDocuments({ ...onVoyage, portInDate: null }),
    Container.find({ status: 'Depot Out', sailVessel: vessel, sailVoyage: voyage, sailDate: { $ne: null } })
      .select(FIELDS)
      .populate('sailBy', 'name')
      .sort({ sailDate: -1, containerNo: 1 })
      .lean(),
  ]);
  res.json({
    route: routeOf(bookings),
    bookings: bookings.map((b) => b.bookingNo),
    available: await withBookingInfo(available),
    sailed: await withBookingInfo(sailed),
    notPortedIn,
  });
});

/** POST /api/vessel-sailing  { vessel, voyage, containers: [id], sailDate } */
export const markSailed = asyncHandler(async (req, res) => {
  const { vessel, voyage } = pickVoyage(req.body);
  const chosen = pickIds(req.body.containers, 'mark as sailed');
  const sailDate = pickDate(req.body.sailDate, 'Sail Date');
  const { lineIds } = await voyageBookings(vessel, voyage);
  const onVoyage = new Set(lineIds.map(String));

  const found = await Container.find({ _id: { $in: chosen } }).select('containerNo status booking bookingLine portInDate sailDate').lean();
  const problems = [];
  for (const c of found) {
    if (c.status !== 'Depot Out' || !c.booking) problems.push(`${c.containerNo} is not out of the depot for a booking`);
    else if (c.sailDate) problems.push(`${c.containerNo} already sailed (${fmtDay(c.sailDate)})`);
    else if (!c.portInDate) problems.push(`${c.containerNo} is not ported in yet`);
    else if (!onVoyage.has(String(c.bookingLine))) problems.push(`${c.containerNo} is not booked on this vessel and voyage`);
    else if (sailDate < c.portInDate) {
      problems.push(`${c.containerNo} was ported in on ${fmtDay(c.portInDate)}, so Sail Date cannot be earlier`);
    }
  }
  if (found.length !== chosen.length) problems.push(`${chosen.length - found.length} chosen container(s) no longer exist`);
  if (problems.length) throw new AppError(`${problems.join('. ')}. Press Refresh and try again.`, 409, problems);

  const { modifiedCount } = await Container.updateMany(
    { _id: { $in: chosen }, status: 'Depot Out', portInDate: { $ne: null }, sailDate: null },
    { $set: { sailDate, sailBy: req.user._id, sailVessel: vessel, sailVoyage: voyage } }
  );
  const done = await updateBookingStatus([...new Set(found.map((c) => String(c.booking)))], req.user._id);
  res.json({
    message:
      `${modifiedCount} container(s) sailed on ${fmtDay(sailDate)}` +
      (done.length ? `. All containers have sailed, so booking ${done.join(', ')} is now Done` : ''),
    done,
  });
});

/** POST /api/vessel-sailing/undo (Admin)  { containers: [id] }: back to "ported in, waiting to sail". */
export const undoSailed = asyncHandler(async (req, res) => {
  const chosen = pickIds(req.body.containers, 'undo');
  const found = await Container.find({ _id: { $in: chosen }, status: 'Depot Out', sailDate: { $ne: null } }).select('booking').lean();
  if (!found.length) throw new AppError('None of the chosen containers have sailed. Press Refresh.', 409);
  const finals = await finalBlsHolding(found.map((c) => c._id));
  if (finals.length) {
    throw new AppError(`Sailing cannot be undone while the BL is RFS or SOB. Change it back to DRAFT first. ${finals.join('; ')}`, 409);
  }
  const atTs = await tsArrivedHolding(found.map((c) => c._id));
  if (atTs.length) {
    throw new AppError(`Sailing cannot be undone after the container arrived at its transhipment port. Undo T/S Vessel Arrived there first: ${atTs.join('; ')}`, 409);
  }
  const { modifiedCount } = await Container.updateMany(
    { _id: { $in: found.map((c) => c._id) } },
    { $set: { sailDate: null, sailBy: null, sailVessel: null, sailVoyage: '' } }
  );
  const reopened = await updateBookingStatus([...new Set(found.map((c) => String(c.booking)))], req.user._id, true);
  res.json({
    message:
      `Sailing undone for ${modifiedCount} container(s)` +
      (reopened.length ? `. Booking ${reopened.join(', ')} is back to Pending` : ''),
    reopened,
  });
});
