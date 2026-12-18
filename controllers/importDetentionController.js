import ImportDetention from '../models/ImportDetention.js';
import ImportInvoice from '../models/ImportInvoice.js';
import Container from '../models/Container.js';
import Consignee from '../models/Consignee.js';
import IncomeCharge from '../models/IncomeCharge.js';
import { BRANCHES } from '../utils/branches.js';
import { runInBranch } from '../utils/branchModel.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { todayLocal } from '../utils/dates.js';
import { financialYear, yymm } from '../utils/invoiceMath.js';
import { takeRandomNo, pad3 } from '../utils/randomNo.js';
import { rateOn } from './exchangeRateController.js';
import { polPart } from './blController.js';
import { here, parseVessel, readSearch, collectImportBls } from './importBlController.js';
import { WHO, firstLine, parseBlRef, readSourceBl, sourceBlOr404, partySnapshot, suggestConsignee, blSnapshot } from './importInvoiceController.js';
import { blTerms } from './importDoController.js';
import { isId, br, isVat, groupKey, recalc, checkNoPayments, unapprove, chargesFor, num, invoiceHandlers } from './invoiceShared.js';

/*
 * Bill Process → Import Detention. For the containers of an import BL that came back empty: days from the
 * vessel's arrival to the empty-in date (both counted), less the BL's free days (Import Line Detn.). One USD rate
 * per day for each size is typed; each size/type becomes a line of days × rate, at the invoice day's USD rate.
 * A container is billed once; containers not back yet wait for a later detention invoice. Party, VAT / GST,
 * Checker, print, credit and payments as on the import invoice.
 */

const DAY = 86400000;
const SIZES = ['20', '40'];

/**
 * The Income Master charge used for detention lines: the active charge whose description contains
 * "IMPORT DETENTION" (e.g. IMPORT DETENTION CHARGES). The export detention charge is never used here.
 */
async function detentionCharge() {
  const charge = await IncomeCharge.findOne({ isActive: true, description: /IMPORT\s+DETENTION/i }).sort({ code: 1 }).collation({ locale: 'en', numericOrdering: true }).lean();
  if (!charge) throw new AppError('Add "IMPORT DETENTION CHARGES" in Masters → Income Master of this branch first (Unit CONT, ct $)', 409);
  return charge;
}

/** Days and chargeable days of one container. */
export function detentionDays(arrivalDate, emptyInDate, freeDays) {
  if (!arrivalDate || !emptyInDate) return { days: 0, chargeDays: 0 };
  const days = Math.max(Math.floor((new Date(emptyInDate) - new Date(arrivalDate)) / DAY) + 1, 0);
  return { days, chargeDays: Math.max(days - (Number(freeDays) || 0), 0) };
}

/** The BL's containers with their empty-in date (the day their trip was closed by an empty return), read in `from`. */
export async function blContainers(from, bl) {
  const ids = bl.containers.map((c) => c.container);
  const trips = await runInBranch(from, async () => Container.find({ _id: { $in: ids } }).select('live endedAt').lean());
  const tripOf = new Map(trips.map((t) => [String(t._id), t]));
  return bl.containers.map((c) => {
    const t = tripOf.get(String(c.container));
    return {
      record: c.container,
      containerNo: c.containerNo,
      size: c.size,
      containerType: c.containerType,
      emptyInDate: t && t.live === false && t.endedAt ? t.endedAt : null,
    };
  });
}

/** Detention lines from the containers and the rates (USD per day per size); other charges on the invoice stay. */
function buildLines(inv, charge) {
  const rateOf = new Map((inv.rates || []).map((r) => [r.size, r.rate]));
  const groups = new Map();
  for (const it of inv.items) {
    const k = groupKey(it.size, it.containerType);
    const g = groups.get(k) || { size: it.size, containerType: it.containerType, qty: 0 };
    g.qty += it.chargeDays;
    groups.set(k, g);
  }
  const others = inv.lines.map((l) => (typeof l.toObject === 'function' ? l.toObject() : l)).filter((l) => String(l.charge) !== String(charge._id));
  const mine = [...groups.values()]
    .filter((g) => g.qty > 0 && rateOf.get(g.size) > 0)
    .map((g) => ({
      charge: charge._id,
      code: charge.code,
      description: charge.description,
      unit: charge.unit,
      sacCode: isVat() ? '' : charge.sacCode,
      currency: '$',
      exRate: inv.exRate,
      size: g.size,
      containerType: g.containerType,
      qty: g.qty,
      rate: rateOf.get(g.size),
      gstPercent: charge.gstPercent,
    }));
  inv.lines = [...mine, ...others];
}

