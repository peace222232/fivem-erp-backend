import mongoose from 'mongoose';
import Port from '../models/Port.js';
import Booking from '../models/Booking.js';
import Counter from '../models/Counter.js';
import SwitchBl from '../models/SwitchBl.js';
import SwitchInvoice from '../models/SwitchInvoice.js';
import { paymentStatusOf } from '../utils/blPayment.js';
import { TS_LEGS } from '../models/Transhipment.js';
import { BL_TYPES, BL_STATUSES, HOLD_STATUSES } from '../models/BillOfLading.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { toDate, blank } from '../utils/dates.js';
import { BRANCHES } from '../utils/branches.js';
import { currentBranch, runInBranch, usedElsewhere } from '../utils/branchModel.js';
import { ownPortIds } from '../utils/transhipment.js';
import { firstBlCandidates, parseFirstKey, switchLeg, switchBlsOf, tsStatusOf, fillFromTs } from '../utils/switchBl.js';
import { blDetail, polPart, mmyy } from './blController.js';

// Bill of Lading → Switch BL: new papers issued at our transhipment port for a 1st BL of any branch.
// Kept in this branch; the 1st BL and its booking stay in their own branch and are only read.

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fromName = (code) => BRANCHES[code]?.name || code;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** FVM/SW/<T/S port>/<MMYY>/<running no>, e.g. FVM/SW/JEA/1226/0001. One running number per branch; numbers another branch gave are passed over. */
async function nextSwitchNo(portCode) {
  for (;;) {
    const { seq } = await Counter.findOneAndUpdate({ _id: 'switchBl' }, { $inc: { seq: 1 } }, { new: true, upsert: true });
    const no = `FVM/SW/${polPart(portCode)}/${mmyy()}/${String(seq).padStart(4, '0')}`;
    if (!(await usedElsewhere('SwitchBl', 'switchBlNo', no))) return no;
  }
}

function checkLock(sw, user) {
  if (sw.blType === 'SOB' && user.role !== 'Admin') {
    throw new AppError(`Switch BL ${sw.switchBlNo} is Shipped on Board (SOB). Only Admin can change it.`, 403);
  }
}

async function load(id) {
  const sw = mongoose.isValidObjectId(id) && (await SwitchBl.findById(id));
  if (!sw) throw new AppError('Switch BL not found', 404);
  return sw;
}

const vesselVoyage = (sw) => [sw.vesselName, sw.voyage].filter(Boolean).join(' / ');

/** The switch BL as the page and the PDF read it (the PDF reads it like a normal BL). */
async function detail(sw) {
  const ts = await tsStatusOf(sw);
  if (fillFromTs(sw, ts)) await sw.save();
  await sw.populate([{ path: 'createdBy', select: 'name' }, { path: 'updatedBy', select: 'name' }, { path: 'tsPort', select: 'code name' }]);
  const o = sw.toObject();
  const invoice = await SwitchInvoice.findOne({ bl: sw._id, kind: 'MAIN' })
    .select('invAct checked credit creditDate actualTotal balanceAmount')
    .lean();
  return {
    ...o,
    blNo: o.switchBlNo,
    fromName: fromName(o.fromBranch),
    booking: { _id: o.booking, bookingNo: o.bookingNo, deliveryAgent: { agentName: o.deliveryAgent } },
    vesselVoyage: vesselVoyage(o),
    ts,
    invoice, // the switch invoice (Bill Process → Switch Invoice), or null
    canHold: Boolean(invoice), // HOLD only once the switch invoice exists
    payment: await paymentStatusOf(SwitchInvoice, sw._id, ''),
  };
}

/* ---------- Create ---------- */

/** GET /api/switch-bl/candidates: 1st BLs (RFS / SOB, any branch) transhipping at our port, with no switch BL yet. */
export const candidates = asyncHandler(async (_req, res) => {
  res.json({ data: await firstBlCandidates(currentBranch()) });
});

