import mongoose from 'mongoose';
import ExportInvoice, { PAY_TYPES } from '../models/ExportInvoice.js';
import { currentBranch } from '../utils/branchModel.js';
import { BRANCHES } from '../utils/branches.js';
import Agent from '../models/Agent.js';
import BillOfLading from '../models/BillOfLading.js';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import Vessel from '../models/Vessel.js';
import IncomeCharge from '../models/IncomeCharge.js';
import Counter from '../models/Counter.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { blank, todayLocal, toDate } from '../utils/dates.js';
import { calcLine, calcTotals, financialYear, yymm, blActOf, round2 } from '../utils/invoiceMath.js';
import { rateOn } from './exchangeRateController.js';
import { polPart } from './blController.js';

// Bill Process → Export Invoice. One invoice per BL, made from the BL, its DO and the Income Master.

export const COMPANY_STATE_CODE = '27'; // FIVEM is in Maharashtra: same state → CGST + SGST, else IGST

const WHO = [
  { path: 'checkedBy', select: 'name' },
  { path: 'createdBy', select: 'name' },
  { path: 'updatedBy', select: 'name' },
  { path: 'creditBy', select: 'name' },
  { path: 'payments.createdBy', select: 'name' },
  { path: 'payments.approvedBy', select: 'name' },
];
const BOOKING_POPULATE = [
  { path: 'bookingParty' },
  { path: 'portOfLoading.place', select: 'code name' },
  { path: 'portOfLoading.agent', select: 'agentCode agentName' },
  { path: 'portOfDestination.place', select: 'code name' },
  { path: 'lines.vessel', select: 'vesselName' },
];

const isId = (v) => mongoose.isValidObjectId(v);

// The branch being worked in: Mumbai bills GST in INR, Dubai bills VAT in AED.
const br = () => currentBranch() || BRANCHES.MUM;
const isVat = () => br().tax === 'VAT';
const taxWord = () => (isVat() ? 'VAT' : 'GST');
/** Money for messages: ₹1234.5 in Mumbai, AED 1234.5 in Dubai. */
const cash = (n) => (br().currency === 'INR' ? `₹${n}` : `${br().currency} ${n}`);
const groupKey = (size, type) => `${size || ''}|${type || ''}`;

/** Container size/type groups on a BL, e.g. [{ size: '20', containerType: 'GP', qty: 2 }]. */
function blGroups(bl) {
  const map = new Map();
  for (const c of bl.containers || []) {
    const k = groupKey(c.size, c.containerType);
    const g = map.get(k) || { size: c.size || '', containerType: c.containerType || '', qty: 0 };
    g.qty += 1;
    map.set(k, g);
  }
  return [...map.values()].sort((a, b) => groupKey(a.size, a.containerType).localeCompare(groupKey(b.size, b.containerType)));
}

const joinAddress = (p) =>
  [p.address, p.address1, p.address2, p.poBox ? `P.O. BOX ${p.poBox}` : '', [p.city, p.pincode].filter(Boolean).join(' - '), p.state, p.emirate].map((s) => String(s || '').trim()).filter(Boolean).join(', ');

/** The vessel and voyage of a BL: the booking line of its first container. */
async function blVoyage(bl, booking) {
  const first = bl.containers?.[0]?.container;
  const c = first ? await Container.findById(first).select('bookingLine').lean() : null;
  const line = booking.lines.find((l) => c && String(l._id) === String(c.bookingLine)) || booking.lines[0];
  return line || null;
}

