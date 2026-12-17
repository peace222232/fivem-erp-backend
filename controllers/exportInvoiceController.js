import mongoose from 'mongoose';
import ExportInvoice from '../models/ExportInvoice.js';
import BillOfLading from '../models/BillOfLading.js';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import Vessel from '../models/Vessel.js';
import IncomeCharge from '../models/IncomeCharge.js';
import Counter from '../models/Counter.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { todayLocal } from '../utils/dates.js';
import { financialYear, yymm, blActOf } from '../utils/invoiceMath.js';
import { rateOn } from './exchangeRateController.js';
import { polPart } from './blController.js';
import {
  COMPANY_STATE_CODE, isId, br, blGroups, joinAddress, partyTax, recalc, checkNoPayments, unapprove, linesForGroups,
  freightLine, chargesFor, containersChanged, invoiceHandlers,
} from './invoiceShared.js';

// Bill Process → Export Invoice. One invoice per BL, made from the BL, its DO and the Income Master.
// Charges, Checker, print, credit and payments work as in invoiceShared.js (the import invoice uses them too).

export { COMPANY_STATE_CODE };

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
      ...partyTax(party),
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
    },
  };
}

/** The invoice with what the page needs: the charges to list, the BL's current groups, warnings. */
async function invoiceView(inv) {
  const doc = await ExportInvoice.findById(inv._id).populate(WHO).lean();
  // Invoices made before payments existed have no payments list saved.
  doc.payments = doc.payments || [];
  const [charges, bl] = await Promise.all([
    chargesFor(doc),
    BillOfLading.findById(doc.bl).select('blNo containers.containerNo containers.size containers.containerType').lean(),
  ]);
  const warnings = [];
  if (!bl) warnings.push('The BL of this invoice no longer exists.');
  else if (containersChanged(bl, doc)) warnings.push('The containers on the BL have changed since this invoice was made. Press "Update from BL".');
  if (doc.gstType !== 'VAT' && !doc.partyStateCode) warnings.push('The client has no State Code or GST No in Client Master, so IGST is used.');
  return { invoice: doc, charges, groups: bl ? blGroups(bl) : [], warnings };
}

const shared = invoiceHandlers({ Model: ExportInvoice, view: invoiceView, populate: WHO });
const { findOr404 } = shared;
export const {
  getInvoice, saveLine, updateInvoice, approveInvoice, printInvoice, deleteInvoice, setCredit, paymentOptions,
  addPayment, approvePayments, deletePayments,
} = shared;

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
      inv.lines.push(freightLine(freightCharge, g, f, rate.usdInr));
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

/* ---------- update from BL ---------- */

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
  linesForGroups(inv, ctx.groups);
  recalc(inv, { clearManual: true });
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Invoice ${inv.invAct} updated from BL ${inv.blNo}`, ...(await invoiceView(inv)) });
});