const COPY = [
  'shipper', 'shipperAddress', 'consignee', 'consigneeAddress', 'consigneeEmail', 'notify', 'notifyEmail',
  'modeOfTransport', 'portOfDelivery', 'marksNos', 'descriptionOfGoods', 'packages', 'measurement', 'netWeight', 'grossWeight',
  'freightPayableAt', 'freightAmount', 'noOfOriginals', 'blStatus',
];
const CONTAINER_COPY = ['container', 'containerNo', 'size', 'containerType', 'agentSeal', 'customsSeal', 'pieces', 'cargoStatus', 'tareWeight', 'netWeight', 'grossWeight'];

/** POST /api/switch-bl { firstBl: "MUM:<id>" }: copies the 1st BL into a new DRAFT switch BL. */
export const createSwitchBl = asyncHandler(async (req, res) => {
  const key = parseFirstKey(req.body.firstBl);
  if (!key) throw new AppError('Choose a 1st BL');
  const here = currentBranch();
  const mine = new Set((await ownPortIds(here)).map(String));

  const { first, booking } = await runInBranch(key.from, async () => {
    const d = await blDetail(key.blId, { withPayment: false });
    const b = await Booking.findById(d.booking?._id)
      .select(`bookingNo status ${TS_LEGS.map((l) => `${l}.place`).join(' ')}`)
      .populate(TS_LEGS.map((l) => ({ path: `${l}.place`, select: 'code name' })))
      .lean();
    return { first: d, booking: b };
  });
  if (!booking) throw new AppError(`The booking of BL ${first.blNo} was not found`, 404);
  if (booking.status === 'Cancelled') throw new AppError(`Booking ${booking.bookingNo} is cancelled`, 409);
  if (!['RFS', 'SOB'].includes(first.blType)) {
    throw new AppError(`BL ${first.blNo} is still DRAFT. A switch BL can be made only once the 1st BL is RFS or SOB.`, 409);
  }
  const leg = switchLeg(booking, mine);
  if (!leg) throw new AppError(`Booking ${booking.bookingNo} does not tranship at a ${here.name} port`, 409);
  const [taken] = await switchBlsOf(key.from, [first._id]);
  if (taken) throw new AppError(`BL ${first.blNo} already has Switch BL ${taken.switchBlNo} (${fromName(taken.branch)})`, 409);
  const port = await Port.findById(booking[leg].place._id).select('code name').lean();
  if (!port) throw new AppError('The T/S port is not in Port Master', 409);

  const later = TS_LEGS.slice(TS_LEGS.indexOf(leg) + 1).map((l) => booking[l]?.place?.name).filter(Boolean);
  const sw = new SwitchBl({
    fromBranch: key.from,
    firstBl: first._id,
    firstBlNo: first.blNo,
    booking: booking._id,
    bookingNo: booking.bookingNo,
    leg,
    tsPort: port._id,
    containers: first.containers.map((c) => Object.fromEntries(CONTAINER_COPY.map((k) => [k, c[k] ?? null]))),
    ...Object.fromEntries(COPY.map((k) => [k, first[k] ?? undefined])),
    placeOfAcceptance: port.name,
    portOfLoading: port.name,
    placeOfIssue: port.name,
    route: later.join(', '),
    cargoType: first.cargoType || '',
    doTerms: first.doTerms ? { paymode: first.doTerms.paymode, freeDays: first.doTerms.freeDays } : null,
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });
  for (const c of sw.containers) for (const k of ['agentSeal', 'customsSeal']) c[k] = c[k] || '';
  fillFromTs(sw, await tsStatusOf(sw));
  if (!sw.deliveryAgent) sw.deliveryAgent = first.booking?.deliveryAgent?.agentName || '';
  sw.switchBlNo = await nextSwitchNo(port.code);
  try {
    await sw.save();
  } catch (err) {
    if (err?.code === 11000) throw new AppError(`BL ${first.blNo} already has a switch BL. Press Refresh.`, 409);
    throw err;
  }
  res.status(201).json({ message: `Switch BL ${sw.switchBlNo} made from BL ${first.blNo}`, bl: { _id: sw._id, switchBlNo: sw.switchBlNo } });
});

/* ---------- List, open ---------- */

