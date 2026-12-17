import crypto from 'crypto';
import ImportInvoice from '../models/ImportInvoice.js';
import BillOfLading from '../models/BillOfLading.js';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import Consignee from '../models/Consignee.js';
import IncomeCharge from '../models/IncomeCharge.js';
import Counter from '../models/Counter.js';
import { BRANCHES } from '../utils/branches.js';
import { runInBranch } from '../utils/branchModel.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { todayLocal } from '../utils/dates.js';
import { financialYear, yymm, blActOf } from '../utils/invoiceMath.js';
import { rateOn } from './exchangeRateController.js';
import { polPart } from './blController.js';
import { here, sourcesFor, importBookingIds, parseVessel, readSearch, collectImportBls } from './importBlController.js';
import {
  isId, br, blGroups, joinAddress, partyTax, recalc, checkNoPayments, unapprove, linesForGroups, freightLine, chargesFor,
  containersChanged, invoiceHandlers,
} from './invoiceShared.js';

/*
 * Bill Process → Import Invoice. One invoice per import BL, kept in the branch the cargo arrives at. The BL and its
 * booking stay in the branch that made them and are only read. The party is chosen from this branch's Consignee
 * Master (the BL's consignee is suggested when the name matches). On a Collect BL the Ocean Freight of the booking
 * is added. Charges, Checker, print, credit and payments work as on the export invoice (invoiceShared.js).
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

/** "MUM:<id>" → { from, id }, or null. */
function parseBlRef(v) {
  const m = /^([A-Z]+):([a-f\d]{24})$/i.exec(String(v || ''));
  return m && BRANCHES[m[1].toUpperCase()] ? { from: m[1].toUpperCase(), id: m[2] } : null;
}

/**
 * Inside the branch that made the BL: the BL, its booking and the voyage it sails on, if the BL is one of `me`'s
 * imports; else null.
 */
async function readSourceBl(me, from, id) {
  if (!sourcesFor(me).includes(from) || !isId(id)) return null;
  return runInBranch(from, async () => {
    const bl = await BillOfLading.findById(id).lean();
    if (!bl) return null;
    const allowed = await importBookingIds(me);
    if (!allowed.some((b) => String(b) === String(bl.booking))) return null;
    const booking = await Booking.findById(bl.booking)
      .populate([
        { path: 'portOfLoading.place', select: 'code name' },
        { path: 'portOfLoading.agent', select: 'agentCode' },
        { path: 'portOfDestination.place', select: 'code name' },
        { path: 'lines.vessel', select: 'vesselName' },
      ])
      .lean();
    if (!booking) return null;
    const first = bl.containers?.[0]?.container;
    const box = first ? await Container.findById(first).select('bookingLine').lean() : null;
    const line = booking.lines.find((l) => box && String(l._id) === String(box.bookingLine)) || booking.lines[0] || null;
    const voyageLines = line
      ? booking.lines.filter((l) => String(l.vessel?._id || l.vessel) === String(line.vessel?._id || line.vessel) && l.voyage === line.voyage)
      : [];
    return { bl, booking, line, voyageLines };
  });
}

async function sourceBlOr404(me, from, id) {
  const src = await readSourceBl(me, from, id);
  if (!src) throw new AppError('BL not found', 404);
  return src;
}

/** What the invoice copies from a consignee of this branch's Consignee Master. */
const partySnapshot = (c) => ({
  party: c?._id || null,
  partyCode: c?.consigneeCode || '',
  partyName: c?.consigneeName || '',
  partyAddress: c ? joinAddress(c) : '',
  ...partyTax(c),
});

/** The consignee whose name is the first line of the BL's consignee, or null. */
async function suggestConsignee(blConsignee) {
  const name = firstLine(blConsignee);
  if (!name) return null;
  const rx = new RegExp(`^\\s*${escapeRegex(name).replace(/ /g, '\\s+')}\\s*$`, 'i');
  return Consignee.findOne({ consigneeName: rx }).lean();
}