/** The party: the one on the BL's import invoice, else the consignee whose name matches the BL. */
async function partyFor(from, bl) {
  const main = await ImportInvoice.findOne({ fromBranch: from, bl: bl._id, kind: 'MAIN' }).select('party').lean();
  if (main?.party) {
    const c = await Consignee.findById(main.party).lean();
    if (c) return c;
  }
  return suggestConsignee(bl.consignee);
}

async function invoiceView(inv) {
  const doc = await ImportDetention.findById(inv._id).populate(WHO).lean();
  doc.payments = doc.payments || [];
  const charges = await chargesFor(doc);
  const groups = new Map();
  for (const it of doc.items) {
    const k = groupKey(it.size, it.containerType);
    const g = groups.get(k) || { size: it.size, containerType: it.containerType, qty: 0 };
    g.qty += 1;
    groups.set(k, g);
  }
  const warnings = [];
  if (!doc.party) warnings.push('Choose the party (Consignee Master) before the invoice can be approved.');
  else if (doc.gstType !== 'VAT' && !doc.partyStateCode) warnings.push('The consignee has no State Code or GST No in Consignee Master, so IGST is used.');
  const sizes = [...new Set(doc.items.filter((i) => i.chargeDays > 0).map((i) => i.size))];
  const missing = sizes.filter((s) => !(doc.rates.find((r) => r.size === s)?.rate > 0));
  if (missing.length) warnings.push(`Type the USD rate per day for ${missing.map((s) => `${s}'`).join(' and ')} and press "Save rates".`);
  return { invoice: doc, charges, groups: [...groups.values()], warnings };
}

const shared = invoiceHandlers({
  Model: ImportDetention,
  view: invoiceView,
  populate: WHO,
  beforeApprove: (inv) => {
    if (!inv.party) throw new AppError('Choose the party (Consignee Master) before approving');
  },
  printExtra: { docTitle: 'Detention Invoice' },
});
const { findOr404 } = shared;
export const {
  getInvoice, saveLine, updateInvoice, approveInvoice, printInvoice, deleteInvoice, setCredit, paymentOptions,
  addPayment, approvePayments, deletePayments,
} = shared;

/**
 * GET /?vessel=KEY — the vessel's import BLs; for each container its empty-in date, days, chargeable days and
 * the detention invoice it is on; and the BL's detention invoices.
 */
export const vesselDetentions = asyncHandler(async (req, res) => {
  const me = here();
  const v = parseVessel(req.query.vessel);
  if (!v) throw new AppError('Choose a Vessel – Voyage');
  const { rows } = await collectImportBls(me, { ...readSearch({}), vessel: v }, 1000);
  rows.sort((a, b) => a.blNo.localeCompare(b.blNo, 'en', { numeric: true }));
  const invoices = rows.length
    ? await ImportDetention.find({ $or: rows.map((r) => ({ fromBranch: r.fromBranch.code, bl: r._id })) })
        .select('-lines -payments -partyAddress -shipperAddress')
        .populate('checkedBy', 'name')
        .sort({ createdAt: 1 })
        .lean()
    : [];
  const out = [];
  for (const r of rows) {
    const src = await readSourceBl(me, r.fromBranch.code, r._id);
    if (!src) continue;
    const terms = await blTerms({ ...src, from: r.fromBranch.code });
    const mine = invoices.filter((i) => i.fromBranch === r.fromBranch.code && String(i.bl) === String(r._id));
    const billedIn = new Map(mine.flatMap((i) => i.items.map((it) => [String(it.record), i.invAct])));
    const containers = (await blContainers(r.fromBranch.code, src.bl)).map((c) => ({
      ...c,
      ...detentionDays(terms.arrival?.arrivalDate, c.emptyInDate, terms.freeDays),
      billedIn: billedIn.get(String(c.record)) || '',
    }));
    out.push({
      bl: { ref: `${r.fromBranch.code}:${r._id}`, _id: r._id, blNo: r.blNo },
      fromBranch: r.fromBranch,
      consignee: firstLine(r.consignee),
      freeDays: terms.freeDays,
      arrivalDate: terms.arrival?.arrivalDate || null,
      containers,
      invoices: mine.map(({ items: _i, ...i }) => i),
    });
  }
  const today = todayLocal();
  const rate = await rateOn(today);
  res.json({
    vessel: rows[0]?.vesselVoyage || '',
    fromBranch: { code: v.from, name: BRANCHES[v.from].name },
    billDate: today,
    arrivalDate: out.find((r) => r.arrivalDate)?.arrivalDate || null,
    rate: rate ? { usdInr: rate.usdInr, date: rate.date, isToday: rate.date.getTime() === today.getTime() } : null,
    rows: out,
  });
});

async function makeDetention(me, ref, user, today, rate) {
  const src = await sourceBlOr404(me, ref.from, ref.id);
  const { bl } = src;
  const terms = await blTerms({ ...src, from: ref.from });
  if (!terms.arrival?.arrivalDate) throw new AppError(`BL ${bl.blNo}: the vessel's arrival is not saved yet (Import → Vessel Arrived).`);
  const billed = new Set(
    (await ImportDetention.find({ fromBranch: ref.from, bl: bl._id }).select('items.record').lean()).flatMap((i) => i.items.map((it) => String(it.record)))
  );
  const all = await blContainers(ref.from, bl);
  const back = all.filter((c) => c.emptyInDate && !billed.has(String(c.record)));
  const items = back.map((c) => ({ ...c, ...detentionDays(terms.arrival.arrivalDate, c.emptyInDate, terms.freeDays) })).filter((c) => c.chargeDays > 0);
  if (!items.length) {
    const why = !all.some((c) => c.emptyInDate)
      ? 'no container is back at the depot yet (Import → Container Depot In)'
      : back.length
        ? 'the containers came back within the free days'
        : 'every container that is back is already billed';
    throw new AppError(`BL ${bl.blNo}: nothing to bill — ${why}.`);
  }
  const snap = blSnapshot(ref.from, src);
  const consignee = await partyFor(ref.from, bl);
  const yy = yymm(today);
  const prefix = `${polPart(snap.pod)}${polPart(snap.pol)}${yy.slice(0, 2)}D${yy.slice(2)}`;
  const n = await takeRandomNo(`importDetentionNo:${prefix}`, `detention numbers for ${prefix}`);
  const inv = new ImportDetention({
    ...snap,
    containers: items.map(({ containerNo, size, containerType }) => ({ containerNo, size, containerType })),
    ...partySnapshot(consignee),
    kind: 'DETENTION',
    invoiceNo: n,
    financialYear: financialYear(today, br().yearStartMonth),
    invAct: `${prefix}${pad3(n)}`,
    invoiceDate: today,
    exRate: rate.usdInr,
    arrivalDate: terms.arrival.arrivalDate,
    freeDays: terms.freeDays,
    items,
    createdBy: user._id,
    updatedBy: user._id,
  });
  recalc(inv);
  await inv.save();
  return { inv, suggested: Boolean(consignee) };
}

/** POST / { bls: ["MUM:<blId>", …] } — a detention invoice for each BL's returned, not yet billed containers. */
export const createDetentions = asyncHandler(async (req, res) => {
  const me = here();
  const refs = [...new Set((Array.isArray(req.body?.bls) ? req.body.bls : []).map(String))].map(parseBlRef);
  if (!refs.length || refs.some((r) => !r)) throw new AppError('Choose the BLs to bill');
  if (refs.length > 200) throw new AppError('Make at most 200 invoices at a time');
  const today = todayLocal();
  const rate = await rateOn(today);
  if (!rate) throw new AppError(`There is no USD → ${br().currency} rate yet. Accounts must enter it in Masters → Exchange Rate first.`);
  await detentionCharge(); // refuse early when the Income Master has none

  const made = [];
  const skipped = [];
  const notes = [];
  for (const ref of refs) {
    try {
      const { inv, suggested } = await makeDetention(me, ref, req.user, today, rate);
      made.push({ _id: inv._id, invAct: inv.invAct, blNo: inv.blNo });
      if (!suggested) notes.push(`BL ${inv.blNo}: choose the party.`);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      skipped.push(err.message);
    }
  }
  if (!made.length) throw new AppError(skipped.join(' ') || 'No detention invoice was made', 409);
  const extra = [skipped.length ? `Not made: ${skipped.join(' ')}` : '', ...notes].filter(Boolean).join(' ');
  res.status(201).json({
    message: `${made.length} detention invoice(s) made: ${made.map((m) => m.invAct).join(', ')}. Type the rate per day and press "Save rates".${extra ? ` ${extra}` : ''}`,
    made,
    skipped,
    notes,
  });
});

/** PUT /:id/rates { rates: { "20": 25, "40": 40 } } — USD per day per size; the detention lines follow. Checker → N. */
export const saveRates = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  checkNoPayments(inv);
  const given = req.body?.rates || {};
  inv.rates = SIZES.map((size) => ({ size, rate: num(given[size], `Rate per day for ${size}'`, { max: 100000, dp: 2 }) })).filter((r) => r.rate > 0);
  buildLines(inv, await detentionCharge());
  recalc(inv);
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Rates saved on ${inv.invAct}`, ...(await invoiceView(inv)) });
});

/** PUT /:id/party { consignee } — from this branch's Consignee Master. Checker → N. */
export const setParty = asyncHandler(async (req, res) => {
  const inv = await findOr404(req.params.id);
  checkNoPayments(inv);
  if (!isId(req.body?.consignee)) throw new AppError('Choose the party from Consignee Master');
  const c = await Consignee.findById(req.body.consignee).lean();
  if (!c) throw new AppError('Consignee not found in Consignee Master', 404);
  inv.set(partySnapshot(c));
  recalc(inv, { clearManual: true });
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Party set to ${c.consigneeName}`, ...(await invoiceView(inv)) });
});