/** Everything an invoice copies from its BL, DO and client. */
async function blContext(blId) {
  const bl = await BillOfLading.findById(blId);
  if (!bl) throw new AppError('BL not found', 404);
  const booking = await Booking.findById(bl.booking).populate(BOOKING_POPULATE);
  if (!booking) throw new AppError(`The DO of BL ${bl.blNo} was not found`, 404);
  const line = await blVoyage(bl, booking);
  const party = booking.bookingParty || {};
  const stateCode = String(party.stateCode || '').trim() || String(party.gstNo || '').slice(0, 2);
  const polCode = booking.portOfLoading?.place?.code || '';
  const voyageLines = booking.lines.filter((l) => line && String(l.vessel?._id || l.vessel) === String(line.vessel?._id || line.vessel) && l.voyage === line.voyage);

  return {
    bl,
    booking,
    groups: blGroups(bl),
    invPrefix: polPart(polCode),
    // Freight per container from the DO, for each size/type on this voyage (Prepaid only).
    freightFor: (size, type) => {
      if (booking.paymode !== 'Prepaid') return null;
      const l = voyageLines.find((x) => x.size === size && x.containerType === type) || null;
      return l && l.freightPerCont > 0 ? { rate: l.freightPerCont, currency: l.currency === 'C' ? 'C' : '$' } : null;
    },
    snapshot: {
      bl: bl._id,
      booking: booking._id,
      blNo: bl.blNo,
      blAct: blActOf(bl.blNo),
      bookingNo: booking.bookingNo,
      doNo: booking.doNo || '',
      issueDate: bl.dateOfIssue || bl.blDate || null,
      branch: booking.portOfLoading?.agent?.agentCode || polPart(polCode),
      party: party._id || null,
      partyCode: party.partyCode || '',
      partyName: party.partyName || '',
      partyAddress: joinAddress(party),
      partyGstin: (isVat() ? party.trn : party.gstNo) || '',
      partyState: (isVat() ? party.emirate : party.state) || '',
      partyStateCode: isVat() ? '' : stateCode,
      shipper: bl.shipper || '',
      shipperAddress: bl.shipperAddress || '',
      vessel: line?.vessel?._id || line?.vessel || null,
      vesselName: line?.vessel?.vesselName || '',
      voyage: line?.voyage || '',
      terminal: line?.gateOfPort || '',
      pol: polCode,
      pod: booking.portOfDestination?.place?.code || '',
      polName: bl.portOfLoading || booking.portOfLoading?.place?.name || '',
      podName: bl.placeOfDischarge || booking.portOfDestination?.place?.name || '',
      fpodName: bl.portOfDelivery || booking.portOfDestination?.place?.name || '',
      cargo: voyageLines.some((l) => l.commodity === 'Hazardous') ? 'HAZ' : 'NON HAZ',
      packages: bl.packages || '',
      grossWeight: bl.grossWeight || '',
      measurement: bl.measurement || '',
      containers: (bl.containers || []).map((c) => ({ containerNo: c.containerNo, size: c.size, containerType: c.containerType })),
      gstType: isVat() ? 'VAT' : stateCode && stateCode !== COMPANY_STATE_CODE ? 'IGST' : stateCode ? 'CGST+SGST' : 'IGST',
    },
  };
}

/** Recomputes every line (dropping hand-typed GST if `clearManual`) and the totals. */
function recalc(inv, { clearManual = false } = {}) {
  inv.lines = inv.lines.map((l) => {
    const plain = typeof l.toObject === 'function' ? l.toObject() : l;
    return calcLine(clearManual ? { ...plain, gstManual: false } : plain, inv.gstType);
  });
  // Only payments Accounts has checked and approved count.
  const ok = (inv.payments || []).filter((p) => p.status === 'APPROVED');
  const paid = round2(ok.reduce((s, p) => s + p.amount, 0));
  const tds = round2(ok.reduce((s, p) => s + p.tds, 0));
  Object.assign(inv, calcTotals(inv.lines, paid, tds, { roundToWhole: inv.gstType !== 'VAT' }));
}

/** Charges cannot change once money has been received against them. */
const checkNoPayments = (inv) => {
  if (inv.payments?.length) {
    throw new AppError(`Invoice ${inv.invAct} has payments, so its charges cannot change. Ask Admin to delete the payments first.`, 409);
  }
};

const unapprove = (inv) => {
  inv.checked = false;
  inv.checkedBy = null;
  inv.checkedAt = null;
};

