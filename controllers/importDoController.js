import ImportDo, { DESTUFF } from '../models/ImportDo.js';
import ImportInvoice from '../models/ImportInvoice.js';
import ImportCan from '../models/ImportCan.js';
import ImportDepotIn from '../models/ImportDepotIn.js';
import Depot from '../models/Depot.js';
import Consignee from '../models/Consignee.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { BRANCHES } from '../utils/branches.js';
import { todayLocal, toDate, fmtDay } from '../utils/dates.js';
import { yymm } from '../utils/invoiceMath.js';
import { takeRandomNo, pad3 } from '../utils/randomNo.js';
import { polPart, blDoTerms } from './blController.js';
import { here, parseVessel, readSearch, collectImportBls, importBlOr404, arrivalFor, vesselKey } from './importBlController.js';
import { sourceBlOr404, firstLine } from './importInvoiceController.js';
import { cash, joinAddress } from './invoiceShared.js';

/*
 * Import → Import DO. Per import BL, in the branch the cargo arrives at:
 *  1. BL release: the original BL was received — a tick and a date. Automatic when the sending branch's BL is
 *     Surrender or Seaway (no original BL to collect). A BL on HOLD at the sending branch gets no DO.
 *  2. The Delivery Order: issued only after the release and when the BL's import invoice is approved and fully
 *     paid. Admin may issue it before payment with a reason (kept on the DO). DO No = discharge port + loading
 *     port + YYMM + 3 random digits, from the same pool as import invoice numbers, never given twice.
 */

const DAY = 86400000;
const addDays = (d, n) => new Date(d.getTime() + n * DAY);
/** The BL's consignee box: first line is the name, the rest the address. */
const restLines = (text) => String(text || '').split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean).join('\n');
const clean = (v, max) => String(v ?? '').trim().toUpperCase().slice(0, max);

/** Free days on the BL (Import Line Detn.) and the vessel's arrival for a source BL. */
export async function blTerms(src) {
  const freeDays = Number(blDoTerms(src.bl, src.booking).freeDays) || 0;
  const line = src.line;
  const key = line?.vessel ? vesselKey(src.from, line.vessel._id || line.vessel, line.voyage) : null;
  const arrival = key ? await arrivalFor([key]) : null;
  return { freeDays, arrival };
}

/** Last free day: arrival + free days, the arrival day counted as day 1. */
export const lastFreeDay = (arrivalDate, freeDays) => (arrivalDate ? addDays(new Date(arrivalDate), Math.max(freeDays, 1) - 1) : null);

const branchName = (code) => BRANCHES[code]?.name || code;
const SURRENDERED = ['Surrender', 'Seaway'];

/**
 * The release as the DO page shows it. Surrender / Seaway at the sending branch: released automatically (dated
 * the DO day once the DO is issued, today before that). Otherwise the tick saved here.
 */
export function releaseOf(bl, record, from, today = todayLocal()) {
  const saved = record?.release?.done ? record.release : null;
  if (SURRENDERED.includes(bl.blStatus)) {
    return {
      done: true,
      auto: true,
      date: saved?.date || record?.doDate || today,
      remark: `BL ${bl.blStatus === 'Seaway' ? 'is a Seaway BL' : 'surrendered'} at ${branchName(from)}`,
      by: saved?.by || null,
    };
  }
  return { done: Boolean(saved), auto: false, date: saved?.date || null, remark: saved?.remark || record?.release?.remark || '', by: saved?.by || null };
}

/** HOLD set on the BL by the sending branch (Bill of Lading → Release / Hold). */
export const holdOf = (bl, from) =>
  bl.holdStatus === 'HOLD'
    ? { on: true, note: bl.holdNote || '', text: `BL ${bl.blNo} is on HOLD at ${branchName(from)}${bl.holdNote ? `: ${bl.holdNote}` : ''}. The DO can be issued once ${branchName(from)} sets it to RELEASE.` }
    : { on: false, note: '', text: '' };

