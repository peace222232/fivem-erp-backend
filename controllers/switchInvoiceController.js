import mongoose from 'mongoose';
import SwitchInvoice from '../models/SwitchInvoice.js';
import SwitchBl from '../models/SwitchBl.js';
import Booking from '../models/Booking.js';
import Client from '../models/Client.js';
import Counter from '../models/Counter.js';
import { BRANCHES } from '../utils/branches.js';
import { runInBranch } from '../utils/branchModel.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { todayLocal } from '../utils/dates.js';
import { financialYear, yymm, blActOf } from '../utils/invoiceMath.js';
import { rateOn } from './exchangeRateController.js';
import { polPart } from './blController.js';
import {
  isId, br, blGroups, joinAddress, partyTax, recalc, checkNoPayments, unapprove, linesForGroups, chargesFor,
  containersChanged, invoiceHandlers,
} from './invoiceShared.js';

/*
 * Bill Process → Switch Invoice. One invoice per switch BL made in this branch (the transhipment port). Details are
 * copied from the switch BL; the party is chosen from this branch's Client Master (the client whose name is the
 * switch BL's shipper is suggested). No Ocean Freight is added: the booking is in the other branch.
 * Charges, Checker, print, credit and payments work as on the export invoice (invoiceShared.js).
 */

const WHO = [
  { path: 'checkedBy', select: 'name' },
  { path: 'createdBy', select: 'name' },
  { path: 'updatedBy', select: 'name' },
  { path: 'creditBy', select: 'name' },
  { path: 'payments.createdBy', select: 'name' },
  { path: 'payments.approvedBy', select: 'name' },
];
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const firstLine = (text) => String(text || '').split('\n')[0].replace(/\s+/g, ' ').trim();
const fromName = (code) => BRANCHES[code]?.name || code;
const vesselVoyage = (sw) => [sw.vesselName, sw.voyage].filter(Boolean).join(' / ');

/** What the invoice copies from a client of this branch's Client Master. */
const partySnapshot = (c) => ({
  party: c?._id || null,
  partyCode: c?.partyCode || '',
  partyName: c?.partyName || '',
  partyAddress: c ? joinAddress(c) : '',
  ...partyTax(c),
});

/** The client whose name is the first line of the switch BL's shipper, or null. */
async function suggestClient(shipper) {
  const name = firstLine(shipper);
  if (!name) return null;
  const rx = new RegExp(`^\\s*${escapeRegex(name).replace(/ /g, '\\s+')}\\s*$`, 'i');
  return Client.findOne({ partyName: rx }).lean();
}

/** HAZ when any line of the 1st BL's booking (in its own branch) is Hazardous. */
async function cargoOf(sw) {
  try {
    const b = await runInBranch(sw.fromBranch, () => Booking.findById(sw.booking).select('lines.commodity').lean());
    return (b?.lines || []).some((l) => l.commodity === 'Hazardous') ? 'HAZ' : 'NON HAZ';
  } catch {
    return '';
  }
}

async function switchBlOr404(id) {
  const sw = isId(id) && (await SwitchBl.findById(id).populate('tsPort', 'code name').lean());
  if (!sw) throw new AppError('Switch BL not found', 404);
  return sw;
}

/** Everything the invoice copies from the switch BL (not the party). */
async function swSnapshot(sw) {
  const port = sw.tsPort || {};
  return {
    bl: sw._id,
    booking: sw.booking || null,
    fromBranch: sw.fromBranch,
    firstBlNo: sw.firstBlNo || '',
    blNo: sw.switchBlNo,
    blAct: sw.actBlNo || blActOf(sw.switchBlNo),
    bookingNo: sw.bookingNo || '',
    doNo: '',
    issueDate: sw.dateOfIssue || sw.blDate || null,
    branch: polPart(port.code || ''),
    shipper: sw.shipper || '',
    shipperAddress: sw.shipperAddress || '',
    vessel: null,
    vesselName: sw.vesselName || '',
    voyage: sw.voyage || '',
    terminal: '',
    pol: port.code || '',
    pod: '',
    polName: sw.portOfLoading || port.name || '',
    podName: sw.placeOfDischarge || '',
    fpodName: sw.portOfDelivery || sw.placeOfDischarge || '',
    cargo: await cargoOf(sw),
    packages: sw.packages || '',
    grossWeight: sw.grossWeight || '',
    measurement: sw.measurement || '',
    containers: (sw.containers || []).map((c) => ({ containerNo: c.containerNo, size: c.size, containerType: c.containerType })),
  };
}