/** Everything the invoice copies from the BL and its booking (not the party). */
function blSnapshot(from, { bl, booking, line, voyageLines }) {
  const polCode = booking.portOfLoading?.place?.code || '';
  const podCode = booking.portOfDestination?.place?.code || '';
  return {
    fromBranch: from,
    bl: bl._id,
    booking: booking._id,
    blNo: bl.blNo,
    blAct: blActOf(bl.blNo),
    bookingNo: booking.bookingNo || '',
    doNo: booking.doNo || '',
    issueDate: bl.dateOfIssue || bl.blDate || null,
    branch: booking.portOfLoading?.agent?.agentCode || polPart(polCode),
    consignee: String(bl.consignee || '').slice(0, 600),
    paymode: booking.paymode || '',
    shipper: bl.shipper || '',
    shipperAddress: bl.shipperAddress || '',
    vessel: line?.vessel?._id || line?.vessel || null,
    vesselName: line?.vessel?.vesselName || '',
    voyage: line?.voyage || '',
    terminal: line?.gateOfPort || '',
    pol: polCode,
    pod: podCode,
    polName: bl.portOfLoading || booking.portOfLoading?.place?.name || '',
    podName: bl.placeOfDischarge || booking.portOfDestination?.place?.name || '',
    fpodName: bl.portOfDelivery || booking.portOfDestination?.place?.name || '',
    cargo: voyageLines.some((l) => l.commodity === 'Hazardous') ? 'HAZ' : 'NON HAZ',
    packages: bl.packages || '',
    grossWeight: bl.grossWeight || '',
    measurement: bl.measurement || '',
    containers: (bl.containers || []).map((c) => ({ containerNo: c.containerNo, size: c.size, containerType: c.containerType })),
  };
}

/**
 * A new invoice number: discharge port + loading port + YYMM + 3 random digits (001–999), e.g. JEANSA2612417.
 * Every number given is remembered (also when the invoice is deleted later), so none is given twice.
 */
async function newInvAct(podCode, polCode, today) {
  const prefix = `${polPart(podCode)}${polPart(polCode)}${yymm(today)}`;
  const key = `importInvoiceNo:${prefix}`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await Counter.collection.findOne({ _id: key });
    const used = new Set(doc?.used || []);
    const free = [];
    for (let n = 1; n <= 999; n += 1) if (!used.has(n)) free.push(n);
    if (!free.length) throw new AppError(`All 999 import invoice numbers for ${prefix} are used this month`, 409);
    const n = free[crypto.randomInt(free.length)];
    try {
      // Takes the number only if nobody took it in the meantime.
      const r = await Counter.collection.updateOne({ _id: key, used: { $ne: n } }, { $push: { used: n } }, { upsert: true });
      if (r.modifiedCount || r.upsertedCount) return { invoiceNo: n, invAct: `${prefix}${String(n).padStart(3, '0')}` };
    } catch (err) {
      if (err.code !== 11000) throw err; // someone took it at the same moment: try another
    }
  }
  throw new AppError('Could not give an invoice number. Please try again.', 409);
}

/** The invoice with what the page needs: the charges, the BL's current groups, warnings. */
async function invoiceView(inv) {
  const doc = await ImportInvoice.findById(inv._id).populate(WHO).lean();
  doc.payments = doc.payments || [];
  const me = here();
  const [charges, src] = await Promise.all([chargesFor(doc), readSourceBl(me, doc.fromBranch, doc.bl)]);
  const bl = src?.bl;
  const warnings = [];
  if (!bl) warnings.push(`The BL of this invoice is no longer an import BL of ${me.name} (deleted, or its Port of Discharge changed).`);
  else if (containersChanged(bl, doc)) warnings.push('The containers on the BL have changed since this invoice was made. Press "Update from BL".');
  if (!doc.party) warnings.push('Choose the party (Consignee Master) before the invoice can be approved.');
  else if (doc.gstType !== 'VAT' && !doc.partyStateCode) warnings.push('The consignee has no State Code or GST No in Consignee Master, so IGST is used.');
  return { invoice: doc, charges, groups: bl ? blGroups(bl) : [], warnings };
}

