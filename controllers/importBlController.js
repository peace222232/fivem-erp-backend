import mongoose from 'mongoose';
import Port from '../models/Port.js';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import Vessel from '../models/Vessel.js';
import BillOfLading, { BL_TYPES } from '../models/BillOfLading.js';
import ImportArrival from '../models/ImportArrival.js';
import ImportCan from '../models/ImportCan.js';
import { BRANCHES, BRANCH_CODES } from '../utils/branches.js';
import { currentBranch, runInBranch } from '../utils/branchModel.js';
import { toDate, todayLocal } from '../utils/dates.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { blDetail } from './blController.js';

/*
 * Import (view of other branches' BLs + this branch's own import records).
 * Mumbai sees BLs whose Port of Discharge (the booking's Port of Destination) is one of its import ports
 * (Nhava Sheva for now); Dubai sees BLs going to any UAE port, Bandar Abbas to any Iranian port. Drafts included. Each BL stays in the
 * exporting branch's database and is only read here. This branch's own records — Cargo Arrival Notice (per BL)
 * and Vessel Arrived (per vessel and voyage) — are kept in this branch's database.
 */

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const vesselOf = (line) => [line?.vessel?.vesselName, line?.voyage].filter(Boolean).join(' / ');
const DAY = 86400000;
const LEGS = ['inlandFrom', 'portOfLoading', 'transhipment1', 'transhipment2', 'transhipment3', 'portOfDestination', 'inlandTo'];

/** The branches whose export BLs can come to `here`. */
export const sourcesFor = (here) => BRANCH_CODES.filter((c) => c !== here.code);

/** Port Master filter for the ports `here` imports at: its own port codes, or every port of its country. */
export function importPortFilter(here) {
  const or = [];
  if (here.importPorts?.length) or.push({ code: { $in: here.importPorts } });
  if (here.importCountry) or.push({ code: { $regex: `^${escapeRegex(here.importCountry)}` } });
  return or.length ? { $or: or } : null;
}

/** Inside a source branch: its bookings whose Port of Destination is one of `here`'s import ports (or just `pod`). */
export async function importBookingIds(here, pod = '') {
  const filter = importPortFilter(here);
  if (!filter) return [];
  const ports = await Port.find(filter).select('_id code').lean();
  const ids = ports.filter((p) => !pod || p.code === pod).map((p) => p._id);
  if (!ids.length) return [];
  return Booking.distinct('_id', { 'portOfDestination.place': { $in: ids } });
}

export const here = () => {
  const b = currentBranch();
  if (!b) throw new AppError('Choose a branch first', 400, 'CHOOSE_BRANCH');
  return b;
};

/** "MUM:<vesselId>:<voyage>" → its parts, or null. */
export function parseVessel(v) {
  const m = /^([A-Z]+):([a-f\d]{24}):(.{0,30})$/i.exec(String(v || ''));
  return m && BRANCHES[m[1]] ? { from: m[1], vessel: m[2], voyage: m[3] } : null;
}
export const vesselKey = (from, vesselId, voyage) => `${from}:${vesselId}:${voyage || ''}`;

/* ---------- search: one place for the list, the Cargo Arrival Notice and Vessel Arrived ---------- */

const SEARCH_BY = ['blNo', 'shipper', 'consignee', 'containerNo', 'bookingNo'];

/** The search options from the query string (the panel on Import → Bill of Lading). */
export function readSearch(q) {
  const value = String(q.value ?? q.search ?? '').trim().slice(0, 100);
  const to = toDate(q.to, 'To date');
  return {
    value,
    by: SEARCH_BY.includes(q.by) ? q.by : 'all',
    exact: q.match === 'equal',
    from: toDate(q.from, 'From date'),
    to: to && new Date(to.getTime() + DAY), // the whole "to" day
    blType: BL_TYPES.includes(q.blType) ? q.blType : '',
    pod: /^[A-Z0-9]{2,10}$/i.test(q.pod || '') ? String(q.pod).toUpperCase() : '',
    vessel: parseVessel(q.vessel),
  };
}

/**
 * Import BLs from every other branch matching `s`, newest first: { rows, total }. `take` = how many newest
 * rows to keep from each branch (enough for the page asked for). Each row carries this branch's CAN and arrival.
 */