/** GET /api/switch-bl/options: every switch BL No for the picker. */
export const switchOptions = asyncHandler(async (_req, res) => {
  const rows = await SwitchBl.find().select('switchBlNo firstBlNo bookingNo actBlNo').sort({ createdAt: -1 }).limit(5000).lean();
  res.json({ data: rows });
});

/** GET /api/switch-bl?search=&blType=&blStatus=&from=&to=&page=&limit= */
export const listSwitchBls = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const and = [];
  const search = String(req.query.search || '').trim();
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    and.push({ $or: ['switchBlNo', 'firstBlNo', 'actBlNo', 'bookingNo', 'shipper', 'consignee'].map((k) => ({ [k]: rx })) });
  }
  if (BL_TYPES.includes(req.query.blType)) and.push({ blType: req.query.blType });
  if (BL_STATUSES.includes(req.query.blStatus)) and.push({ blStatus: req.query.blStatus });
  const from = toDate(req.query.from, 'From Date');
  const to = toDate(req.query.to, 'To Date');
  if (from) and.push({ createdAt: { $gte: from } });
  if (to) and.push({ createdAt: { $lt: new Date(to.getTime() + 86400000) } });
  const filter = and.length ? { $and: and } : {};
  const [rows, total] = await Promise.all([
    SwitchBl.find(filter)
      .select('switchBlNo actBlNo firstBlNo fromBranch booking bookingNo shipper blType blStatus holdStatus vesselName voyage portOfLoading placeOfDischarge containers.size containers.containerType createdAt')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    SwitchBl.countDocuments(filter),
  ]);
  const data = rows.map((r) => ({ ...r, fromName: fromName(r.fromBranch), vesselVoyage: vesselVoyage(r) }));
  res.json({ data, total, page, limit, pages: Math.max(Math.ceil(total / limit), 1) });
});

/** GET /api/switch-bl/:id */
export const getSwitchBl = asyncHandler(async (req, res) => {
  res.json(await detail(await load(req.params.id)));
});

/* ---------- Save, delete ---------- */

const TEXT_FIELDS = [
  'shipper', 'shipperAddress', 'consignee', 'consigneeAddress', 'consigneeEmail', 'notify', 'notifyEmail', 'deliveryAgent',
  'vesselName', 'voyage', 'placeOfAcceptance', 'portOfLoading', 'placeOfDischarge', 'portOfDelivery', 'modeOfTransport', 'route',
  'marksNos', 'descriptionOfGoods', 'packages', 'measurement', 'netWeight', 'grossWeight',
  'freightPayableAt', 'freightAmount', 'placeOfIssue', 'holdNote', 'actBlNo',
];
const CHOICES = { blType: BL_TYPES, blStatus: BL_STATUSES, holdStatus: HOLD_STATUSES };
const LABELS = { blType: 'BL Type', blStatus: 'BL Status', holdStatus: 'Release / Hold' };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NUM_FIELDS = ['pieces', 'tareWeight', 'netWeight', 'grossWeight'];

function num(v, label) {
  if (blank(v)) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new AppError(`${label} must be a number, 0 or more`);
  return n;
}

/** The message when the containers have not reached `type` at the T/S port, or ''. */
function notReady(sw, ts, type) {
  const head = `Switch BL ${sw.switchBlNo} cannot be made ${type}: `;
  if (!ts.arrivedAll) {
    return `${head}${ts.notArrived.length} of ${plural(ts.total, 'container')} not T/S arrived yet (${ts.notArrived.join(', ')}). Do T/S Vessel Arrived first.`;
  }
  if (type === 'SOB' && !ts.sailedAll) {
    return `${head}${ts.notSailed.length} of ${plural(ts.total, 'container')} not sailed onwards yet (${ts.notSailed.join(', ')}). Do T/S Vessel Sailing first, or make it RFS.`;
  }
  return '';
}