const shared = invoiceHandlers({
  Model: ImportInvoice,
  view: invoiceView,
  populate: WHO,
  beforeApprove: (inv) => {
    if (!inv.party) throw new AppError('Choose the party (Consignee Master) before approving');
  },
  printExtra: { docTitle: 'Import Invoice' },
});
const { findOr404 } = shared;
export const {
  getInvoice, saveLine, updateInvoice, approveInvoice, printInvoice, deleteInvoice, setCredit, paymentOptions,
  addPayment, approvePayments, deletePayments,
} = shared;

/* ---------- the BLs of a vessel ---------- */

/**
 * GET /?vessel=MUM:<vesselId>:<voyage> — the import BLs on that vessel, each with its invoice here (or none yet),
 * the arrival date, and today's USD rate.
 */
export const vesselInvoices = asyncHandler(async (req, res) => {
  const me = here();
  const v = parseVessel(req.query.vessel);
  if (!v) throw new AppError('Choose a Vessel – Voyage');
  const { rows } = await collectImportBls(me, { ...readSearch({}), vessel: v }, 1000);
  rows.sort((a, b) => a.blNo.localeCompare(b.blNo, 'en', { numeric: true }));
  const invoices = rows.length
    ? await ImportInvoice.find({ $or: rows.map((r) => ({ fromBranch: r.fromBranch.code, bl: r._id })) })
        .select('-lines -payments -partyAddress -shipperAddress')
        .populate('checkedBy', 'name')
        .lean()
    : [];
  const today = todayLocal();
  const rate = await rateOn(today);
  res.json({
    vessel: rows[0]?.vesselVoyage || '',
    fromBranch: { code: v.from, name: BRANCHES[v.from].name },
    billDate: today,
    arrivalDate: rows.find((r) => r.arrivalDate)?.arrivalDate || null,
    rate: rate ? { usdInr: rate.usdInr, date: rate.date, isToday: rate.date.getTime() === today.getTime() } : null,
    rows: rows.map((r) => ({
      bl: { _id: r._id, ref: `${r.fromBranch.code}:${r._id}`, blNo: r.blNo, blAct: blActOf(r.blNo), blType: r.blType, issueDate: r.blDate || null, containers: r.containers.length },
      fromBranch: r.fromBranch,
      bookingNo: r.bookingNo,
      consignee: firstLine(r.consignee),
      pol: r.pol?.code || '',
      pod: r.pod?.code || '',
      invoices: invoices.filter((i) => i.fromBranch === r.fromBranch.code && String(i.bl) === String(r._id)),
    })),
  });
});

/** GET /consignees — this branch's Consignee Master, for choosing the party. */
export const consigneeOptions = asyncHandler(async (_req, res) => {
  const list = await Consignee.find().select('consigneeCode consigneeName city emirate state').sort({ consigneeName: 1 }).limit(5000).lean();
  res.json({ data: list.map((c) => ({ value: String(c._id), label: c.consigneeName, hint: [c.consigneeCode, c.city || c.emirate || c.state].filter(Boolean).join(' · ') })) });
});

/* ---------- making invoices ---------- */