/** The BL's import invoice and whether it lets the DO go: approved and nothing left to pay. */
async function invoiceState(from, blId) {
  const inv = await ImportInvoice.findOne({ fromBranch: from, bl: blId, kind: 'MAIN' })
    .select('invAct checked actualTotal balanceAmount party partyName partyAddress')
    .lean();
  if (!inv) return { invoice: null, paid: false, why: 'This BL has no import invoice yet (Bill Process → Import Invoice).' };
  const invoice = { _id: inv._id, invAct: inv.invAct, checked: inv.checked, actualTotal: inv.actualTotal, balanceAmount: inv.balanceAmount, party: inv.party, partyName: inv.partyName, partyAddress: inv.partyAddress };
  if (!inv.checked) return { invoice, paid: false, why: `Import invoice ${inv.invAct} is not approved yet.` };
  if (inv.balanceAmount > 0) return { invoice, paid: false, why: `Import invoice ${inv.invAct} is not fully paid: balance ${cash(inv.balanceAmount.toFixed(2))}.` };
  return { invoice, paid: true, why: '' };
}

const depotOptions = async () =>
  (await Depot.find().populate('location', 'code name').sort({ name: 1 }).lean()).map((d) => ({
    value: String(d._id),
    label: d.name,
    hint: d.location ? `${d.location.name} (${d.location.code})` : '',
    address: d.address || '',
  }));

/** GET /api/import/dos?vessel=KEY — the vessel's import BLs with their invoice, release and DO. */
export const vesselDos = asyncHandler(async (req, res) => {
  const me = here();
  const v = parseVessel(req.query.vessel);
  if (!v) throw new AppError('Choose a Vessel – Voyage');
  const { rows } = await collectImportBls(me, { ...readSearch({}), vessel: v }, 1000);
  rows.sort((a, b) => a.blNo.localeCompare(b.blNo, 'en', { numeric: true }));
  const or = rows.map((r) => ({ fromBranch: r.fromBranch.code, bl: r._id }));
  const [dos, invoices] = or.length
    ? await Promise.all([
        ImportDo.find({ $or: or }).select('fromBranch bl release doNo doDate validTill override.reason').lean(),
        ImportInvoice.find({ $or: or.map((o) => ({ ...o, kind: 'MAIN' })) }).select('fromBranch bl invAct checked balanceAmount actualTotal').lean(),
      ])
    : [[], []];
  const find = (list, r) => list.find((x) => x.fromBranch === r.fromBranch.code && String(x.bl) === String(r._id));
  res.json({
    vessel: rows[0]?.vesselVoyage || '',
    fromBranch: rows[0]?.fromBranch || null,
    arrivalDate: rows.find((r) => r.arrivalDate)?.arrivalDate || null,
    rows: rows.map((r) => {
      const d = find(dos, r);
      const inv = find(invoices, r);
      return {
        ref: `${r.fromBranch.code}:${r._id}`,
        _id: r._id,
        fromBranch: r.fromBranch,
        blNo: r.blNo,
        blStatus: r.blStatus,
        consignee: firstLine(r.consignee),
        containers: r.containers.length,
        invoice: inv ? { invAct: inv.invAct, checked: inv.checked, actualTotal: inv.actualTotal, balanceAmount: inv.balanceAmount } : null,
        release: (({ done, auto, date }) => ({ done, auto, date }))(releaseOf(r, d, r.fromBranch.code)),
        hold: r.holdStatus === 'HOLD',
        doNo: d?.doNo || '',
        doDate: d?.doDate || null,
        validTill: d?.validTill || null,
        override: Boolean(d?.override?.reason),
      };
    }),
  });
});