export async function collectImportBls(me, s, take) {
  let rows = [];
  let total = 0;
  for (const from of sourcesFor(me)) {
    if (s.vessel && s.vessel.from !== from) continue;
    await runInBranch(from, async () => {
      let bookingIds = await importBookingIds(me, s.pod);
      if (s.vessel) {
        bookingIds = await Booking.distinct('_id', {
          _id: { $in: bookingIds },
          lines: { $elemMatch: { vessel: new mongoose.Types.ObjectId(s.vessel.vessel), voyage: s.vessel.voyage } },
        });
      }
      const and = [{ booking: { $in: bookingIds } }];
      if (s.value) {
        const rx = { $regex: s.exact ? `^${escapeRegex(s.value)}$` : escapeRegex(s.value), $options: 'i' };
        const byBooking = async () => ({ booking: { $in: await Booking.distinct('_id', { _id: { $in: bookingIds }, bookingNo: rx }) } });
        const FIELDS = {
          blNo: () => [{ blNo: rx }, { actBlNo: rx }],
          shipper: () => [{ shipper: rx }],
          consignee: () => [{ consignee: rx }],
          containerNo: () => [{ 'containers.containerNo': rx }],
          bookingNo: async () => [await byBooking()],
        };
        const or = s.by === 'all' ? (await Promise.all(Object.values(FIELDS).map((f) => f()))).flat() : await FIELDS[s.by]();
        and.push({ $or: or });
      }
      if (s.blType) and.push({ blType: s.blType });
      if (s.from || s.to) {
        // BL Date; a draft without one counts by the day it was made.
        const range = { ...(s.from ? { $gte: s.from } : {}), ...(s.to ? { $lt: s.to } : {}) };
        and.push({ $or: [{ blDate: range }, { blDate: null, createdAt: range }] });
      }
      const filter = { $and: and };
      const [found, count] = await Promise.all([
        BillOfLading.find(filter)
          .select('blNo actBlNo blDate booking shipper consignee notify blType blStatus holdStatus containers.container containers.containerNo containers.size containers.containerType createdAt')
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
          .limit(take) // enough to cut this page out of all branches' BLs together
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
          const used = lines.length ? lines : bl.booking?.lines || [];
          return {
            _id: bl._id,
            fromBranch: { code: from, name: BRANCHES[from].name },
            blNo: bl.blNo,
            actBlNo: bl.actBlNo,
            blDate: bl.blDate,
            bookingNo: bl.booking?.bookingNo || '',
            blType: bl.blType,
            blStatus: bl.blStatus,
            holdStatus: bl.holdStatus,
            shipper: bl.shipper,
            consignee: bl.consignee,
            notify: bl.notify,
            pol: bl.booking?.portOfLoading?.place || null,
            pod: bl.booking?.portOfDestination?.place || null,
            vesselVoyage: [...new Set(used.map(vesselOf).filter(Boolean))].join(', '),
            vesselKeys: [...new Set(used.filter((l) => l.vessel?._id).map((l) => vesselKey(from, l.vessel._id, l.voyage)))],
            sailDate: sailDates.at(-1) || null,
            containers: bl.containers.map(({ containerNo, size, containerType }) => ({ containerNo, size, containerType })),
            createdAt: bl.createdAt,
          };
        })
      );
    });
  }
  await addImportRecords(rows);
  rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return { rows, total };
}