/**
 * POST /:id/refresh ("Update days"): the arrival date, free days and empty-in dates are read again and the days
 * worked out again; the detention lines follow the saved rates. Checker → N.
 */
export const refreshDetention = asyncHandler(async (req, res) => {
  const me = here();
  const inv = await findOr404(req.params.id);
  checkNoPayments(inv);
  const src = await sourceBlOr404(me, inv.fromBranch, inv.bl);
  const terms = await blTerms({ ...src, from: inv.fromBranch });
  if (!terms.arrival?.arrivalDate) throw new AppError("The vessel's arrival is not saved any more (Import → Vessel Arrived)");
  const now = new Map((await blContainers(inv.fromBranch, src.bl)).map((c) => [String(c.record), c]));
  const gone = inv.items.filter((it) => !now.get(String(it.record))?.emptyInDate);
  if (gone.length) throw new AppError(`${gone.map((g) => g.containerNo).join(', ')} is no longer back at a depot (its Depot In was undone). Delete this invoice and make it again.`, 409);
  inv.items = inv.items.map((it) => {
    const c = now.get(String(it.record));
    const plain = typeof it.toObject === 'function' ? it.toObject() : it;
    return { ...plain, emptyInDate: c.emptyInDate, ...detentionDays(terms.arrival.arrivalDate, c.emptyInDate, terms.freeDays) };
  });
  inv.arrivalDate = terms.arrival.arrivalDate;
  inv.freeDays = terms.freeDays;
  const c = inv.party ? await Consignee.findById(inv.party).lean() : null;
  if (c) inv.set(partySnapshot(c));
  buildLines(inv, await detentionCharge());
  recalc(inv, { clearManual: true });
  unapprove(inv);
  inv.updatedBy = req.user._id;
  await inv.save();
  res.json({ message: `Days of ${inv.invAct} worked out again`, ...(await invoiceView(inv)) });
});