/** Everything the DO page (and the DO PDF) needs for one BL. */
async function doView(me, from, id) {
  const bl = await importBlOr404(me, from, id);
  const src = await sourceBlOr404(me, from, id);
  const [record, state, terms, can, depots] = await Promise.all([
    ImportDo.findOne({ fromBranch: from, bl: bl._id }).populate([{ path: 'release.by', select: 'name' }, { path: 'issuedBy', select: 'name' }, { path: 'override.by', select: 'name' }, { path: 'updatedBy', select: 'name' }]).lean(),
    invoiceState(from, bl._id),
    blTerms({ ...src, from }),
    ImportCan.findOne({ fromBranch: from, bl: bl._id }).select('itemNo canDate').lean(),
    depotOptions(),
  ]);
  const { vesselKeys: _k, ...blOut } = bl;
  return {
    bl: blOut,
    record,
    release: releaseOf(src.bl, record, from),
    hold: holdOf(src.bl, from),
    invoice: state.invoice,
    paid: state.paid,
    notPaidWhy: state.why,
    arrival: terms.arrival,
    freeDays: terms.freeDays,
    suggestedValidTill: lastFreeDay(terms.arrival?.arrivalDate, terms.freeDays),
    itemNo: can?.itemNo || '',
    depots,
    company: me.company,
    to: state.invoice?.partyName
      ? { name: state.invoice.partyName, address: state.invoice.partyAddress, from: 'invoice' }
      : { name: firstLine(bl.consignee), address: bl.consigneeAddress || restLines(bl.consignee), from: 'bl' },
  };
}

/** GET /api/import/dos/:from/:id */
export const getDo = asyncHandler(async (req, res) => {
  res.json(await doView(here(), req.params.from, req.params.id));
});

/** PUT /api/import/dos/:from/:id/release { done, date, remark } — original BL received / surrender confirmed. */
export const saveRelease = asyncHandler(async (req, res) => {
  const me = here();
  const src = await sourceBlOr404(me, req.params.from, req.params.id);
  const done = req.body?.done === true;
  const existing = await ImportDo.findOne({ fromBranch: req.params.from, bl: src.bl._id });
  const auto = releaseOf(src.bl, existing, req.params.from);
  if (auto.auto) throw new AppError(`No tick needed: ${auto.remark}, so it is released automatically.`, 409);
  if (!done && existing?.doNo) throw new AppError(`DO ${existing.doNo} is already issued, so the release cannot be taken back. Ask Admin to delete the DO first.`, 409);
  const date = done ? toDate(req.body?.date, 'Release Date') : null;
  if (done && !date) throw new AppError('Enter the date the original BL was received / released');
  if (date && date > todayLocal()) throw new AppError('Release Date cannot be in the future');
  const release = { done, date, remark: String(req.body?.remark ?? '').trim().slice(0, 200), by: done ? req.user._id : null };
  await ImportDo.findOneAndUpdate(
    { fromBranch: req.params.from, bl: src.bl._id },
    { $set: { release, blNo: src.bl.blNo, updatedBy: req.user._id }, $setOnInsert: { createdBy: req.user._id } },
    { upsert: true, runValidators: true }
  );
  res.json({ message: done ? `BL ${src.bl.blNo} released on ${fmtDay(date)}` : `Release of BL ${src.bl.blNo} taken back`, ...(await doView(me, req.params.from, req.params.id)) });
});

/**
 * PUT /api/import/dos/:from/:id — issues the DO (first time) or saves its changes.
 * Body: { validTill, portDoNo, cha, customRegNo, depot, cfsName, surveyor, destuff, remarks, overrideReason }.
 */
