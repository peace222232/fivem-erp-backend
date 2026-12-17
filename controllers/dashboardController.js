import Client from '../models/Client.js';
import Vessel from '../models/Vessel.js';
import Booking from '../models/Booking.js';
import Container, { LIVE } from '../models/Container.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { toDate } from '../utils/dates.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = 86400000;

/** Today's date as the user's own calendar sees it (?today=YYYY-MM-DD), else today in UTC. */
function todayFrom(query) {
  try {
    const d = toDate(query.today, 'Today');
    if (d) return d;
  } catch {
    /* fall back to UTC today */
  }
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** { bookingId: { lineId: containers out } } for the given bookings. */
async function outByBookingLine(bookingIds) {
  if (!bookingIds.length) return {};
  const rows = await Container.aggregate([
    { $match: { booking: { $in: bookingIds }, status: 'Depot Out' } },
    { $group: { _id: { b: '$booking', l: '$bookingLine' }, n: { $sum: 1 } } },
  ]);
  const map = {};
  for (const r of rows) {
    const b = String(r._id.b);
    (map[b] ||= {})[String(r._id.l)] = r.n;
  }
  return map;
}

const lineLabel = (l) => `${l.quantity} × ${l.size}${l.containerType}`;

/**
 * GET /api/dashboard/stats?today=YYYY-MM-DD
 * Read-only counts for the dashboard. Bills of Lading arrive in a later phase; until then they report zero.
 */
export const getStats = asyncHandler(async (req, res) => {
  const today = todayFrom(req.query);
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const monthStart = new Date(Date.UTC(y, m, 1));
  const lastMonthStart = new Date(Date.UTC(y, m - 1, 1));
  const chartStart = new Date(Date.UTC(y, m - 5, 1));
  const attentionEnd = new Date(today.getTime() + 2 * DAY); // cut-off today or tomorrow
  const notCancelled = { status: { $ne: 'Cancelled' } };

  const [
    totalCustomers, totalVessels, totalBookings, pendingBookings, bookingsThisMonth, bookingsLastMonth,
    containersAvailable, depotsWithStock, outThisMonth, recent, perMonth, attention, stockRows, recentOut,
  ] = await Promise.all([
    Client.countDocuments(),
    Vessel.countDocuments(),
    Booking.countDocuments(notCancelled),
    Booking.countDocuments({ status: 'Pending' }),
    Booking.countDocuments({ ...notCancelled, bookingDate: { $gte: monthStart } }),
    Booking.countDocuments({ ...notCancelled, bookingDate: { $gte: lastMonthStart, $lt: monthStart } }),
    Container.countDocuments({ ...LIVE, status: 'Available' }),
    Container.distinct('depot', { ...LIVE, status: 'Available' }),
    Container.countDocuments({ status: 'Depot Out', outDate: { $gte: monthStart } }), // trips started this month, returned or not
    Booking.find()
      .sort({ bookingDate: -1, createdAt: -1 })
      .limit(5)
      .select('bookingNo bookingDate status bookingParty portOfLoading.place portOfDestination.place lines._id lines.quantity')
      .populate([
        { path: 'bookingParty', select: 'partyName' },
        { path: 'portOfLoading.place', select: 'name' },
        { path: 'portOfDestination.place', select: 'name' },
      ])
      .lean(),
    Booking.aggregate([
      { $match: { ...notCancelled, bookingDate: { $gte: chartStart } } },
      { $group: { _id: { y: { $year: '$bookingDate' }, m: { $month: '$bookingDate' } }, n: { $sum: 1 } } },
    ]),
    Booking.find({ status: 'Pending', lines: { $elemMatch: { cutOffDate: { $gte: today, $lt: attentionEnd } } } })
      .select('bookingNo bookingParty lines')
      .populate({ path: 'bookingParty', select: 'partyName' })
      .limit(50)
      .lean(),
    Container.aggregate([
      { $match: LIVE },
      { $group: { _id: { depot: '$depot', status: '$status' }, n: { $sum: 1 } } },
      { $lookup: { from: 'depots', localField: '_id.depot', foreignField: '_id', as: 'd' } },
      { $project: { n: 1, status: '$_id.status', depot: '$_id.depot', name: { $first: '$d.name' } } },
    ]),
    Container.find({ ...LIVE, status: 'Depot Out', booking: { $ne: null } })
      .sort({ updatedAt: -1 })
      .limit(5)
      .select('containerNo size containerType booking outBy updatedAt')
      .populate([
        { path: 'booking', select: 'bookingNo' },
        { path: 'outBy', select: 'name' },
      ])
      .lean(),
  ]);

  const outMap = await outByBookingLine([...recent, ...attention].map((b) => b._id));
  const outFor = (b) => outMap[String(b._id)] || {};

  // Needs attention: one row per container line with a cut-off today/tomorrow that is not fully out yet.
  const needsAttention = [];
  for (const b of attention) {
    const out = outFor(b);
    for (const l of b.lines) {
      if (!l.cutOffDate || l.cutOffDate < today || l.cutOffDate >= attentionEnd) continue;
      const n = out[String(l._id)] || 0;
      if (n >= l.quantity) continue;
      needsAttention.push({
        bookingId: b._id,
        bookingNo: b.bookingNo,
        client: b.bookingParty?.partyName || '—',
        line: lineLabel(l),
        cutOffDate: l.cutOffDate,
        cutOffTime: l.cutOffTime || '',
        quantity: l.quantity,
        out: n,
      });
    }
  }
  needsAttention.sort((a, b) => a.cutOffDate - b.cutOffDate || (a.cutOffTime || '99').localeCompare(b.cutOffTime || '99'));

  // Container stock by depot, largest first.
  const depots = new Map();
  for (const r of stockRows) {
    const key = String(r.depot);
    const d = depots.get(key) || { depotId: r.depot, name: r.name || '—', available: 0, out: 0 };
    if (r.status === 'Available') d.available += r.n;
    else d.out += r.n;
    depots.set(key, d);
  }
  const stockByDepot = [...depots.values()].sort((a, b) => b.available + b.out - (a.available + a.out)).slice(0, 6);

  const counts = new Map(perMonth.map((r) => [`${r._id.y}-${r._id.m}`, r.n]));
  const bookingsByMonth = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(Date.UTC(chartStart.getUTCFullYear(), chartStart.getUTCMonth() + i, 1));
    return {
      month: `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`,
      bookings: counts.get(`${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`) || 0,
    };
  });

  res.json({
    totalBookings,
    activeBLs: 0,
    totalCustomers,
    totalVessels,
    pendingBookings,
    bookingsThisMonth,
    bookingsLastMonth,
    containersAvailable,
    depotsWithStock: depotsWithStock.length,
    outThisMonth,
    needsAttention: needsAttention.slice(0, 8),
    needsAttentionTotal: needsAttention.length,
    stockByDepot,
    recentDepotOut: recentOut.map((c) => ({
      _id: c._id,
      containerNo: c.containerNo,
      sizeType: `${c.size}${c.containerType}`,
      bookingId: c.booking?._id,
      bookingNo: c.booking?.bookingNo || '—',
      by: c.outBy?.name || '—',
      at: c.updatedAt,
    })),
    recentBookings: recent.map((b) => {
      const out = outFor(b);
      return {
        _id: b._id,
        bookingNo: b.bookingNo,
        date: b.bookingDate,
        client: b.bookingParty?.partyName || '—',
        pol: b.portOfLoading?.place?.name || '—',
        pod: b.portOfDestination?.place?.name || '—',
        status: b.status,
        containers: (b.lines || []).reduce((s, l) => s + (l.quantity || 0), 0),
        out: Object.values(out).reduce((s, n) => s + n, 0),
      };
    }),
    bookingsByMonth,
  });
});