/** The invoice with what the page needs: the charges to list, the BL's current groups, warnings. */
async function invoiceView(inv) {
  const doc = await ExportInvoice.findById(inv._id).populate(WHO).lean();
  // Invoices made before payments existed have no payments list saved.
  doc.payments = doc.payments || [];
  const used = doc.lines.map((l) => l.charge);
  const [charges, bl] = await Promise.all([
    IncomeCharge.find({ $or: [{ isActive: true }, { _id: { $in: used } }] })
      .sort({ code: 1 })
      .collation({ locale: 'en', numericOrdering: true })
      .lean(),
    BillOfLading.findById(doc.bl).select('blNo containers.containerNo containers.size containers.containerType').lean(),
  ]);
  const now = (bl?.containers || []).map((c) => `${c.containerNo}|${c.size}|${c.containerType}`).sort().join(',');
  const then = doc.containers.map((c) => `${c.containerNo}|${c.size}|${c.containerType}`).sort().join(',');
  const warnings = [];
  if (!bl) warnings.push('The BL of this invoice no longer exists.');
  else if (now !== then) warnings.push('The containers on the BL have changed since this invoice was made. Press "Update from BL".');
  if (doc.gstType !== 'VAT' && !doc.partyStateCode) warnings.push('The client has no State Code or GST No in Client Master, so IGST is used.');
  return { invoice: doc, charges, groups: bl ? blGroups(bl) : [], warnings };
}

async function findOr404(id) {
  if (!isId(id)) throw new AppError('Invoice not found', 404);
  const inv = await ExportInvoice.findById(id);
  if (!inv) throw new AppError('Invoice not found', 404);
  return inv;
}

/* ---------- voyages and the BL list ---------- */

/** GET /voyages: every vessel and voyage of a DO that has a BL. */
export const invoiceVoyages = asyncHandler(async (_req, res) => {
  const bookingIds = await BillOfLading.distinct('booking');
  const bookings = await Booking.find({ _id: { $in: bookingIds } }).select('lines.vessel lines.voyage').lean();
  const pairs = new Map();
  for (const b of bookings) for (const l of b.lines) if (l.vessel && l.voyage) pairs.set(`${l.vessel}|${l.voyage}`, { vessel: String(l.vessel), voyage: l.voyage });
  const vessels = await Vessel.find({ _id: { $in: [...new Set([...pairs.values()].map((p) => p.vessel))] } }).select('vesselName').lean();
  const nameOf = new Map(vessels.map((v) => [String(v._id), v.vesselName]));
  const data = [...pairs.values()]
    .filter((p) => nameOf.has(p.vessel))
    .map((p) => ({ ...p, vesselName: nameOf.get(p.vessel) }))
    .sort((a, b) => a.vesselName.localeCompare(b.vesselName) || a.voyage.localeCompare(b.voyage));
  res.json({ data });
});