async function makeInvoice(me, ref, user, today, rate, freightCharge) {
  const src = await sourceBlOr404(me, ref.from, ref.id);
  const { bl, booking } = src;
  const groups = blGroups(bl);
  if (!groups.length) throw new AppError(`BL ${bl.blNo} has no containers`);
  if (await ImportInvoice.exists({ fromBranch: ref.from, bl: bl._id, kind: 'MAIN' })) throw new AppError(`BL ${bl.blNo} already has an invoice`, 409);
  const snap = blSnapshot(ref.from, src);
  const consignee = await suggestConsignee(bl.consignee);
  const { invoiceNo, invAct } = await newInvAct(snap.pod, snap.pol, today);
  const inv = new ImportInvoice({
    ...snap,
    ...partySnapshot(consignee),
    invoiceNo,
    financialYear: financialYear(today, br().yearStartMonth),
    invAct,
    invoiceDate: today,
    exRate: rate.usdInr,
    createdBy: user._id,
    updatedBy: user._id,
  });

  // Ocean Freight from the booking when the freight is paid here (Collect).
  const notes = [];
  if (freightCharge && booking.paymode === 'Collect') {
    const srcCurrency = BRANCHES[ref.from].currency;
    for (const g of groups) {
      const l = src.voyageLines.find((x) => x.size === g.size && x.containerType === g.containerType);
      if (!l || !(l.freightPerCont > 0)) continue;
      if (l.currency === 'C' && srcCurrency !== br().currency) {
        notes.push(`BL ${bl.blNo}: the Ocean Freight for ${g.size} ${g.containerType} is in ${srcCurrency} on the booking, so it was not added. Type it in.`);
        continue;
      }
      inv.lines.push(freightLine(freightCharge, g, { rate: l.freightPerCont, currency: l.currency === 'C' ? 'C' : '$' }, rate.usdInr));
    }
  }
  recalc(inv);
  await inv.save();
  return { inv, notes, suggested: Boolean(consignee) };
}

/** POST / { bls: ["MUM:<blId>", …] } — makes an invoice for each BL that has none. Invoice date = today. */
export const createInvoices = asyncHandler(async (req, res) => {
  const me = here();
  const refs = [...new Set((Array.isArray(req.body?.bls) ? req.body.bls : []).map(String))].map(parseBlRef);
  if (!refs.length || refs.some((r) => !r)) throw new AppError('Choose the BLs to invoice');
  if (refs.length > 200) throw new AppError('Make at most 200 invoices at a time');
  const today = todayLocal();
  const rate = await rateOn(today);
  if (!rate) throw new AppError(`There is no USD → ${br().currency} rate yet. Accounts must enter it in Masters → Exchange Rate first.`);
  const freightCharge = await IncomeCharge.findOne({ isOceanFreight: true, isActive: true }).lean();

  const made = [];
  const skipped = [];
  const notes = [];
  for (const ref of refs) {
    try {
      const { inv, notes: n, suggested } = await makeInvoice(me, ref, req.user, today, rate, freightCharge);
      made.push({ _id: inv._id, invAct: inv.invAct, blNo: inv.blNo });
      notes.push(...n);
      if (!suggested) notes.push(`BL ${inv.blNo}: no consignee in Consignee Master has the BL's consignee name. Choose the party.`);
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

/** PUT /:id/party { consignee } — the party from this branch's Consignee Master. Checker → N. */
export const setParty = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  checkNoPayments(inv);
  const id = req.body?.consignee;
  if (!isId(id)) throw new AppError('Choose the party from Consignee Master');
  const c = await Consignee.findById(id).lean();
  if (!c) throw new AppError('Consignee not found in Consignee Master', 404);
  inv.set(partySnapshot(c));
  recalc(inv, { clearManual: true }); // GST type may change (CGST+SGST ↔ IGST)
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Party set to ${c.consigneeName}`, ...(await invoiceView(inv)) });
});

/**
 * POST /:id/refresh ("Update from BL"): copies the route and containers again (and the party's details from
 * Consignee Master). CONT lines take the new container counts. Checker → N.
 */
export const refreshInvoice = asyncHandler(async (req, res) => {
  const me = here();
  const inv = await findOr404(req.params.id);
  checkNoPayments(inv);
  const src = await sourceBlOr404(me, inv.fromBranch, inv.bl);
  const groups = blGroups(src.bl);
  if (!groups.length) throw new AppError(`BL ${src.bl.blNo} has no containers`);
  const { fromBranch: _f, bl: _bl, booking: _b, ...snap } = blSnapshot(inv.fromBranch, src);
  inv.set(snap);
  const c = inv.party ? await Consignee.findById(inv.party).lean() : null;
  if (c) inv.set(partySnapshot(c));
  linesForGroups(inv, groups);
  recalc(inv, { clearManual: true });
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Invoice ${inv.invAct} updated from BL ${inv.blNo}`, ...(await invoiceView(inv)) });
});