/** PUT /api/switch-bl/:id: saves the form. The container list is fixed; only their details change. */
export const updateSwitchBl = asyncHandler(async (req, res) => {
  const sw = await load(req.params.id);
  checkLock(sw, req.user);
  const b = req.body || {};
  const wasType = sw.blType;

  for (const k of TEXT_FIELDS) if (b[k] !== undefined) sw[k] = String(b[k] ?? '').trim();
  for (const [k, list] of Object.entries(CHOICES)) {
    if (b[k] === undefined) continue;
    if (!list.includes(b[k])) throw new AppError(`${LABELS[k]} is not valid`);
    sw[k] = b[k];
  }
  // Until the switch invoice (Bill Process → Switch Invoice) exists, a switch BL is always RELEASE.
  if (sw.holdStatus === 'HOLD' && !(await SwitchInvoice.exists({ bl: sw._id }))) {
    throw new AppError('A switch BL can be put on HOLD only once its switch invoice is made. Until then it stays RELEASE.', 409);
  }
  for (const k of ['consigneeEmail', 'notifyEmail']) {
    const bad = sw[k].split(/[,;\s]+/).filter(Boolean).find((e) => !EMAIL_RE.test(e));
    if (bad) throw new AppError(`${k === 'consigneeEmail' ? 'Consignee' : 'Notify'} email "${bad}" is not valid`);
  }
  // RFS once every container arrived at the T/S port, SOB once every one sailed onwards (Admin too).
  if (sw.blType !== wasType && sw.blType !== 'DRAFT') {
    const msg = notReady(sw, await tsStatusOf(sw), sw.blType);
    if (msg) throw new AppError(msg, 409);
    // With a switch invoice: only once it is approved and paid, or marked CREDIT. Without one: no payment needed.
    const pay = await paymentStatusOf(SwitchInvoice, sw._id, '');
    if (!pay.ok) throw new AppError(`Switch BL ${sw.switchBlNo} cannot be made ${sw.blType}. ${pay.message.replace('Export Invoice', 'Switch Invoice')}`, 409);
  }
  if (sw.blType === 'DRAFT') {
    sw.finalAt = null;
    sw.finalBy = null;
  } else if (wasType === 'DRAFT') {
    sw.finalAt = new Date();
    sw.finalBy = req.user._id;
  }
  if (b.blDate !== undefined) sw.blDate = toDate(b.blDate, 'Date');
  if (b.dateOfIssue !== undefined) sw.dateOfIssue = toDate(b.dateOfIssue, 'Date of Issue');
  if (b.noOfOriginals !== undefined) sw.noOfOriginals = blank(b.noOfOriginals) ? 3 : Number(b.noOfOriginals);

  if (Array.isArray(b.containers)) {
    const byId = new Map(b.containers.map((c) => [String(c.container), c]));
    for (const c of sw.containers) {
      const n = byId.get(String(c.container));
      if (!n) continue;
      c.agentSeal = String(n.agentSeal ?? '').trim();
      c.customsSeal = String(n.customsSeal ?? '').trim();
      if (n.cargoStatus) c.cargoStatus = n.cargoStatus;
      for (const k of NUM_FIELDS) c[k] = num(n[k], `${c.containerNo} ${k.replace(/([A-Z])/g, ' $1').toLowerCase()}`);
    }
  }
  sw.updatedBy = req.user._id;
  await sw.save();
  res.json({ message: `Switch BL ${sw.switchBlNo} saved`, bl: await detail(sw) });
});

/** DELETE /api/switch-bl/:id (Admin): only a DRAFT switch BL. Its number is not used again. */
export const deleteSwitchBl = asyncHandler(async (req, res) => {
  const sw = await load(req.params.id);
  if (sw.blType !== 'DRAFT') throw new AppError(`Switch BL ${sw.switchBlNo} is ${sw.blType}. Make it DRAFT first, then delete it.`, 409);
  const inv = await SwitchInvoice.findOne({ bl: sw._id }).select('invAct').lean();
  if (inv) throw new AppError(`Switch BL ${sw.switchBlNo} has switch invoice ${inv.invAct}. Delete the invoice first (Bill Process → Switch Invoice), then the switch BL.`, 409);
  await sw.deleteOne();
  res.json({ message: `Switch BL ${sw.switchBlNo} deleted. BL ${sw.firstBlNo} can be changed again.` });
});
