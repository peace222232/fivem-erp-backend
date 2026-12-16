import mongoose from 'mongoose';
import Port from '../models/Port.js';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import BillOfLading, { BL_TYPES } from '../models/BillOfLading.js';
import { BRANCHES, BRANCH_CODES } from '../utils/branches.js';
import { currentBranch, runInBranch } from '../utils/branchModel.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { blDetail } from './blController.js';

/*
 * Import → Bill of Lading (view only). The BLs other branches made for cargo arriving at this branch:
 * Mumbai sees BLs whose Port of Discharge (the booking's Port of Destination) is one of its import ports
 * (Nhava Sheva for now); Dubai sees BLs going to any UAE port. Drafts included. Each BL stays in the
 * exporting branch's database and is only read here.
 */

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const vesselOf = (line) => [line?.vessel?.vesselName, line?.voyage].filter(Boolean).join(' / ');

/** The branches whose export BLs can come to `here`. */
const sourcesFor = (here) => BRANCH_CODES.filter((c) => c !== here.code);

/** Port Master filter for the ports `here` imports at: its own port codes, or every port of its country. */
function importPortFilter(here) {
  const or = [];
  if (here.importPorts?.length) or.push({ code: { $in: here.importPorts } });
  if (here.importCountry) or.push({ code: { $regex: `^${escapeRegex(here.importCountry)}` } });
  return or.length ? { $or: or } : null;
}

/** Inside a source branch: its bookings whose Port of Destination is one of `here`'s import ports (or just `pod`). */
async function importBookingIds(here, pod = '') {
  const filter = importPortFilter(here);
  if (!filter) return [];
  const ports = await Port.find(filter).select('_id code').lean();
  const ids = ports.filter((p) => !pod || p.code === pod).map((p) => p._id);
  if (!ids.length) return [];
  return Booking.distinct('_id', { 'portOfDestination.place': { $in: ids } });
}

const here = () => {
  const b = currentBranch();
  if (!b) throw new AppError('Choose a branch (Mumbai or Dubai) first', 400, 'CHOOSE_BRANCH');
  return b;
};

/** "MUM:<vesselId>:<voyage>" → its parts, or null. */
function parseVessel(v) {
  const m = /^([A-Z]+):([a-f\d]{24}):(.{0,30})$/i.exec(String(v || ''));
  return m && BRANCHES[m[1]] ? { from: m[1], vessel: m[2], voyage: m[3] } : null;
}

/** GET /api/import/bl/options — Vessel–Voyage and POD lists for the filters (only what has import BLs). */
export const importBlOptions = asyncHandler(async (_req, res) => {
  const me = here();
  const vessels = [];
  const pods = new Map();
  for (const from of sourcesFor(me)) {
    await runInBranch(from, async () => {
      const bookingIds = await BillOfLading.distinct('booking', { booking: { $in: await importBookingIds(me) } });
      const bookings = await Booking.find({ _id: { $in: bookingIds } })
        .select('lines.vessel lines.voyage portOfDestination.place')
        .populate([{ path: 'lines.vessel', select: 'vesselName' }, { path: 'portOfDestination.place', select: 'code name' }])
        .lean();
      const seen = new Set();
      for (const b of bookings) {
        const p = b.portOfDestination?.place;
        if (p?.code) pods.set(p.code, { value: p.code, label: p.name, hint: p.code });
        for (const l of b.lines || []) {
          if (!l.vessel?._id) continue;
          const value = `${from}:${l.vessel._id}:${l.voyage || ''}`;
          if (seen.has(value)) continue;
          seen.add(value);
          vessels.push({ value, label: vesselOf(l), hint: BRANCHES[from].name });
        }
      }
    });
  }
  vessels.sort((a, b) => a.label.localeCompare(b.label));
  res.json({ vessels, pods: [...pods.values()].sort((a, b) => a.label.localeCompare(b.label)) });
});

/**
 * GET /api/import/bl?search=&blType=&vessel=&pod=&page=&limit=
 * Import BLs from every other branch, newest first. Search: BL No, Act BL No, Booking No, shipper, consignee, container no.
 */
