import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import Vessel from '../models/Vessel.js';
import BillOfLading, { BL_TYPES, BL_STATUSES, HOLD_STATUSES } from '../models/BillOfLading.js';
import Counter from '../models/Counter.js';
import ExportInvoice from '../models/ExportInvoice.js';
import { blPaymentStatus } from '../utils/blPayment.js';
import { blNotReady } from '../utils/blReady.js';
import { assertNoSwitchBl } from '../utils/switchBl.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { toDate, blank, branchTimeZone } from '../utils/dates.js';
import { usedElsewhere } from '../utils/branchModel.js';

// Bill of Lading → Split or Merge BL (group a booking's Depot Out containers into BLs) and Bill of Lading (fill in, print).

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LEG_KEYS = ['inlandFrom', 'portOfLoading', 'transhipment1', 'transhipment2', 'transhipment3', 'portOfDestination', 'inlandTo'];
const BOOKING_POPULATE = [
  { path: 'bookingParty', select: 'partyCode partyName' },
  { path: 'deliveryAgent', select: 'agentCode agentName' },
  ...LEG_KEYS.map((k) => ({ path: `${k}.place`, select: 'code name' })),
  { path: 'lines.vessel', select: 'vesselCode vesselName' },
];

/* ---------- From the DO: freight term and free days at destination ---------- */

/** The DO's Paymode (Prepaid / Collect) and Import Line Detn. (free days at destination, 0 when blank). */
const doTermsOf = (booking) => ({ paymode: booking?.paymode || 'Prepaid', freeDays: booking?.importLineDetention ?? 0 });

/**
 * What the BL shows and prints: the DO's values, or for an SOB BL the values locked when it became SOB.
 * fromDo is the DO now, so the page can tell Admin when the DO changed after the lock.
 */
export function blDoTerms(bl, booking) {
  const fromDo = doTermsOf(booking);
  const locked = bl.blType === 'SOB' && bl.doTerms?.lockedAt ? bl.doTerms : null;
  return {
    paymode: locked ? locked.paymode : fromDo.paymode,
    freeDays: locked ? locked.freeDays : fromDo.freeDays,
    lockedAt: locked ? locked.lockedAt : null,
    fromDo,
  };
}

/* ---------- BL number: FVM/<POL>/<MMYY>/<running no> ---------- */

/** INNSA → NSA (a UN/LOCODE without its country). Any other code is used whole, letters and digits only. */
export function polPart(code) {
  const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (/^[A-Z]{2}[A-Z0-9]{3}$/.test(c)) return c.slice(2);
  return c || 'XXX';
}

