import Client from '../models/Client.js';
import Vessel from '../models/Vessel.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Bookings and BLs arrive in a later phase; until then they report zero.
export const getStats = asyncHandler(async (_req, res) => {
  const [totalCustomers, totalVessels] = await Promise.all([
    Client.countDocuments(),
    Vessel.countDocuments(),
  ]);

  const now = new Date();
  const bookingsByMonth = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - 5 + i, 1);
    return { month: `${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}`, bookings: 0 };
  });

  res.json({
    totalBookings: 0,
    activeBLs: 0,
    totalCustomers,
    totalVessels,
    recentBookings: [],
    bookingsByMonth,
  });
});