export const listImportBls = asyncHandler(async (req, res) => {
  const me = here();
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const search = String(req.query.search || '').trim().slice(0, 100);
  const blType = BL_TYPES.includes(req.query.blType) ? req.query.blType : '';
  const pod = /^[A-Z0-9]{2,10}$/i.test(req.query.pod || '') ? String(req.query.pod).toUpperCase() : '';
  const vessel = parseVessel(req.query.vessel);

  let rows = [];
  let total = 0;
  for (const from of sourcesFor(me)) {
    if (vessel && vessel.from !== from) continue;
    await runInBranch(from, async () => {
      let bookingIds = await importBookingIds(me, pod);
      if (vessel) {
        bookingIds = await Booking.distinct('_id', {
          _id: { $in: bookingIds },
          lines: { $elemMatch: { vessel: new mongoose.Types.ObjectId(vessel.vessel), voyage: vessel.voyage } },
        });
      }
      const and = [{ booking: { $in: bookingIds } }];
      if (search) {
        const rx = { $regex: escapeRegex(search), $options: 'i' };
        const byBookingNo = await Booking.distinct('_id', { _id: { $in: bookingIds }, bookingNo: rx });
        and.push({
          $or: [{ blNo: rx }, { actBlNo: rx }, { shipper: rx }, { consignee: rx }, { 'containers.containerNo': rx }, { booking: { $in: byBookingNo } }],
        });
      }
      if (blType) and.push({ blType });
      const filter = { $and: and };
      const [found, count] = await Promise.all([
        BillOfLading.find(filter)
          .select('blNo actBlNo booking shipper consignee notify blType blStatus holdStatus containers.container containers.containerNo containers.size containers.containerType createdAt')
          .populate({
            path: 'booking',
            select: 'bookingNo lines.vessel lines.voyage lines._id portOfLoading portOfDestination',
            populate: [
              { path: 'lines.vessel', select: 'vesselName' },
              { path: 'portOfLoading.place', select: 'code name' },
              { path: 'portOfDestination.place', select: 'code name' },
            ],
          })
          .sort({ createdAt: -1 })
          .limit(page * limit) // enough to cut this page out of all branches' BLs together
          .lean(),
        BillOfLading.countDocuments(filter),
      ]);
      // Sailing date: the last sail date of the BL's containers (Export → Vessel Sailing).
      const boxes = await Container.find({ _id: { $in: found.flatMap((bl) => bl.containers.map((c) => c.container)) } })
        .select('bookingLine sailDate')
        .lean();
      const boxById = new Map(boxes.map((c) => [String(c._id), c]));
      total += count;
      rows.push(
        ...found.map((bl) => {
          const mine = bl.containers.map((c) => boxById.get(String(c.container))).filter(Boolean);
          const sailDates = mine.map((c) => c.sailDate).filter(Boolean).sort((a, b) => a - b);
          const lineIds = new Set(mine.map((c) => String(c.bookingLine)));
          const lines = (bl.booking?.lines || []).filter((l) => lineIds.has(String(l._id)));
          return {
            _id: bl._id,
            fromBranch: { code: from, name: BRANCHES[from].name },
            blNo: bl.blNo,
            actBlNo: bl.actBlNo,
            bookingNo: bl.booking?.bookingNo || '',
            blType: bl.blType,
            blStatus: bl.blStatus,
            holdStatus: bl.holdStatus,
            shipper: bl.shipper,
            consignee: bl.consignee,
            notify: bl.notify,
            pol: bl.booking?.portOfLoading?.place || null,
            pod: bl.booking?.portOfDestination?.place || null,
            vesselVoyage: [...new Set((lines.length ? lines : bl.booking?.lines || []).map(vesselOf).filter(Boolean))].join(', '),
            sailDate: sailDates.at(-1) || null,
            containers: bl.containers.map(({ containerNo, size, containerType }) => ({ containerNo, size, containerType })),
            createdAt: bl.createdAt,
          };
        })
      );
    });
  }
  rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  rows = rows.slice((page - 1) * limit, page * limit);
  res.json({ data: rows, total, page, limit, pages: Math.max(Math.ceil(total / limit), 1) });
});

/** GET /api/import/bl/:from/:id — one import BL, read-only, with the exporting branch's company for the PDF letterhead. */
export const getImportBl = asyncHandler(async (req, res) => {
  const me = here();
  const { from, id } = req.params;
  if (!sourcesFor(me).includes(from) || !mongoose.isValidObjectId(id)) throw new AppError('BL not found', 404);
  const bl = await runInBranch(from, async () => {
    const found = await BillOfLading.findById(id).select('booking').lean();
    if (!found) return null;
    const allowed = await importBookingIds(me);
    if (!allowed.some((b) => String(b) === String(found.booking))) return null;
    return blDetail(id, { withPayment: false });
  });
  if (!bl) throw new AppError('BL not found', 404);
  const src = BRANCHES[from];
  res.json({ ...bl, fromBranch: { code: src.code, name: src.name, company: src.company } });
});