export const saveDo = asyncHandler(async (req, res) => {
  const me = here();
  const from = req.params.from;
  const src = await sourceBlOr404(me, from, req.params.id);
  const b = req.body || {};
  const doc =
    (await ImportDo.findOne({ fromBranch: from, bl: src.bl._id })) ||
    new ImportDo({ fromBranch: from, bl: src.bl._id, blNo: src.bl.blNo, createdBy: req.user._id });
  const hold = holdOf(src.bl, from);
  if (hold.on && !doc.doNo) throw new AppError(hold.text, 409);
  const rel = releaseOf(src.bl, doc, from);
  if (!rel.done) throw new AppError('Tick "Original BL received / released" and save it before the DO');

  const terms = await blTerms({ ...src, from });
  const validTill = toDate(b.validTill, 'Valid Till') || lastFreeDay(terms.arrival?.arrivalDate, terms.freeDays);
  if (!validTill) throw new AppError('Enter the Valid Till date (the vessel has not arrived yet, so it cannot be worked out)');
  if (terms.arrival?.arrivalDate && validTill < terms.arrival.arrivalDate) throw new AppError('Valid Till cannot be before the arrival date');
  const depot = b.depot ? await Depot.findById(b.depot).select('name address').lean() : null;
  if (!depot) throw new AppError('Choose the empty return depot (Masters → Depot Master of this branch)');
  const destuff = clean(b.destuff, 10);
  if (!DESTUFF.includes(destuff)) throw new AppError('Destuff must be Factory or Dock');

  const state = await invoiceState(from, src.bl._id);
  const fields = {
    validTill,
    portDoNo: clean(b.portDoNo, 40),
    cha: clean(b.cha, 150),
    customRegNo: clean(b.customRegNo, 40),
    depot: depot._id,
    depotName: depot.name,
    depotAddress: depot.address || '',
    cfsName: clean(b.cfsName, 100),
    surveyor: clean(b.surveyor, 100),
    destuff,
    remarks: String(b.remarks ?? '').trim().slice(0, 500),
    updatedBy: req.user._id,
  };
  // "To": the party of the BL's import invoice (Consignee Master), else the BL's consignee.
  if (state.invoice?.party) {
    const c = await Consignee.findById(state.invoice.party).lean();
    fields.party = state.invoice.party;
    fields.toName = c?.consigneeName || state.invoice.partyName;
    fields.toAddress = c ? joinAddress(c) : state.invoice.partyAddress;
  } else {
    fields.party = null;
    fields.toName = firstLine(src.bl.consignee);
    fields.toAddress = src.bl.consigneeAddress || restLines(src.bl.consignee);
  }

  let message;
  if (!doc.doNo) {
    if (!state.paid) {
      const reason = String(b.overrideReason ?? '').trim();
      if (req.user.role !== 'Admin') throw new AppError(`${state.why} The DO can be issued once it is fully paid, or by Admin with a reason.`, 409);
      if (reason.length < 5) throw new AppError(`${state.why} Type the reason for issuing the DO anyway (at least 5 letters).`);
      fields.override = { reason: reason.slice(0, 300), by: req.user._id, at: new Date() };
    }
    const today = todayLocal();
    const prefix = `${polPart(src.booking.portOfDestination?.place?.code || '')}${polPart(src.booking.portOfLoading?.place?.code || '')}${yymm(today)}`;
    const n = await takeRandomNo(`importInvoiceNo:${prefix}`, `import numbers for ${prefix}`);
    Object.assign(fields, { doNo: `${prefix}${pad3(n)}`, invoiceNo: n, doDate: today, invoice: state.invoice?._id || null, issuedBy: req.user._id });
    // Automatic release: kept on the DO, dated the DO day.
    if (rel.auto && !doc.release?.done) fields.release = { done: true, date: today, remark: rel.remark, by: req.user._id };
    message = `DO ${fields.doNo} issued for BL ${src.bl.blNo}${fields.override ? ' (issued by Admin before full payment)' : ''}`;
  } else {
    message = `DO ${doc.doNo} saved`;
  }
  doc.set(fields);
  await doc.save();
  res.json({ message, ...(await doView(me, from, req.params.id)) });
});

/** DELETE /api/import/dos/:from/:id (Admin) — takes the DO back (the release stays). Its number is not used again. */
export const deleteDo = asyncHandler(async (req, res) => {
  const me = here();
  const src = await sourceBlOr404(me, req.params.from, req.params.id);
  const doc = await ImportDo.findOne({ fromBranch: req.params.from, bl: src.bl._id });
  if (!doc?.doNo) throw new AppError('This BL has no DO', 404);
  if (await ImportDepotIn.exists({ fromBranch: req.params.from, bl: src.bl._id })) {
    throw new AppError(`Containers of BL ${src.bl.blNo} are already back at the depot on DO ${doc.doNo}, so it cannot be deleted`, 409);
  }
  const doNo = doc.doNo;
  doc.set({
    doNo: '', invoiceNo: null, doDate: null, validTill: null, portDoNo: '', party: null, toName: '', toAddress: '', cha: '', customRegNo: '',
    depot: null, depotName: '', depotAddress: '', cfsName: '', surveyor: '', destuff: '', remarks: '', invoice: null,
    override: { reason: '', by: null, at: null }, issuedBy: null, updatedBy: req.user._id,
  });
  await doc.save();
  res.json({ message: `DO ${doNo} deleted. Its number is not used again.`, ...(await doView(me, req.params.from, req.params.id)) });
});
