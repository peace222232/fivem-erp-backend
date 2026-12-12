import Client from '../models/Client.js';
import Vessel from '../models/Vessel.js';
import Booking from '../models/Booking.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Bills of Lading arrive in a later phase; until then they report zero.
export const getStats = asyncHandler(async (_req, res) => {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));

  const [totalCustomers, totalVessels, totalBookings, recent, perMonth] = await Promise.all([
    Client.countDocuments(),
    Vessel.countDocuments(),
    Booking.countDocuments({ status: { $ne: 'Cancelled' } }),
    Booking.find()
      .sort({ bookingDate: -1, createdAt: -1 })
      .limit(5)
      .select('bookingNo bookingDate status bookingParty portOfLoading.place portOfDestination.place')
      .populate([
        { path: 'bookingParty', select: 'partyName' },
        { path: 'portOfLoading.place', select: 'name' },
        { path: 'portOfDestination.place', select: 'name' },
      ])
      .lean(),
    Booking.aggregate([
      { $match: { bookingDate: { $gte: start }, status: { $ne: 'Cancelled' } } },
      { $group: { _id: { y: { $year: '$bookingDate' }, m: { $month: '$bookingDate' } }, n: { $sum: 1 } } },
    ]),
  ]);

  const counts = new Map(perMonth.map((r) => [`${r._id.y}-${r._id.m}`, r.n]));
  const bookingsByMonth = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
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
    recentBookings: recent.map((b) => ({
      _id: b._id,
      bookingNo: b.bookingNo,
      date: b.bookingDate,
      client: b.bookingParty?.partyName || '—',
      pol: b.portOfLoading?.place?.name || '—',
      pod: b.portOfDestination?.place?.name || '—',
      status: b.status,
    })),
    bookingsByMonth,
  });
});