/** Adds this branch's CAN date and the vessel's arrival (date, IGM) to each row. */
async function addImportRecords(rows) {
  if (!rows.length) return;
  const keys = [...new Set(rows.flatMap((r) => r.vesselKeys))].map(parseVessel).filter(Boolean);
  const [cans, arrivals] = await Promise.all([
    ImportCan.find({ $or: rows.map((r) => ({ fromBranch: r.fromBranch.code, bl: r._id })) }).select('fromBranch bl canDate').lean(),
    keys.length
      ? ImportArrival.find({ $or: keys.map((k) => ({ fromBranch: k.from, vessel: k.vessel, voyage: k.voyage })) }).lean()
      : [],
  ]);
  const canOf = new Map(cans.map((c) => [`${c.fromBranch}:${c.bl}`, c]));
  const arrivalOf = new Map(arrivals.map((a) => [vesselKey(a.fromBranch, a.vessel, a.voyage), a]));
  for (const r of rows) {
    r.canDate = canOf.get(`${r.fromBranch.code}:${r._id}`)?.canDate || null;
    const a = r.vesselKeys.map((k) => arrivalOf.get(k)).find(Boolean);
    r.arrivalDate = a?.arrivalDate || null;
    r.igmNo = a?.igmNo || '';
    r.igmDate = a?.igmDate || null;
  }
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
          const value = vesselKey(from, l.vessel._id, l.voyage);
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
 * GET /api/import/bl?from=&to=&vessel=&blType=&pod=&by=&match=&value=&page=&limit=
 * Import BLs from every other branch, newest first. by: blNo | shipper | consignee | containerNo | bookingNo
 * (or all); match: equal | like. (search= still works as "all, like".)
 */
export const listImportBls = asyncHandler(async (req, res) => {
  const me = here();
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const { rows, total } = await collectImportBls(me, readSearch(req.query), page * limit);
  res.json({ data: rows.slice((page - 1) * limit, page * limit), total, page, limit, pages: Math.max(Math.ceil(total / limit), 1) });
});

/** Inside the exporting branch: the BL's detail if it is one of `me`'s import BLs, else null. */
async function readImportBl(me, from, id) {
  if (!sourcesFor(me).includes(from) || !mongoose.isValidObjectId(id)) return null;
  return runInBranch(from, async () => {
    const found = await BillOfLading.findById(id).select('booking containers.container').lean();
    if (!found) return null;
    const allowed = await importBookingIds(me);
    if (!allowed.some((b) => String(b) === String(found.booking))) return null;
    const detail = await blDetail(id, { withPayment: false });
    // Which vessel / voyage the BL's containers are on (to find Vessel Arrived).
    const [boxes, booking] = await Promise.all([
      Container.find({ _id: { $in: found.containers.map((c) => c.container) } }).select('bookingLine').lean(),
      Booking.findById(found.booking).select('lines._id lines.vessel lines.voyage').populate('lines.vessel', 'vesselName').lean(),
    ]);
    const lineIds = new Set(boxes.map((c) => String(c.bookingLine)));
    const lines = (booking?.lines || []).filter((l) => lineIds.has(String(l._id)));
    const used = (lines.length ? lines : booking?.lines || []).filter((l) => l.vessel?._id);
    return {
      ...detail,
      vesselKeys: [...new Set(used.map((l) => vesselKey(from, l.vessel._id, l.voyage)))],
      vesselVoyage: [...new Set(used.map(vesselOf))].join(', '),
    };
  });
}

export async function importBlOr404(me, from, id) {
  const bl = await readImportBl(me, from, id);
  if (!bl) throw new AppError('BL not found', 404);
  const src = BRANCHES[from];
  return { ...bl, fromBranch: { code: src.code, name: src.name, company: src.company } };
}

/** GET /api/import/bl/:from/:id — one import BL, read-only, with the exporting branch's company for the PDF letterhead. */
export const getImportBl = asyncHandler(async (req, res) => {
  const me = here();
  const { vesselKeys: _k, ...bl } = await importBlOr404(me, req.params.from, req.params.id);
  res.json(bl);
});

/** The arrival saved for the first of these vessel keys that has one. */
export async function arrivalFor(keys) {
  for (const k of keys.map(parseVessel).filter(Boolean)) {
    const a = await ImportArrival.findOne({ fromBranch: k.from, vessel: k.vessel, voyage: k.voyage }).lean();
    if (a) return a;
  }
  return null;
}

/* ---------- Cargo Arrival Notice ---------- */

/** GET /api/import/can/:from/:id — the BL, this branch's CAN for it (or null) and the vessel's arrival (IGM). */
export const getCan = asyncHandler(async (req, res) => {
  const me = here();
  const bl = await importBlOr404(me, req.params.from, req.params.id);
  const [can, arrival] = await Promise.all([
    ImportCan.findOne({ fromBranch: bl.fromBranch.code, bl: bl._id }).populate('updatedBy', 'name').lean(),
    arrivalFor(bl.vesselKeys),
  ]);
  res.json({ bl, can, arrival, company: me.company });
});

/** PUT /api/import/can/:from/:id { canDate, eta, itemNo } — makes or changes the CAN. */
export const saveCan = asyncHandler(async (req, res) => {
  const me = here();
  const bl = await importBlOr404(me, req.params.from, req.params.id);
  const data = {
    canDate: toDate(req.body.canDate, 'CAN Date'),
    eta: toDate(req.body.eta, 'ETA'),
    itemNo: String(req.body.itemNo ?? '').trim().toUpperCase(),
  };
  if (!data.canDate) throw new AppError('CAN Date is required');
  if (data.itemNo.length > 20) throw new AppError('Item No is too long (max 20)');
  const can = await ImportCan.findOneAndUpdate(
    { fromBranch: bl.fromBranch.code, bl: bl._id },
    { $set: { ...data, blNo: bl.blNo, updatedBy: req.user._id }, $setOnInsert: { createdBy: req.user._id } },
    { upsert: true, new: true, runValidators: true }
  ).lean();
  res.json({ message: `Cargo Arrival Notice saved for ${bl.blNo}`, can });
});

/* ---------- Vessel Arrived ---------- */

/** The import BLs on one vessel/voyage key, or 404. */
async function vesselBls(me, key) {
  const v = parseVessel(key);
  if (!v) throw new AppError('Choose a Vessel – Voyage');
  const { rows } = await collectImportBls(me, { ...readSearch({}), vessel: v }, 1000);
  if (!rows.length) throw new AppError('No import BLs on this vessel and voyage', 404);
  return { v, rows };
}

/** GET /api/import/arrivals?vessel=MUM:<id>:<voyage> — the route, its BLs and the saved arrival. */
export const getArrival = asyncHandler(async (req, res) => {
  const me = here();
  const { v, rows } = await vesselBls(me, req.query.vessel);
  // The route of the first booking on this vessel (Port of Loading, transhipments, Port of Discharge).
  const route = await runInBranch(v.from, async () => {
    const b = await Booking.findOne({ bookingNo: rows[0].bookingNo })
      .select(LEGS.map((k) => `${k}.place`).join(' '))
      .populate(LEGS.map((k) => ({ path: `${k}.place`, select: 'code name' })))
      .lean();
    return Object.fromEntries(LEGS.map((k) => [k, b?.[k]?.place || null]));
  });
  const [vessel, arrival] = await Promise.all([
    Vessel.findById(v.vessel).select('vesselName').lean(),
    ImportArrival.findOne({ fromBranch: v.from, vessel: v.vessel, voyage: v.voyage }).populate('updatedBy', 'name').lean(),
  ]);
  const sailDates = rows.map((r) => r.sailDate).filter(Boolean).sort((a, b) => new Date(a) - new Date(b));
  res.json({
    vessel: { key: req.query.vessel, name: vessel?.vesselName || '', voyage: v.voyage, fromBranch: { code: v.from, name: BRANCHES[v.from].name } },
    route,
    sailDate: sailDates.at(-1) || null,
    bls: rows.map(({ _id, fromBranch, blNo, blType, consignee, containers, canDate }) => ({ _id, fromBranch, blNo, blType, consignee, containers, canDate })),
    arrival,
  });
});

/** PUT /api/import/arrivals { vessel, arrivalDate, igmNo, igmDate } — saves it for every BL on that vessel. */
export const saveArrival = asyncHandler(async (req, res) => {
  const me = here();
  const { v, rows } = await vesselBls(me, req.body.vessel);
  const data = {
    arrivalDate: toDate(req.body.arrivalDate, 'Arrival Date'),
    igmNo: String(req.body.igmNo ?? '').trim().toUpperCase(),
    igmDate: toDate(req.body.igmDate, 'IGM Date'),
  };
  if (!data.arrivalDate) throw new AppError('Arrival Date is required');
  if (data.arrivalDate > todayLocal()) throw new AppError('Arrival Date cannot be in the future');
  if (data.igmNo.length > 40) throw new AppError('IGM / MRN No is too long (max 40)');
  const sailed = rows.map((r) => r.sailDate).filter(Boolean).map((d) => new Date(d));
  const lastSail = sailed.length ? new Date(Math.max(...sailed)) : null;
  if (lastSail && data.arrivalDate < lastSail) {
    throw new AppError(`Arrival Date cannot be before the sail date (${lastSail.toISOString().slice(0, 10).split('-').reverse().join('-')})`);
  }
  const arrival = await ImportArrival.findOneAndUpdate(
    { fromBranch: v.from, vessel: v.vessel, voyage: v.voyage },
    { $set: { ...data, updatedBy: req.user._id }, $setOnInsert: { createdBy: req.user._id } },
    { upsert: true, new: true, runValidators: true }
  ).lean();
  res.json({ message: `Arrival saved for ${rows.length} BL${rows.length === 1 ? '' : 's'}`, arrival });
});
