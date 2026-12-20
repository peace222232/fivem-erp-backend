import Port from '../models/Port.js';
import User from '../models/User.js';
import ImportCan from '../models/ImportCan.js';
import ImportInvoice from '../models/ImportInvoice.js';
import ImportDo from '../models/ImportDo.js';
import ImportDepotIn from '../models/ImportDepotIn.js';
import ImportDetention from '../models/ImportDetention.js';
import { BRANCHES, BRANCH_CODES } from './branches.js';
import { currentBranch, currentBranchCode, runInBranch } from './branchModel.js';
import { importPortFilter, vesselKey } from '../controllers/importBlController.js';
import { readSourceBl } from '../controllers/importInvoiceController.js';
import { blTerms, releaseOf, holdOf } from '../controllers/importDoController.js';
import { blContainers, detentionDays } from '../controllers/importDetentionController.js';

/**
 * The import step bar of one BL, worked out in the branch the cargo arrives at (`me`):
 * BL received → CAN → Vessel Arrived → Invoice approved → Invoice paid → BL released → DO issued →
 * Empty returned → Detention.
 *
 * Each step: { key, label, state: 'done' | 'pending' | 'credit', date, by, note }, as on Booking 360.
 * 'credit' is used by Invoice paid and Detention when the unpaid invoice is on CREDIT (note gives the due date).
 */

const nameOf = (u) => (u && typeof u === 'object' ? u.name || '' : '');
const fmt = (d) => {
  const x = new Date(d);
  return `${String(x.getUTCDate()).padStart(2, '0')}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${x.getUTCFullYear()}`;
};
const money = (n) => {
  const dp = currentBranch()?.decimals ?? 2;
  return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
};
const isPaid = (i) => i.checked && i.balanceAmount <= 0.004;

/** The latest approved payment of these invoices: { date, by }. */
function lastPayment(invoices) {
  let best = null;
  for (const i of invoices) {
    for (const p of i.payments || []) {
      if (p.status !== 'PENDING' && p.approvedAt && (!best || new Date(p.approvedAt) > new Date(best.date))) best = { date: p.approvedAt, by: nameOf(p.approvedBy) };
    }
  }
  return best || { date: null, by: '' };
}

/** Paid / on credit / not paid, for a list of invoices that must all be paid. */
function payState(invoices) {
  const unpaid = invoices.filter((i) => !isPaid(i));
  if (!unpaid.length) return { state: 'done', ...lastPayment(invoices), note: '' };
  if (unpaid.every((i) => i.checked && i.credit === 'CREDIT')) {
    const due = unpaid.map((i) => i.creditDate).filter(Boolean).map((d) => new Date(d)).sort((a, b) => a - b)[0];
    return { state: 'credit', date: null, by: '', note: `CREDIT${due ? `: due ${fmt(due)}` : ''}` };
  }
  if (unpaid.some((i) => !i.checked)) return { state: 'pending', date: null, by: '', note: 'Invoice not approved' };
  return { state: 'pending', date: null, by: '', note: `Balance ${money(unpaid.reduce((s, i) => s + (i.balanceAmount || 0), 0))}` };
}