/** GET /?vessel=&voyage=: the BLs of that voyage, each with its invoice (or none yet). */
export const voyageInvoices = asyncHandler(async (req, res) => {
  if (!isId(req.query.vessel)) throw new AppError('Choose a vessel');
  const vessel = new mongoose.Types.ObjectId(String(req.query.vessel));
  const voyage = String(req.query.voyage || '').trim();
  if (!voyage) throw new AppError('Choose a voyage');

  const bookings = await Booking.find({ lines: { $elemMatch: { vessel, voyage } } }).select('lines._id lines.vessel lines.voyage').lean();
  const lineIds = bookings.flatMap((b) => b.lines.filter((l) => String(l.vessel) === String(vessel) && l.voyage === voyage).map((l) => l._id));
  const containers = await Container.find({ bookingLine: { $in: lineIds } }).select('_id sailDate').lean();
  const bls = await BillOfLading.find({ 'containers.container': { $in: containers.map((c) => c._id) } })
    .select('blNo blType blDate dateOfIssue booking containers.size containers.containerType')
    .populate({
      path: 'booking',
      select: 'bookingNo doNo bookingParty portOfLoading portOfDestination',
      populate: [
        { path: 'bookingParty', select: 'partyCode partyName' },
        { path: 'portOfLoading.place', select: 'code' },
        { path: 'portOfLoading.agent', select: 'agentCode' },
        { path: 'portOfDestination.place', select: 'code' },
      ],
    })
    .sort({ blNo: 1 })
    .collation({ locale: 'en', numericOrdering: true })
    .lean();
  const invoices = await ExportInvoice.find({ bl: { $in: bls.map((b) => b._id) } })
    .select('-lines -payments -partyAddress -shipperAddress')
    .populate('checkedBy', 'name')
    .sort({ createdAt: 1 })
    .lean();

  const sailed = containers.map((c) => c.sailDate).filter(Boolean).sort((a, b) => a - b);
  const sob = bls.filter((b) => b.blType === 'SOB' && b.blDate).map((b) => b.blDate).sort((a, b) => a - b);
  const today = todayLocal();
  const rate = await rateOn(today);

  res.json({
    vessel: (await Vessel.findById(vessel).select('vesselName').lean())?.vesselName || '',
    voyage,
    billDate: today,
    sailDate: sailed[0] || sob[0] || null,
    sailDateFrom: sailed.length ? 'Vessel Sailing' : sob.length ? 'BL shipped on board date' : '',
    rate: rate ? { usdInr: rate.usdInr, date: rate.date, isToday: rate.date.getTime() === today.getTime() } : null,
    rows: bls.map((b) => ({
      bl: { _id: b._id, blNo: b.blNo, blAct: blActOf(b.blNo), blType: b.blType, issueDate: b.dateOfIssue || b.blDate || null, containers: b.containers.length },
      bookingNo: b.booking?.bookingNo || '',
      partyCode: b.booking?.bookingParty?.partyCode || '',
      partyName: b.booking?.bookingParty?.partyName || '',
      pol: b.booking?.portOfLoading?.place?.code || '',
      pod: b.booking?.portOfDestination?.place?.code || '',
      branch: b.booking?.portOfLoading?.agent?.agentCode || polPart(b.booking?.portOfLoading?.place?.code),
      invoices: invoices.filter((i) => String(i.bl) === String(b._id)),
    })),
  });
});

/* ---------- making invoices ---------- */

async function makeInvoice(blId, user, today, rate, freightCharge) {
  const ctx = await blContext(blId);
  if (!ctx.groups.length) throw new AppError(`BL ${ctx.bl.blNo} has no containers`);
  if (await ExportInvoice.exists({ bl: ctx.bl._id, kind: 'MAIN' })) throw new AppError(`BL ${ctx.bl.blNo} already has an invoice`, 409);

  const fy = financialYear(today, br().yearStartMonth);
  const { seq } = await Counter.findOneAndUpdate({ _id: `exportInvoice:${fy}` }, { $inc: { seq: 1 } }, { new: true, upsert: true });
  const inv = new ExportInvoice({
    ...ctx.snapshot,
    invoiceNo: seq,
    financialYear: fy,
    invAct: `${ctx.invPrefix}${yymm(today)}${String(seq).padStart(3, '0')}`,
    invoiceDate: today,
    exRate: rate.usdInr,
    createdBy: user._id,
    updatedBy: user._id,
  });
  // Ocean Freight from the DO when the Paymode is Prepaid.
  if (freightCharge) {
    for (const g of ctx.groups) {
      const f = ctx.freightFor(g.size, g.containerType);
      if (!f) continue;
      inv.lines.push({
        charge: freightCharge._id,
        code: freightCharge.code,
        description: freightCharge.description,
        unit: 'CONT',
        sacCode: isVat() ? '' : freightCharge.sacCode,
        currency: f.currency,
        exRate: rate.usdInr,
        size: g.size,
        containerType: g.containerType,
        qty: g.qty,
        rate: f.rate,
        gstPercent: freightCharge.gstPercent,
      });
    }
  }
  recalc(inv);
  await inv.save();
  return inv;
}