/** The invoice with what the page needs: the charges, the switch BL's container groups, warnings. */
async function invoiceView(inv) {
  const doc = await SwitchInvoice.findById(inv._id).populate(WHO).lean();
  doc.payments = doc.payments || [];
  const [charges, sw] = await Promise.all([
    chargesFor(doc),
    SwitchBl.findById(doc.bl).select('switchBlNo containers.containerNo containers.size containers.containerType').lean(),
  ]);
  const warnings = [];
  if (!sw) warnings.push('The switch BL of this invoice no longer exists.');
  else if (containersChanged(sw, doc)) warnings.push('The containers on the switch BL have changed since this invoice was made. Press "Update from BL".');
  if (!doc.party) warnings.push('Choose the party (Client Master) before the invoice can be approved.');
  else if (doc.gstType !== 'VAT' && !doc.partyStateCode) warnings.push('The client has no State Code or GST No in Client Master, so IGST is used.');
  return { invoice: doc, charges, groups: sw ? blGroups(sw) : [], warnings };
}

const shared = invoiceHandlers({
  Model: SwitchInvoice,
  view: invoiceView,
  populate: WHO,
  beforeApprove: (inv) => {
    if (!inv.party) throw new AppError('Choose the party (Client Master) before approving');
  },
  printExtra: { docTitle: 'Switch BL Invoice' },
});
const { findOr404 } = shared;
export const {
  getInvoice, saveLine, updateInvoice, approveInvoice, printInvoice, setCredit, paymentOptions,
  addPayment, approvePayments, deletePayments,
} = shared;

/** DELETE /:id (Admin). Not while its switch BL is on HOLD: HOLD needs a switch invoice. */
export const deleteInvoice = asyncHandler(async (req, res, next) => {
  const inv = await findOr404(req.params.id);
  const sw = await SwitchBl.findById(inv.bl).select('switchBlNo holdStatus').lean();
  if (sw?.holdStatus === 'HOLD') {
    throw new AppError(`Switch BL ${sw.switchBlNo} is on HOLD, and HOLD needs a switch invoice. Set the switch BL to RELEASE first, then delete the invoice.`, 409);
  }
  return shared.deleteInvoice(req, res, next);
});

/* ---------- the list ---------- */

/** GET /?search=&page=&limit=: this branch's switch BLs, newest first, each with its invoice (or none yet). */
export const listSwitchInvoices = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const search = String(req.query.search || '').trim();
  const filter = {};
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    const invBls = await SwitchInvoice.find({ $or: [{ invAct: rx }, { partyName: rx }] }).distinct('bl');
    filter.$or = [...['switchBlNo', 'firstBlNo', 'bookingNo', 'shipper'].map((k) => ({ [k]: rx })), { _id: { $in: invBls } }];
  }
  if (req.query.invoiced === 'yes' || req.query.invoiced === 'no') {
    const ids = await SwitchInvoice.distinct('bl');
    filter._id = req.query.invoiced === 'yes' ? { $in: ids } : { $nin: ids };
  }
  const [rows, total] = await Promise.all([
    SwitchBl.find(filter)
      .select('switchBlNo firstBlNo fromBranch bookingNo shipper blType holdStatus vesselName voyage portOfLoading placeOfDischarge containers.size dateOfIssue blDate tsPort createdAt')
      .populate('tsPort', 'code')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    SwitchBl.countDocuments(filter),
  ]);
  const invoices = rows.length
    ? await SwitchInvoice.find({ bl: { $in: rows.map((r) => r._id) } })
        .select('-lines -payments -partyAddress -shipperAddress')
        .populate('checkedBy', 'name')
        .lean()
    : [];
  const today = todayLocal();
  const rate = await rateOn(today);
  res.json({
    billDate: today,
    rate: rate ? { usdInr: rate.usdInr, date: rate.date, isToday: rate.date.getTime() === today.getTime() } : null,
    total,
    page,
    limit,
    pages: Math.max(Math.ceil(total / limit), 1),
    rows: rows.map((r) => ({
      bl: {
        _id: r._id, switchBlNo: r.switchBlNo, blType: r.blType, holdStatus: r.holdStatus, containers: r.containers.length,
        issueDate: r.dateOfIssue || r.blDate || null,
      },
      firstBlNo: r.firstBlNo,
      fromName: fromName(r.fromBranch),
      bookingNo: r.bookingNo,
      shipper: firstLine(r.shipper),
      pol: r.tsPort?.code || '',
      pod: r.placeOfDischarge || '',
      vesselVoyage: vesselVoyage(r),
      invoices: invoices.filter((i) => String(i.bl) === String(r._id)),
    })),
  });
});