/** Inside the receiving branch: the BL's import steps, or null if it is not one of `me`'s import BLs. */
export async function importSteps(me, from, id) {
  const src = await readSourceBl(me, from, id);
  if (!src) return null;
  const { bl, line } = src;
  const fromName = BRANCHES[from]?.name || from;
  const total = bl.containers?.length || 0;

  const [terms, can, inv, doRec, depotIns, detentions, boxes] = await Promise.all([
    blTerms({ ...src, from }),
    ImportCan.findOne({ fromBranch: from, bl: bl._id }).populate('updatedBy', 'name').lean(),
    ImportInvoice.findOne({ fromBranch: from, bl: bl._id, kind: 'MAIN' })
      .select('invAct checked checkedAt checkedBy credit creditDate actualTotal balanceAmount payments.status payments.approvedAt payments.approvedBy')
      .populate([{ path: 'checkedBy', select: 'name' }, { path: 'payments.approvedBy', select: 'name' }])
      .lean(),
    ImportDo.findOne({ fromBranch: from, bl: bl._id }).populate([{ path: 'release.by', select: 'name' }, { path: 'issuedBy', select: 'name' }]).lean(),
    ImportDepotIn.find({ fromBranch: from, bl: bl._id }).populate('createdBy', 'name').lean(),
    ImportDetention.find({ fromBranch: from, bl: bl._id })
      .select('invAct checked credit creditDate balanceAmount items.record payments.status payments.approvedAt payments.approvedBy')
      .populate('payments.approvedBy', 'name')
      .lean(),
    blContainers(from, bl),
  ]);
  const arrival = terms.arrival;
  // Logins are shared, so names saved by the other branch are found here too.
  const userIds = [bl.finalBy, arrival?.updatedBy || arrival?.createdBy].filter(Boolean);
  const users = userIds.length ? await User.find({ _id: { $in: userIds } }).select('name').lean() : [];
  const userName = (uid) => users.find((u) => String(u._id) === String(uid))?.name || '';

  const steps = [];
  const add = (key, label, state, { date = null, by = '', note = '' } = {}) => steps.push({ key, label, state, date, by, note });

  // 1. The sending branch issued the final BL (RFS / SOB).
  const final = bl.blType === 'RFS' || bl.blType === 'SOB';
  add('received', 'BL received', final ? 'done' : 'pending', final
    ? { date: bl.finalAt || bl.blDate || null, by: userName(bl.finalBy), note: `${bl.blType} BL` }
    : { note: `Draft BL at ${fromName}` });

  // 2. Cargo Arrival Notice saved here (it can be sent before the vessel arrives).
  add('can', 'CAN', can ? 'done' : 'pending', can ? { date: can.canDate, by: nameOf(can.updatedBy) } : { note: 'No CAN yet' });

  // 3. Vessel Arrived.
  add('arrived', 'Vessel Arrived', arrival?.arrivalDate ? 'done' : 'pending',
    arrival?.arrivalDate ? { date: arrival.arrivalDate, by: userName(arrival.updatedBy || arrival.createdBy) } : { note: 'Not arrived yet' });

  // 4–5. The BL's import invoice.
  if (!inv) {
    add('approved', 'Invoice approved', 'pending', { note: 'No invoice yet' });
    add('paid', 'Invoice paid', 'pending', { note: 'No invoice yet' });
  } else {
    add('approved', 'Invoice approved', inv.checked ? 'done' : 'pending',
      inv.checked ? { date: inv.checkedAt, by: nameOf(inv.checkedBy) } : { note: `${inv.invAct} not approved` });
    const pay = payState([inv]);
    if (pay.state === 'done' && !pay.date) pay.date = inv.checkedAt; // nothing to pay
    add('paid', 'Invoice paid', pay.state, pay);
  }

  // 6. BL released: the tick here, or automatic for a Surrender / Seaway BL.
  const rel = releaseOf(bl, doRec, from);
  const savedRelease = doRec?.release?.done;
  add('released', 'BL released', rel.done ? 'done' : 'pending', !rel.done
    ? { note: 'Original BL not received' }
    : rel.auto && !savedRelease
      ? { note: `${bl.blStatus} at ${fromName}` }
      : { date: rel.date, by: nameOf(rel.by), note: rel.auto ? bl.blStatus : '' });

  // 7. DO issued.
  const hold = holdOf(bl, from);
  add('do', 'DO issued', doRec?.doNo ? 'done' : 'pending', doRec?.doNo
    ? { date: doRec.doDate, by: nameOf(doRec.issuedBy), note: doRec.doNo }
    : { note: hold.on ? 'On HOLD' : 'Not issued' });

  // 8. Empty returned: every container of the BL taken in at a depot here.
  const latestIn = depotIns.reduce((best, d) => (!best || new Date(d.emptyInDate) > new Date(best.emptyInDate) ? d : best), null);
  const allBack = total > 0 && depotIns.length >= total;
  add('empty', 'Empty returned', allBack ? 'done' : 'pending', allBack
    ? { date: latestIn.emptyInDate, by: nameOf(latestIn.createdBy) }
    : { note: `${depotIns.length} of ${total} returned` });

  // 9. Detention: nothing due (all back within the free days), or every detention invoice paid.
  let det;
  const rows = boxes.map((c) => ({ ...c, ...detentionDays(arrival?.arrivalDate, c.emptyInDate, terms.freeDays) }));
  const back = rows.filter((c) => c.emptyInDate);
  const charged = back.filter((c) => c.chargeDays > 0);
  const billed = new Set(detentions.flatMap((i) => i.items.map((it) => String(it.record))));
  const unbilled = charged.filter((c) => !billed.has(String(c.record)));
  if (!arrival?.arrivalDate) det = { state: 'pending', note: 'Vessel not arrived' };
  else if (unbilled.length) det = { state: 'pending', note: `${unbilled.length} container${unbilled.length === 1 ? '' : 's'} not billed` };
  else if (back.length < total) det = { state: 'pending', note: 'Waiting for empty return' };
  else if (!charged.length) det = { state: 'done', note: 'No detention' };
  else det = payState(detentions);
  add('detention', 'Detention', det.state, det);

  return {
    ref: `${from}:${bl._id}`,
    blNo: bl.blNo,
    booking: String(bl.booking),
    from: { code: from, name: fromName },
    to: { code: me.code, name: me.name },
    vessel: line?.vessel ? vesselKey(from, line.vessel._id || line.vessel, line.voyage) : '',
    hold: { on: hold.on, note: hold.note },
    steps,
  };
}

/**
 * Booking 360 in the branch that made the BLs: each BL's import steps at the branch its Port of Destination
 * belongs to (view only). A BL that cannot be read there comes back with an error instead of steps.
 */
export async function importProgressFor(booking, bls) {
  const from = currentBranchCode();
  const pod = booking.portOfDestination?.place?._id || booking.portOfDestination?.place;
  if (!from || !pod || !bls.length) return [];
  const out = [];
  for (const code of BRANCH_CODES) {
    if (code === from) continue;
    const dest = BRANCHES[code];
    const filter = importPortFilter(dest);
    if (!filter || !(await Port.exists({ _id: pod, ...filter }))) continue;
    for (const b of bls) {
      try {
        const p = await runInBranch(code, () => importSteps(dest, from, String(b._id)));
        if (p) out.push(p);
      } catch {
        out.push({ ref: `${from}:${b._id}`, blNo: b.blNo, from: { code: from, name: BRANCHES[from].name }, to: { code, name: dest.name }, error: `Could not read ${dest.name}'s import records` });
      }
    }
  }
  return out;
}