/** POST / { blIds }: makes an invoice for each BL that has none. Invoice date = today. */
export const createInvoices = asyncHandler(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.blIds) ? req.body.blIds : []).map(String))];
  if (!ids.length || ids.some((id) => !isId(id))) throw new AppError('Choose the BLs to invoice');
  if (ids.length > 200) throw new AppError('Make at most 200 invoices at a time');
  const today = todayLocal();
  const rate = await rateOn(today);
  if (!rate) throw new AppError(`There is no USD → ${br().currency} rate yet. Accounts must enter it in Masters → Exchange Rate first.`);
  const freightCharge = await IncomeCharge.findOne({ isOceanFreight: true, isActive: true }).lean();

  const made = [];
  const skipped = [];
  for (const id of ids) {
    try {
      const inv = await makeInvoice(id, req.user, today, rate, freightCharge);
      made.push({ _id: inv._id, invAct: inv.invAct, blNo: inv.blNo });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      skipped.push(err.message);
    }
  }
  if (!made.length) throw new AppError(skipped.join(' ') || 'No invoice was made', 409);
  const note = skipped.length ? ` Not made: ${skipped.join(' ')}` : '';
  res.status(201).json({ message: `${made.length} invoice(s) made: ${made.map((m) => m.invAct).join(', ')}.${note}`, made, skipped });
});

/* ---------- one invoice ---------- */

export const getInvoice = asyncHandler(async (req, res) => {
  res.json(await invoiceView(await findOr404(req.params.id)));
});

const num = (v, label, { min = 0, max = 1e10, dp = 4 } = {}) => {
  if (blank(v)) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new AppError(`${label} must be a number`);
  if (n < min) throw new AppError(`${label} cannot be below ${min}`);
  if (n > max) throw new AppError(`${label} is too large`);
  if (Math.abs(Math.round(n * 10 ** dp) - n * 10 ** dp) > 1e-6) throw new AppError(`${label} can have at most ${dp} decimals`);
  return n;
};

/**
 * PUT /:id/lines: saves one charge line (the Edit window). Rate or Qty 0 removes the line.
 * Body: { charge, size, containerType, currency, exRate, qty, rate, gstPercent, gstAmount? }
 * Any change puts Checker back to N.
 */
export const saveLine = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  const b = req.body || {};
  if (!isId(b.charge)) throw new AppError('Choose the charge');
  const charge = await IncomeCharge.findById(b.charge).lean();
  if (!charge) throw new AppError('Charge not found in the Income Master', 404);
  checkNoPayments(inv);
  const size = charge.unit === 'DOCS' ? '' : String(b.size || '');
  const containerType = charge.unit === 'DOCS' ? '' : String(b.containerType || '');
  const currency = b.currency === '$' ? '$' : b.currency === 'C' ? 'C' : null;
  if (!currency) throw new AppError('ct must be C or $');
  const qty = num(b.qty, 'Qty', { max: 9999, dp: 2 });
  const rate = num(b.rate, 'Rate', { max: 1e9, dp: 2 });
  const gstPercent = num(b.gstPercent, `${taxWord()} %`, { max: 40, dp: 2 });
  const exRate = currency === '$' ? num(b.exRate, 'Currency rate/$', { max: 1000, dp: 4 }) : 1;
  if (currency === '$' && rate > 0 && !exRate) throw new AppError('Enter the Currency rate/$ for a $ line');
  const manual = !blank(b.gstAmount);
  const gstAmount = manual ? num(b.gstAmount, `${taxWord()} Amount`, { max: 1e10, dp: 2 }) : 0;

  const idx = inv.lines.findIndex((l) => String(l.charge) === String(charge._id) && l.size === size && l.containerType === containerType);
  if (!rate || !qty) {
    if (idx >= 0) inv.lines.splice(idx, 1);
  } else {
    const line = {
      charge: charge._id,
      code: charge.code,
      description: charge.description,
      unit: charge.unit,
      sacCode: isVat() ? '' : charge.sacCode,
      currency,
      exRate,
      size,
      containerType,
      qty,
      rate,
      gstPercent,
      gstAmount,
      gstManual: manual,
    };
    const done = calcLine(line, inv.gstType);
    if (manual && gstAmount > done.amount) throw new AppError(`${taxWord()} Amount cannot be more than the Amount`);
    if (idx >= 0) inv.lines.splice(idx, 1, done);
    else inv.lines.push(done);
  }
  recalc(inv);
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json(await invoiceView(inv));
});