/** Month and year of `date` where the branch is, e.g. December 2026 → 1226. */
export function mmyy(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: branchTimeZone(), month: '2-digit', year: '2-digit' }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('month')}${get('year')}`;
}

/**
 * The running number never restarts: one counter for every month and port, so no two BLs share a number. Each branch
 * has its own counter, so a number another branch has already given is passed over.
 */
async function nextBlNo(polCode) {
  for (;;) {
    const { seq } = await Counter.findOneAndUpdate({ _id: 'billOfLading' }, { $inc: { seq: 1 } }, { new: true, upsert: true });
    const no = `FVM/${polPart(polCode)}/${mmyy()}/${String(seq).padStart(4, '0')}`;
    if (!(await usedElsewhere('BillOfLading', 'blNo', no))) return no;
  }
}

/* ---------- helpers ---------- */

/** A BL with an export invoice cannot be deleted (by merging or by taking all its containers off). */
async function checkNoInvoice(bls) {
  const inv = await ExportInvoice.findOne({ bl: { $in: bls.map((b) => b._id) } }).select('invAct blNo').lean();
  if (inv) throw new AppError(`BL ${inv.blNo} has invoice ${inv.invAct}, so it cannot be deleted. Ask Admin to delete the invoice first.`, 409);
}

/** Once a BL is Shipped on Board, only Admin may change it. */
function checkLock(bl, user) {
  if (bl.blType === 'SOB' && user.role !== 'Admin') {
    throw new AppError(`BL ${bl.blNo} is Shipped on Board (SOB). Only Admin can change it.`, 403);
  }
}

function idList(list, label) {
  if (!Array.isArray(list) || !list.length) throw new AppError(`Choose at least one container to ${label}`);
  if (list.length > 500) throw new AppError('Too many containers at once (500 at most)');
  if (!list.every((id) => mongoose.isValidObjectId(id))) throw new AppError('A chosen container is not valid');
  return [...new Set(list.map(String))];
}

async function loadBooking(id) {
  const booking = mongoose.isValidObjectId(id) && (await Booking.findById(id).populate(BOOKING_POPULATE).lean());
  if (!booking) throw new AppError('Booking not found', 404);
  return booking;
}

const placeName = (booking, key) => booking[key]?.place?.name || '';
const lineNo = (booking) => new Map(booking.lines.map((l, i) => [String(l._id), { ...l, no: i + 1 }]));
const vesselOf = (line) => (line ? [line.vessel?.vesselName, line.voyage].filter(Boolean).join(' / ') : '');

/** Boxes filled in from the booking when a BL is made; all of them stay editable on the Bill of Lading page. */
function prefill(booking, lineIds) {
  const pol = placeName(booking, 'portOfLoading');
  const pod = placeName(booking, 'portOfDestination');
  const lines = booking.lines.filter((l) => lineIds.has(String(l._id)));
  return {
    placeOfAcceptance: placeName(booking, 'inlandFrom') || pol,
    portOfLoading: pol,
    placeOfDischarge: pod,
    portOfDelivery: placeName(booking, 'inlandTo') || pod,
    route: ['transhipment1', 'transhipment2', 'transhipment3'].map((k) => placeName(booking, k)).filter(Boolean).join(', '),
    descriptionOfGoods: [...new Set(lines.map((l) => l.commodityDescription).filter(Boolean))].join('\n').slice(0, 4000),
    freightPayableAt: booking.paymode === 'Collect' ? pod : pol,
    placeOfIssue: pol,
  };
}

/** A BL row for the container card: the container from Container Master, with the booking line's FCL/LCL/MTY. */
const blRow = (c, lines) => ({
  container: c._id,
  containerNo: c.containerNo,
  size: c.size,
  containerType: c.containerType,
  cargoStatus: lines.get(String(c.bookingLine))?.containerStatus || 'FCL',
});

/* ---------- Split or Merge BL ---------- */

/**
 * GET /api/bl/bookings?field=bookingNo|blNo|actBlNo&match=equal|like&value=&from=&to=
 * Bookings with containers out of the depot (the only ones that can get a BL), newest first.
 */
export const blBookings = asyncHandler(async (req, res) => {
  const field = ['bookingNo', 'blNo', 'actBlNo'].includes(req.query.field) ? req.query.field : 'bookingNo';
  const value = String(req.query.value || '').trim().toUpperCase();
  const like = req.query.match !== 'equal';
  const test = like ? { $regex: escapeRegex(value), $options: 'i' } : value;

  const filter = { _id: { $in: await Container.distinct('booking', { status: 'Depot Out', booking: { $ne: null } }) } };
  if (value && field === 'bookingNo') filter.bookingNo = test;
  if (value && field !== 'bookingNo') {
    const ids = await BillOfLading.distinct('booking', { [field]: test });
    filter._id.$in = filter._id.$in.filter((id) => ids.some((x) => String(x) === String(id)));
  }
  const from = toDate(req.query.from, 'From Date');
  const to = toDate(req.query.to, 'To Date');
  if (from || to) {
    filter.bookingDate = {};
    if (from) filter.bookingDate.$gte = from;
    if (to) filter.bookingDate.$lte = to;
  }

  const bookings = await Booking.find(filter)
    .select('bookingNo doNo refNo bookingDate bookingParty portOfLoading portOfDestination status')
    .populate([
      { path: 'bookingParty', select: 'partyName' },
      { path: 'portOfLoading.place', select: 'code name' },
      { path: 'portOfDestination.place', select: 'code name' },
    ])
    .sort({ bookingDate: -1, createdAt: -1 })
    .limit(200)
    .lean();
  const ids = bookings.map((b) => b._id);
  const [outRows, bls] = await Promise.all([
    Container.aggregate([{ $match: { booking: { $in: ids }, status: 'Depot Out' } }, { $group: { _id: '$booking', n: { $sum: 1 } } }]),
    BillOfLading.find({ booking: { $in: ids } }).select('booking blNo').sort({ createdAt: 1 }).lean(),
  ]);
  const outBy = Object.fromEntries(outRows.map((r) => [String(r._id), r.n]));
  const data = bookings.map((b) => ({
    ...b,
    containersOut: outBy[String(b._id)] || 0,
    blNos: bls.filter((x) => String(x.booking) === String(b._id)).map((x) => x.blNo),
  }));
  res.json({ data });
});

/** GET /api/bl/booking/:bookingId — the booking, its Depot Out containers (and the BL each is on) and its BLs. */
export const blBookingDetails = asyncHandler(async (req, res) => {
  const booking = await loadBooking(req.params.bookingId);
  const lines = lineNo(booking);
  const [containers, bls] = await Promise.all([
    Container.find({ booking: booking._id, status: 'Depot Out' })
      .select('containerNo size containerType bookingLine outDate')
      .sort({ outDate: 1, containerNo: 1 })
      .lean(),
    BillOfLading.find({ booking: booking._id })
      .select('blNo actBlNo blType blStatus holdStatus containers.container containers.containerNo createdAt')
      .sort({ createdAt: 1 })
      .lean(),
  ]);
  const blOf = new Map();
  for (const bl of bls) for (const c of bl.containers) blOf.set(String(c.container), { _id: bl._id, blNo: bl.blNo, blType: bl.blType });

  const withNo = [...lines.values()];
  const noOfBlSet = withNo.filter((l) => l.noOfBl != null);
  res.json({
    booking: {
      ...booking,
      lines: withNo.map((l) => ({ ...l, vesselVoyage: vesselOf(l) })),
    },
    expectedBls: noOfBlSet.length ? noOfBlSet.reduce((s, l) => s + l.noOfBl, 0) : null,
    containers: containers.map((c) => {
      const l = lines.get(String(c.bookingLine));
      return { ...c, lineNo: l?.no || null, vesselVoyage: vesselOf(l), cargoStatus: l?.containerStatus || '', bl: blOf.get(String(c._id)) || null };
    }),
    bls: bls.map(({ containers: cs, ...bl }) => ({ ...bl, containerCount: cs.length, containerNos: cs.map((c) => c.containerNo) })),
  });
});

/**
 * POST /api/bl/booking/:bookingId/assign  { containers: [id], target: 'new' | <blId> | 'none' }
 * 'new' makes a new BL (split), <blId> moves the containers onto that BL of the same booking, 'none' takes them off.
 * A BL left with no containers is deleted; its number is never used again.
 */
export const assignContainers = asyncHandler(async (req, res) => {
  const booking = await loadBooking(req.params.bookingId);
  if (booking.status === 'Cancelled') throw new AppError(`Booking ${booking.bookingNo} is cancelled`);
  const chosen = idList(req.body.containers, req.body.target === 'none' ? 'take off the BL' : 'put on a BL');
  const target = String(req.body.target || '');

  const containers = await Container.find({ _id: { $in: chosen }, booking: booking._id, status: 'Depot Out' })
    .select('containerNo size containerType bookingLine')
    .lean();
  if (containers.length !== chosen.length) {
    throw new AppError(`${chosen.length - containers.length} of the chosen containers are no longer out of the depot for this booking. Press Refresh.`, 409);
  }

  let targetBl = null;
  if (target !== 'new' && target !== 'none') {
    targetBl = mongoose.isValidObjectId(target) && (await BillOfLading.findOne({ _id: target, booking: booking._id }));
    if (!targetBl) throw new AppError('Choose a BL of this booking', 404);
    checkLock(targetBl, req.user);
  }

  // The BLs the containers are on now (other than the target) lose them.
  const sources = await BillOfLading.find({ 'containers.container': { $in: chosen }, _id: { $ne: targetBl?._id } });
  sources.forEach((bl) => checkLock(bl, req.user));
  if (target === 'none' && !sources.length) throw new AppError('None of the chosen containers are on a BL');
  // A 1st BL with a switch BL keeps its containers.
  await assertNoSwitchBl([...sources, ...(targetBl ? [targetBl] : [])], 'its containers cannot be changed');

  // Keep the seals and weights already typed for a container when it moves to another BL.
  const kept = new Map();
  for (const bl of sources) for (const c of bl.containers) if (chosen.includes(String(c.container))) kept.set(String(c.container), c.toObject());

  await checkNoInvoice(sources.filter((bl) => bl.containers.every((c) => chosen.includes(String(c.container)))));

  const emptied = [];
  for (const bl of sources) {
    bl.containers = bl.containers.filter((c) => !chosen.includes(String(c.container)));
    if (!bl.containers.length) {
      emptied.push(bl.blNo);
      await bl.deleteOne();
    } else {
      bl.updatedBy = req.user._id;
      await bl.save();
    }
  }

  const lines = lineNo(booking);
  const rows = containers.map((c) => kept.get(String(c._id)) || blRow(c, lines));
  const nos = containers.map((c) => c.containerNo).join(', ');
  const gone = emptied.length ? ` BL ${emptied.join(', ')} had no containers left and was deleted.` : '';

  if (target === 'new') {
    const lineIds = new Set(containers.map((c) => String(c.bookingLine)));
    const bl = await BillOfLading.create({
      blNo: await nextBlNo(booking.portOfLoading?.place?.code),
      booking: booking._id,
      containers: rows,
      ...prefill(booking, lineIds),
      createdBy: req.user._id,
      updatedBy: req.user._id,
    });
    return res.status(201).json({ message: `BL ${bl.blNo} made with ${rows.length} container(s).${gone}`, bl: { _id: bl._id, blNo: bl.blNo } });
  }
  if (targetBl) {
    const have = new Set(targetBl.containers.map((c) => String(c.container)));
    targetBl.containers.push(...rows.filter((r) => !have.has(String(r.container))));
    targetBl.updatedBy = req.user._id;
    await targetBl.save();
    return res.json({ message: `${nos} moved to BL ${targetBl.blNo}.${gone}` });
  }
  res.json({ message: `${nos} taken off the BL.${gone}` });
});

/** POST /api/bl/:id/merge { into } — moves every container of this BL onto another BL of the same booking and deletes this one. */
export const mergeBl = asyncHandler(async (req, res) => {
  const from = mongoose.isValidObjectId(req.params.id) && (await BillOfLading.findById(req.params.id));
  if (!from) throw new AppError('BL not found', 404);
  const into = mongoose.isValidObjectId(req.body.into) && (await BillOfLading.findById(req.body.into));
  if (!into) throw new AppError('Choose the BL to merge into', 404);
  if (String(from._id) === String(into._id)) throw new AppError('Choose a different BL to merge into');
  if (String(from.booking) !== String(into.booking)) throw new AppError('BLs can be merged only inside one booking');
  checkLock(from, req.user);
  checkLock(into, req.user);
  await assertNoSwitchBl([from, into], 'it cannot be merged');
  await checkNoInvoice([from]);

  const moved = from.containers.map((c) => c.toObject());
  await from.deleteOne();
  into.containers.push(...moved);
  into.updatedBy = req.user._id;
  await into.save();
  res.json({ message: `BL ${from.blNo} merged into BL ${into.blNo} (${moved.length} container(s) moved). BL ${from.blNo} is deleted.` });
});

/** PATCH /api/bl/:id/act-bl { actBlNo } */
export const setActBl = asyncHandler(async (req, res) => {
  const bl = mongoose.isValidObjectId(req.params.id) && (await BillOfLading.findById(req.params.id));
  if (!bl) throw new AppError('BL not found', 404);
  checkLock(bl, req.user);
  bl.actBlNo = String(req.body.actBlNo || '').trim();
  bl.updatedBy = req.user._id;
  await bl.save();
  res.json({ message: bl.actBlNo ? `Act BL No of ${bl.blNo} saved` : `Act BL No of ${bl.blNo} cleared`, actBlNo: bl.actBlNo });
});

/* ---------- Bill of Lading ---------- */

/** GET /api/bl/options — every BL No (with its booking) for the "BL No" picker. */
export const blOptions = asyncHandler(async (_req, res) => {
  const bls = await BillOfLading.find().select('blNo actBlNo booking createdAt').populate('booking', 'bookingNo').sort({ createdAt: -1 }).limit(5000).lean();
  res.json({ data: bls.map((b) => ({ _id: b._id, blNo: b.blNo, actBlNo: b.actBlNo, bookingNo: b.booking?.bookingNo || '' })) });
});

/** GET /api/bl/filter-options — the vessels of bookings that have BLs, for the list's Vessel filter. */
export const blFilterOptions = asyncHandler(async (_req, res) => {
  const bookingIds = await BillOfLading.distinct('booking');
  const vesselIds = await Booking.distinct('lines.vessel', { _id: { $in: bookingIds } });
  const vessels = await Vessel.find({ _id: { $in: vesselIds } }).select('vesselName vesselCode').sort({ vesselName: 1 }).lean();
  res.json({ vessels });
});

/**
 * GET /api/bl?search=&vessel=&blType=&blStatus=&hold=&from=&to=&page=&limit=
 * BLs newest first. Search looks at BL No, Act BL No, Booking No, shipper and consignee. Dates are when the BL was made.
 */
export const listBls = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const and = [];

  const search = String(req.query.search || '').trim();
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    const bookings = await Booking.distinct('_id', { bookingNo: rx });
    and.push({ $or: [{ blNo: rx }, { actBlNo: rx }, { shipper: rx }, { consignee: rx }, { booking: { $in: bookings } }] });
  }
  if (mongoose.isValidObjectId(req.query.vessel)) {
    and.push({ booking: { $in: await Booking.distinct('_id', { 'lines.vessel': req.query.vessel }) } });
  }
  if (BL_TYPES.includes(req.query.blType)) and.push({ blType: req.query.blType });
  if (BL_STATUSES.includes(req.query.blStatus)) and.push({ blStatus: req.query.blStatus });
  if (HOLD_STATUSES.includes(req.query.hold)) and.push({ holdStatus: req.query.hold });
  const from = toDate(req.query.from, 'From Date');
  const to = toDate(req.query.to, 'To Date');
  if (from) and.push({ createdAt: { $gte: from } });
  if (to) and.push({ createdAt: { $lt: new Date(to.getTime() + 86400000) } });

  const filter = and.length ? { $and: and } : {};
  const [rows, total] = await Promise.all([
    BillOfLading.find(filter)
      .select('blNo actBlNo booking shipper consignee blType blStatus holdStatus containers.containerNo containers.size containers.containerType createdAt')
      .populate({
        path: 'booking',
        select: 'bookingNo doNo lines.vessel lines.voyage portOfLoading portOfDestination',
        populate: [
          { path: 'lines.vessel', select: 'vesselName' },
          { path: 'portOfLoading.place', select: 'code name' },
          { path: 'portOfDestination.place', select: 'code name' },
        ],
      })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    BillOfLading.countDocuments(filter),
  ]);
  const data = rows.map((bl) => ({
    ...bl,
    vesselVoyage: [...new Set((bl.booking?.lines || []).map(vesselOf).filter(Boolean))].join(', '),
  }));
  res.json({ data, total, page, limit, pages: Math.max(Math.ceil(total / limit), 1) });
});

/**
 * One BL with its booking's details for the read-only boxes, in the branch being worked in.
 * Import → Bill of Lading uses it too (inside the exporting branch), without the payment state.
 */
export async function blDetail(id, { withPayment = true } = {}) {
  const bl = mongoose.isValidObjectId(id) && (await BillOfLading.findById(id).populate([
    { path: 'createdBy', select: 'name' },
    { path: 'updatedBy', select: 'name' },
  ]).lean());
  if (!bl) throw new AppError('BL not found', 404);
  const booking = await Booking.findById(bl.booking).populate(BOOKING_POPULATE).lean();
  const lines = booking ? lineNo(booking) : new Map();
  const boxes = await Container.find({ _id: { $in: bl.containers.map((c) => c.container) } }).select('bookingLine sailDate').lean();
  const blLines = [...new Set(boxes.map((c) => String(c.bookingLine)))].map((id) => lines.get(id)).filter(Boolean);
  // Export → Vessel Sailing: how many of this BL's containers have sailed, and the last sail date.
  const sailedDates = boxes.map((c) => c.sailDate).filter(Boolean).sort((a, b) => a - b);
  const sailing = { total: boxes.length, sailed: sailedDates.length, date: sailedDates.at(-1) || null };
  return {
    ...bl,
    booking: booking && {
      _id: booking._id,
      bookingNo: booking.bookingNo,
      doNo: booking.doNo,
      bookingParty: booking.bookingParty,
      deliveryAgent: booking.deliveryAgent,
      paymode: booking.paymode,
      status: booking.status,
    },
    vesselVoyage: [...new Set(blLines.map(vesselOf).filter(Boolean))].join(', '),
    cargoType: [...new Set(blLines.map((l) => l.containerStatus).filter(Boolean))].join(' / '),
    sailing,
    doTerms: blDoTerms(bl, booking),
    ...(withPayment ? { payment: await blPaymentStatus(bl._id) } : {}),
  };
}

/** GET /api/bl/:id — the BL with its booking's details for the read-only boxes. */
export const getBl = asyncHandler(async (req, res) => {
  res.json(await blDetail(req.params.id));
});

const TEXT_FIELDS = [
  'shipper', 'shipperAddress', 'consignee', 'consigneeAddress', 'consigneeEmail', 'notify', 'notifyEmail',
  'placeOfAcceptance', 'portOfLoading', 'placeOfDischarge', 'portOfDelivery', 'modeOfTransport', 'route',
  'marksNos', 'descriptionOfGoods', 'packages', 'measurement', 'netWeight', 'grossWeight',
  'freightPayableAt', 'freightAmount', 'placeOfIssue', 'holdNote', 'actBlNo',
];
const CHOICES = { blType: BL_TYPES, blStatus: BL_STATUSES, holdStatus: HOLD_STATUSES };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NUM_FIELDS = ['pieces', 'tareWeight', 'netWeight', 'grossWeight'];

function num(v, label) {
  if (blank(v)) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new AppError(`${label} must be a number, 0 or more`);
  return n;
}

/** PUT /api/bl/:id — saves the Bill of Lading form. Containers cannot be added or removed here, only their details. */
export const updateBl = asyncHandler(async (req, res) => {
  const bl = mongoose.isValidObjectId(req.params.id) && (await BillOfLading.findById(req.params.id));
  if (!bl) throw new AppError('BL not found', 404);
  checkLock(bl, req.user);
  const b = req.body || {};
  const wasType = bl.blType;

  for (const k of TEXT_FIELDS) if (b[k] !== undefined) bl[k] = String(b[k] ?? '').trim();
  for (const [k, list] of Object.entries(CHOICES)) {
    if (b[k] === undefined) continue;
    if (!list.includes(b[k])) throw new AppError(`${k === 'holdStatus' ? 'Release / Hold' : k === 'blType' ? 'BL Type' : 'BL Status'} is not valid`);
    bl[k] = b[k];
  }
  for (const k of ['consigneeEmail', 'notifyEmail']) {
    const bad = bl[k].split(/[,;\s]+/).filter(Boolean).find((e) => !EMAIL_RE.test(e));
    if (bad) throw new AppError(`${k === 'consigneeEmail' ? 'Consignee' : 'Notify'} email "${bad}" is not valid`);
  }
  // A BL becomes RFS only once all its containers are ported in, SOB once they have also sailed (Admin too),
  // and either only once its invoice is approved and paid, or marked CREDIT.
  if (bl.blType !== wasType && bl.blType !== 'DRAFT') {
    const notReady = await blNotReady(bl, bl.blType);
    if (notReady) throw new AppError(notReady, 409);
    const pay = await blPaymentStatus(bl._id);
    if (!pay.ok) throw new AppError(`BL ${bl.blNo} cannot be made ${bl.blType}. ${pay.message}`, 409);
  }
  // A 1st BL with a switch BL stays RFS / SOB.
  if (bl.blType === 'DRAFT' && wasType !== 'DRAFT') await assertNoSwitchBl([bl], 'it cannot go back to DRAFT');
  // Booking 360's "Final BL issued": when it first left DRAFT, and who did it.
  if (bl.blType === 'DRAFT') {
    bl.finalAt = null;
    bl.finalBy = null;
  } else if (wasType === 'DRAFT') {
    bl.finalAt = new Date();
    bl.finalBy = req.user._id;
  }
  if (b.blDate !== undefined) bl.blDate = toDate(b.blDate, 'Date');
  if (b.dateOfIssue !== undefined) bl.dateOfIssue = toDate(b.dateOfIssue, 'Date of Issue');
  if (b.noOfOriginals !== undefined) bl.noOfOriginals = blank(b.noOfOriginals) ? 3 : Number(b.noOfOriginals);

  if (Array.isArray(b.containers)) {
    const byId = new Map(b.containers.map((c) => [String(c.container), c]));
    for (const c of bl.containers) {
      const n = byId.get(String(c.container));
      if (!n) continue;
      c.agentSeal = String(n.agentSeal ?? '').trim();
      c.customsSeal = String(n.customsSeal ?? '').trim();
      if (n.cargoStatus) c.cargoStatus = n.cargoStatus;
      for (const k of NUM_FIELDS) c[k] = num(n[k], `${c.containerNo} ${k.replace(/([A-Z])/g, ' $1').toLowerCase()}`);
    }
  }
  // An SOB BL keeps the DO's freight term and free days as they are now; Admin can take them again (refreshDoTerms).
  const booking = await Booking.findById(bl.booking).select('paymode importLineDetention').lean();
  if (bl.blType !== 'SOB') bl.doTerms = null;
  else if (!bl.doTerms?.lockedAt || b.refreshDoTerms === true) bl.doTerms = { ...doTermsOf(booking), lockedAt: new Date() };
  bl.updatedBy = req.user._id;
  await bl.save();
  res.json({ message: `BL ${bl.blNo} saved`, bl: { ...bl.toObject(), doTerms: blDoTerms(bl, booking) } });
});
