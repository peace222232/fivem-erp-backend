import Booking from '../models/Booking.js';
import Container, { LIVE, containerStage } from '../models/Container.js';
import Client from '../models/Client.js';
import Vessel from '../models/Vessel.js';
import SwitchBl from '../models/SwitchBl.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * GET /api/search?q= — the Ctrl+K search box. Read-only; returns only what every signed-in user
 * can already see in the lists: bookings, containers, clients, vessels and switch BLs (a few of each).
 */
export const globalSearch = asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (q.length < 2) return res.json({ bookings: [], containers: [], clients: [], vessels: [], switchBls: [] });
  const rx = { $regex: escapeRegex(q), $options: 'i' };

  const clients = await Client.find({ $or: [{ partyName: rx }, { partyCode: rx }] })
    .select('partyCode partyName')
    .sort({ partyName: 1 })
    .limit(5)
    .lean();

  const [bookings, containers, vessels, switchBls] = await Promise.all([
    Booking.find({
      $or: [
        { bookingNo: rx }, { doNo: rx }, { refNo: rx }, { portnetRefNo: rx },
        { bookingParty: { $in: clients.map((c) => c._id) } },
      ],
    })
      .select('bookingNo doNo refNo bookingDate status bookingParty portOfLoading.place portOfDestination.place')
      .populate([
        { path: 'bookingParty', select: 'partyName' },
        { path: 'portOfLoading.place', select: 'name' },
        { path: 'portOfDestination.place', select: 'name' },
      ])
      .sort({ bookingDate: -1, createdAt: -1 })
      .limit(6)
      .lean(),
    Container.find({ ...LIVE, containerNo: rx })
      .select('containerNo size containerType status booking depot portInDate sailDate')
      .populate([
        { path: 'booking', select: 'bookingNo' },
        { path: 'depot', select: 'name' },
      ])
      .sort({ containerNo: 1 })
      .limit(6)
      .lean(),
    Vessel.find({ $or: [{ vesselName: rx }, { vesselCode: rx }] })
      .select('vesselCode vesselName')
      .sort({ vesselName: 1 })
      .limit(4)
      .lean(),
    SwitchBl.find({ $or: [{ switchBlNo: rx }, { firstBlNo: rx }, { actBlNo: rx }] })
      .select('switchBlNo firstBlNo bookingNo blType')
      .sort({ createdAt: -1 })
      .limit(4)
      .lean(),
  ]);

  res.json({
    bookings: bookings.map((b) => ({
      _id: b._id,
      bookingNo: b.bookingNo,
      doNo: b.doNo,
      refNo: b.refNo,
      date: b.bookingDate,
      status: b.status,
      client: b.bookingParty?.partyName || '',
      pol: b.portOfLoading?.place?.name || '',
      pod: b.portOfDestination?.place?.name || '',
    })),
    containers: containers.map((c) => ({
      _id: c._id,
      containerNo: c.containerNo,
      sizeType: `${c.size}${c.containerType}`,
      status: containerStage(c),
      bookingId: c.booking?._id || null,
      bookingNo: c.booking?.bookingNo || '',
      depot: c.depot?.name || '',
    })),
    clients: clients.map((c) => ({ _id: c._id, code: c.partyCode, name: c.partyName })),
    vessels: vessels.map((v) => ({ _id: v._id, code: v.vesselCode, name: v.vesselName })),
    switchBls: switchBls.map((s) => ({ _id: s._id, switchBlNo: s.switchBlNo, firstBlNo: s.firstBlNo, bookingNo: s.bookingNo, blType: s.blType })),
  });
});