/** GET /clients: this branch's Client Master, for choosing the party. */
export const clientOptions = asyncHandler(async (_req, res) => {
  const list = await Client.find().select('partyCode partyName city emirate state').sort({ partyName: 1 }).limit(5000).lean();
  res.json({ data: list.map((c) => ({ value: String(c._id), label: c.partyName, hint: [c.partyCode, c.city || c.emirate || c.state].filter(Boolean).join(' · ') })) });
});

/* ---------- making invoices ---------- */

async function makeInvoice(id, user, today, rate) {
  const sw = await switchBlOr404(id);
  if (!sw.containers?.length) throw new AppError(`Switch BL ${sw.switchBlNo} has no containers`);
  if (await SwitchInvoice.exists({ bl: sw._id, kind: 'MAIN' })) throw new AppError(`Switch BL ${sw.switchBlNo} already has an invoice`, 409);
  const snap = await swSnapshot(sw);
  const client = await suggestClient(sw.shipper);
  const fy = financialYear(today, br().yearStartMonth);
  const { seq } = await Counter.findOneAndUpdate({ _id: `switchInvoice:${fy}` }, { $inc: { seq: 1 } }, { new: true, upsert: true });
  const inv = new SwitchInvoice({
    ...snap,
    ...partySnapshot(client),
    invoiceNo: seq,
    financialYear: fy,
    invAct: `SW${polPart(snap.pol)}${yymm(today)}${String(seq).padStart(3, '0')}`,
    invoiceDate: today,
    exRate: rate.usdInr,
    createdBy: user._id,
    updatedBy: user._id,
  });
  recalc(inv);
  await inv.save();
  return { inv, suggested: Boolean(client) };
}

/** POST / { ids: [switchBlId, …] }: makes an invoice for each switch BL that has none. Invoice date = today. */
export const createInvoices = asyncHandler(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String))];
  if (!ids.length || ids.some((id) => !mongoose.isValidObjectId(id))) throw new AppError('Choose the switch BLs to invoice');
  if (ids.length > 200) throw new AppError('Make at most 200 invoices at a time');
  const today = todayLocal();
  const rate = await rateOn(today);
  if (!rate) throw new AppError(`There is no USD → ${br().currency} rate yet. Accounts must enter it in Masters → Exchange Rate first.`);

  const made = [];
  const skipped = [];
  const notes = [];
  for (const id of ids) {
    try {
      const { inv, suggested } = await makeInvoice(id, req.user, today, rate);
      made.push({ _id: inv._id, invAct: inv.invAct, blNo: inv.blNo });
      if (!suggested) notes.push(`Switch BL ${inv.blNo}: no client in Client Master has the shipper's name. Choose the party.`);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      skipped.push(err.message);
    }
  }
  if (!made.length) throw new AppError(skipped.join(' ') || 'No invoice was made', 409);
  const extra = [skipped.length ? `Not made: ${skipped.join(' ')}` : '', ...notes].filter(Boolean).join(' ');
  res.status(201).json({ message: `${made.length} invoice(s) made: ${made.map((m) => m.invAct).join(', ')}.${extra ? ` ${extra}` : ''}`, made, skipped, notes });
});

/* ---------- party and "Update from BL" ---------- */

/** PUT /:id/party { client }: the party from this branch's Client Master. Checker → N. */
export const setParty = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  checkNoPayments(inv);
  const id = req.body?.client;
  if (!isId(id)) throw new AppError('Choose the party from Client Master');
  const c = await Client.findById(id).lean();
  if (!c) throw new AppError('Client not found in Client Master', 404);
  inv.set(partySnapshot(c));
  recalc(inv, { clearManual: true }); // GST type may change (CGST+SGST ↔ IGST)
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Party set to ${c.partyName}`, ...(await invoiceView(inv)) });
});

/** POST /:id/refresh ("Update from BL"): copies the switch BL and the party's details again. Checker → N. */
export const refreshInvoice = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  checkNoPayments(inv);
  const sw = await switchBlOr404(inv.bl);
  const groups = blGroups(sw);
  if (!groups.length) throw new AppError(`Switch BL ${sw.switchBlNo} has no containers`);
  const { bl: _bl, booking: _b, fromBranch: _f, ...snap } = await swSnapshot(sw);
  inv.set(snap);
  const c = inv.party ? await Client.findById(inv.party).lean() : null;
  if (c) inv.set(partySnapshot(c));
  linesForGroups(inv, groups);
  recalc(inv, { clearManual: true });
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Invoice ${inv.invAct} updated from switch BL ${inv.blNo}`, ...(await invoiceView(inv)) });
});