/** PUT /:id { remarks }: notes only; does not change the Checker. */
export const updateInvoice = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  if (req.body?.remarks !== undefined) inv.remarks = String(req.body.remarks).slice(0, 500);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json(await invoiceView(inv));
});

/**
 * POST /:id/refresh ("Update from BL"): copies the party, route and containers again. CONT lines take the
 * new container counts (rates kept); lines for a size/type no longer on the BL are dropped. Checker → N.
 */
export const refreshInvoice = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  checkNoPayments(inv);
  const ctx = await blContext(inv.bl);
  if (!ctx.groups.length) throw new AppError(`BL ${ctx.bl.blNo} has no containers`);
  const { bl: _bl, booking: _booking, ...snap } = ctx.snapshot;
  inv.set(snap);
  const countOf = new Map(ctx.groups.map((g) => [groupKey(g.size, g.containerType), g.qty]));
  inv.lines = inv.lines
    .map((l) => (typeof l.toObject === 'function' ? l.toObject() : l))
    .filter((l) => l.unit === 'DOCS' || countOf.has(groupKey(l.size, l.containerType)))
    .map((l) => (l.unit === 'DOCS' ? l : { ...l, qty: countOf.get(groupKey(l.size, l.containerType)) }));
  recalc(inv, { clearManual: true });
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Invoice ${inv.invAct} updated from BL ${inv.blNo}`, ...(await invoiceView(inv)) });
});

/** POST /:id/approve: Accounts or Admin sets Checker to Y. */
export const approveInvoice = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  if (inv.checked) throw new AppError(`Invoice ${inv.invAct} is already approved`, 409);
  if (!inv.lines.length) throw new AppError('Add at least one charge before approving');
  inv.checked = true;
  inv.checkedBy = req.user._id;
  inv.checkedAt = new Date();
  await inv.save();
  res.json({ message: `Invoice ${inv.invAct} approved`, ...(await invoiceView(inv)) });
});

/** GET /:id/print: the invoice for the PDF, only once the Checker is Y. */
export const printInvoice = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  if (!inv.checked) throw new AppError(`Invoice ${inv.invAct} is not approved yet (Checker N). Accounts must approve it before it can be printed.`, 403);
  const doc = await ExportInvoice.findById(inv._id).populate(WHO).lean();
  res.json({ invoice: { ...doc, payments: doc.payments || [] } });
});

/** DELETE /:id (Admin). The invoice number is not reused. */
export const deleteInvoice = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  checkNoPayments(inv);
  await inv.deleteOne();
  res.json({ message: `Invoice ${inv.invAct} (BL ${inv.blNo}) deleted. Its number is not used again.` });
});


/* ---------- credit (Accounts or Admin) and payments (anyone enters, Accounts or Admin approve) ---------- */

const needApproved = (inv) => {
  if (!inv.checked) throw new AppError(`Invoice ${inv.invAct} is not approved yet (Checker N). Approve it first.`, 409);
};

/** PUT /:id/credit { credit: 'NO CREDIT' | 'CREDIT', creditDate } — CREDIT needs the date payment is due. */
export const setCredit = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  needApproved(inv);
  const credit = req.body?.credit;
  if (credit !== 'CREDIT' && credit !== 'NO CREDIT') throw new AppError('Credit Status must be CREDIT or NO CREDIT');
  if (credit === 'CREDIT') {
    const due = toDate(req.body?.creditDate, 'Credit Date');
    if (!due) throw new AppError('Enter the Credit Date (when payment is due)');
    if (due < inv.invoiceDate) throw new AppError('Credit Date cannot be before the Invoice Date');
    inv.credit = 'CREDIT';
    inv.creditDate = due;
  } else {
    inv.credit = 'NO CREDIT';
    inv.creditDate = null;
  }
  inv.creditBy = req.user._id;
  inv.updatedBy = req.user._id;
  await inv.save();
  const msg = credit === 'CREDIT' ? `Invoice ${inv.invAct} marked CREDIT, due ${req.body.creditDate}` : `Invoice ${inv.invAct} set to NO CREDIT`;
  res.json({ message: msg, ...(await invoiceView(inv)) });
});

const cleanText = (v, max) => String(v ?? '').trim().toUpperCase().slice(0, max);
const canCheck = (user) => user.role === 'Admin' || user.role === 'Accounts';

/** GET /payment-options: the lists in the payment window (FIVEM's bank accounts, branches). */
export const paymentOptions = asyncHandler(async (_req, res) => {
  const agents = await Agent.find().select('agentCode agentName').sort({ agentCode: 1 }).lean();
  res.json({
    banks: br().banks,
    branches: agents.map((a) => ({ code: a.agentCode, name: a.agentName })),
    currencies: br().payCurrencies,
    tds: !isVat(), // TDS is Indian; Dubai payments have none
    payTypes: PAY_TYPES,
  });
});

/**
 * POST /:id/payments — anyone enters a payment; it waits for Accounts / Admin to approve it.
 * Body: { payDate, payType, currency, fxRate, amount, tds, chequeNo, chequeDate, bankName, accountNo,
 *         bankBranch, bankInfo, otherBranch, remarks }. amount / tds are in the chosen currency.
 * Approved + waiting payments cannot add up to more than the invoice.
 */
export const addPayment = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  needApproved(inv);
  const b = req.body || {};
  const payDate = toDate(b.payDate, 'Payment Date') || todayLocal();
  if (payDate > todayLocal()) throw new AppError('Payment Date cannot be in the future');
  if (!PAY_TYPES.includes(b.payType)) throw new AppError(`Payment Type must be ${PAY_TYPES.join(', ')}`);
  if (isVat() && b.payType === 'UPI') throw new AppError('UPI is not used in Dubai. Choose Cash, Cheque or Bank transfer.');
  const currency = b.currency || br().currency;
  if (!br().payCurrencies.includes(currency)) throw new AppError(`Currency must be ${br().payCurrencies.join(' or ')}`);
  const fxRate = currency === 'USD' ? num(b.fxRate, 'EX.Rate', { max: 1000, dp: 4 }) : 1;
  if (!fxRate) throw new AppError('Enter the EX.Rate for a USD payment');
  const amountFc = num(b.amount, 'Payment Amount', { dp: 2 });
  const tdsFc = num(b.tds, 'TDS Amount', { dp: 2 });
  if (isVat() && tdsFc) throw new AppError('There is no TDS in Dubai. Leave the TDS Amount empty.');
  if (amountFc + tdsFc <= 0) throw new AppError('Enter the Payment Amount or the TDS Amount');
  const amount = round2(amountFc * fxRate);
  const tds = round2(tdsFc * fxRate);

  const entered = round2(inv.payments.reduce((s, p) => s + p.amount + p.tds, 0));
  const room = round2(inv.actualTotal - entered);
  if (round2(amount + tds) > room) {
    const waiting = inv.payments.some((p) => p.status === 'PENDING') ? ' (counting payments waiting for check)' : '';
    throw new AppError(`Payment + TDS (${cash(round2(amount + tds))}) is more than what is left to pay: ${cash(room)}${waiting}`);
  }

  const bankInfo = cleanText(b.bankInfo, 40);
  if (bankInfo && !br().banks.some((x) => x.code === bankInfo)) throw new AppError('Choose a Bank Info from the list');
  const otherBranch = cleanText(b.otherBranch, 12);
  if (otherBranch && !(await Agent.exists({ agentCode: otherBranch }))) throw new AppError('Choose an Other Branch from the list');

  const p = {
    payDate,
    payType: b.payType,
    currency,
    fxRate,
    amountFc,
    tdsFc,
    amount,
    tds,
    chequeNo: cleanText(b.chequeNo, 40),
    bankName: cleanText(b.bankName, 80),
    accountNo: cleanText(b.accountNo, 30),
    bankBranch: cleanText(b.bankBranch, 80),
    bankInfo,
    otherBranch,
    remarks: String(b.remarks ?? '').trim().slice(0, 200),
    status: 'PENDING',
    createdBy: req.user._id,
  };
  // A TDS-only entry moves no money, so it needs no cheque or reference.
  if (amountFc > 0) {
    if (b.payType === 'CHEQUE') {
      p.chequeDate = toDate(b.chequeDate, 'Cheque Date');
      if (!/^\d{6}$/.test(p.chequeNo)) throw new AppError('Cheque No must be 6 digits');
      if (!p.bankName) throw new AppError("Enter the client's Bank Name");
    } else if (b.payType !== 'CASH') {
      if (!/^[A-Z0-9/-]{4,40}$/.test(p.chequeNo)) {
        throw new AppError(`Enter the ${b.payType === 'UPI' ? 'UPI reference' : 'UTR / reference'} no in the Cheque No box (letters and digits)`);
      }
    }
  }
  if (p.accountNo && !/^[A-Z0-9-]{4,30}$/.test(p.accountNo)) throw new AppError('A/c No may only use letters and digits');

  const fy = financialYear(payDate, br().yearStartMonth);
  const { seq } = await Counter.findOneAndUpdate({ _id: `invoicePayment:${fy}` }, { $inc: { seq: 1 } }, { new: true, upsert: true });
  p.vocNo = `RCP/${fy}/${String(seq).padStart(4, '0')}`;
  inv.payments.push(p);
  recalc(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.status(201).json({ message: `Payment ${p.vocNo} saved. It waits for Accounts to check and approve it.`, ...(await invoiceView(inv)) });
});

const pickPayments = (inv, ids) => {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
  if (!list.length) throw new AppError('Tick the payments first');
  return list.map((id) => {
    const p = isId(id) && inv.payments.id(id);
    if (!p) throw new AppError('A ticked payment was not found. Close the window and open it again.', 404);
    return p;
  });
};

/** POST /:id/payments/approve { ids } (Accounts or Admin): the payments were checked; now they count. */
export const approvePayments = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  const chosen = pickPayments(inv, req.body?.ids);
  const done = chosen.filter((p) => p.status === 'APPROVED');
  if (done.length) throw new AppError(`${done.map((p) => p.vocNo).join(', ')} is already approved`, 409);
  for (const p of chosen) {
    p.status = 'APPROVED';
    p.approvedBy = req.user._id;
    p.approvedAt = new Date();
  }
  recalc(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  const left = inv.balanceAmount > 0 ? ` Balance ${cash(inv.balanceAmount.toFixed(2))}.` : ' The invoice is fully paid.';
  res.json({ message: `Approved ${chosen.map((p) => p.vocNo).join(', ')}.${left}`, ...(await invoiceView(inv)) });
});

/**
 * POST /:id/payments/delete { ids }. A payment waiting for check may be deleted by whoever entered it or by
 * Accounts / Admin; an approved one only by Admin. Voc Nos are not used again.
 */
export const deletePayments = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  const chosen = pickPayments(inv, req.body?.ids);
  for (const p of chosen) {
    if (p.status === 'APPROVED' && req.user.role !== 'Admin') {
      throw new AppError(`${p.vocNo} is approved. Only Admin can delete an approved payment.`, 403);
    }
    if (p.status === 'PENDING' && !canCheck(req.user) && String(p.createdBy) !== String(req.user._id)) {
      throw new AppError(`${p.vocNo} was entered by someone else. Ask Accounts to delete it.`, 403);
    }
  }
  const nos = chosen.map((p) => p.vocNo);
  for (const p of chosen) p.deleteOne();
  recalc(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Deleted ${nos.join(', ')}`, ...(await invoiceView(inv)) });
});
