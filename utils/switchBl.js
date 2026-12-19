import Port from '../models/Port.js';
import Booking from '../models/Booking.js';
import BillOfLading from '../models/BillOfLading.js';
import SwitchBl from '../models/SwitchBl.js';
import SwitchInvoice from '../models/SwitchInvoice.js';
import Transhipment, { TS_LEGS } from '../models/Transhipment.js';
import { BRANCHES, BRANCH_CODES } from './branches.js';
import { currentBranchCode, runInBranch } from './branchModel.js';
import { ownPortIds, portOwners } from './transhipment.js';
import { AppError } from '../middleware/asyncHandler.js';

// Switch BL helpers shared by the Switch BL screen, Split or Merge BL / Bill of Lading (the 1st BL's locks),
// T/S Vessel Arrived / Sailing (their undo locks) and Booking 360.

const idOf = (v) => (v && typeof v === 'object' && v._id ? v._id : v);
const fromName = (code) => BRANCHES[code]?.name || code;

/** "MUM:<1st BL id>": a 1st BL of any branch, as the Create Switch BL list picks it. */
export const firstKey = (from, blId) => `${from}:${blId}`;
const KEY_RE = /^([A-Z]{2,5}):([0-9a-f]{24})$/;
export function parseFirstKey(k) {
  const m = KEY_RE.exec(String(k || ''));
  if (!m || !BRANCHES[m[1]]) return null;
  return { from: m[1], blId: m[2] };
}

/** The first T/S leg of the booking whose port is in `mine` (a Set of port id strings), or null. */
export function switchLeg(booking, mine) {
  return TS_LEGS.find((l) => {
    const p = idOf(booking[l]?.place);
    return p && mine.has(String(p));
  }) || null;
}

/** Every switch BL (in any branch) made for these 1st BLs of branch `from`, as { firstBl, switchBlNo, branch }. */
export async function switchBlsOf(from, firstBlIds) {
  if (!firstBlIds.length) return [];
  const out = [];
  for (const code of BRANCH_CODES) {
    const rows = await runInBranch(code, () =>
      SwitchBl.find({ fromBranch: from, firstBl: { $in: firstBlIds } }).select('firstBl firstBlNo switchBlNo blType').lean()
    );
    out.push(...rows.map((r) => ({ ...r, branch: code })));
  }
  return out;
}

/**
 * For Split or Merge BL and Bill of Lading, in the 1st BL's branch: refuses with 409 when any of these BLs has a
 * switch BL. `what` ends the sentence, e.g. "its containers cannot be changed".
 */
export async function assertNoSwitchBl(bls, what) {
  const from = currentBranchCode();
  const found = await switchBlsOf(from, bls.map((b) => b._id));
  if (!found.length) return;
  const s = found[0];
  throw new AppError(
    `BL ${s.firstBlNo} has Switch BL ${s.switchBlNo} (made in ${fromName(s.branch)}), so ${what}. ` +
      'Ask Admin there to delete the switch BL first.',
    409
  );
}

/**
 * The 1st BLs (RFS or SOB, any branch) whose booking tranships at one of `here`'s ports and that have no switch BL
 * yet in any branch: what Create Switch BL offers.
 */
export async function firstBlCandidates(here) {
  const mine = await ownPortIds(here);
  if (!mine.length) return [];
  const mineSet = new Set(mine.map(String));
  const out = [];
  for (const from of BRANCH_CODES) {
    const rows = await runInBranch(from, async () => {
      const bookings = await Booking.find({ status: { $ne: 'Cancelled' }, $or: TS_LEGS.map((l) => ({ [`${l}.place`]: { $in: mine } })) })
        .select(`bookingNo ${TS_LEGS.map((l) => `${l}.place`).join(' ')} portOfLoading.place portOfDestination.place`)
        .populate([...TS_LEGS, 'portOfLoading', 'portOfDestination'].map((l) => ({ path: `${l}.place`, select: 'code name' })))
        .lean();
      if (!bookings.length) return [];
      const byId = new Map(bookings.map((b) => [String(b._id), b]));
      const bls = await BillOfLading.find({ booking: { $in: bookings.map((b) => b._id) }, blType: { $in: ['RFS', 'SOB'] } })
        .select('blNo blType booking shipper consignee containers.containerNo createdAt')
        .sort({ createdAt: -1 })
        .lean();
      return bls.map((bl) => {
        const b = byId.get(String(bl.booking));
        const leg = switchLeg(b, mineSet);
        const port = b[leg].place;
        return {
          _id: firstKey(from, bl._id),
          from,
          fromName: fromName(from),
          firstBl: String(bl._id),
          blNo: bl.blNo,
          blType: bl.blType,
          booking: String(b._id),
          bookingNo: b.bookingNo,
          shipper: bl.shipper,
          consignee: bl.consignee,
          containerNos: (bl.containers || []).map((c) => c.containerNo),
          leg,
          tsPort: { _id: String(port._id), code: port.code, name: port.name },
          pol: b.portOfLoading?.place?.name || '',
          fpod: b.portOfDestination?.place?.name || '',
        };
      });
    });
    out.push(...rows);
  }
  const taken = new Set();
  for (const from of BRANCH_CODES) {
    const ids = out.filter((c) => c.from === from).map((c) => c.firstBl);
    for (const s of await switchBlsOf(from, ids)) taken.add(firstKey(from, s.firstBl));
  }
  return out.filter((c) => !taken.has(c._id));
}

/**
 * Where the switch BL's containers are at its T/S port (records kept in this branch): counts, the latest dates,
 * and the next vessel / voyage / POD / destination agent when every container sailed onwards on the same one.
 */
export async function tsStatusOf(sw) {
  const ids = sw.containers.map((c) => c.container);
  const recs = await Transhipment.find({ fromBranch: sw.fromBranch, container: { $in: ids }, leg: sw.leg })
    .populate([{ path: 'nextVessel', select: 'vesselName' }, { path: 'pod', select: 'name' }, { path: 'destAgent', select: 'agentName' }])
    .lean();
  const byId = new Map(recs.map((r) => [String(r.container), r]));
  const total = ids.length;
  const arrived = sw.containers.filter((c) => byId.get(String(c.container))?.arrivedDate);
  const sailed = sw.containers.filter((c) => byId.get(String(c.container))?.sailedDate);
  const last = (k) => recs.map((r) => r[k]).filter(Boolean).sort((a, b) => a - b).at(-1) || null;
  const legsOf = sailed.map((c) => {
    const r = byId.get(String(c.container));
    return { containerNo: c.containerNo, vessel: r.nextVessel?.vesselName || '', voyage: r.nextVoyage || '', pod: r.pod?.name || '', destAgent: r.destAgent?.agentName || '' };
  });
  const kinds = [...new Set(legsOf.map((l) => `${l.vessel}|${l.voyage}|${l.pod}`))];
  const first = legsOf[0] || null;
  return {
    total,
    arrived: arrived.length,
    sailed: sailed.length,
    arrivedAll: total > 0 && arrived.length === total,
    sailedAll: total > 0 && sailed.length === total,
    lastArrived: last('arrivedDate'),
    lastSailed: last('sailedDate'),
    notArrived: sw.containers.filter((c) => !byId.get(String(c.container))?.arrivedDate).map((c) => c.containerNo),
    notSailed: sw.containers.filter((c) => !byId.get(String(c.container))?.sailedDate).map((c) => c.containerNo),
    mixed: kinds.length > 1 ? legsOf.map((l) => `${l.containerNo} on ${l.vessel} / ${l.voyage} to ${l.pod}`) : [],
    vessel: kinds.length === 1 ? first.vessel : '',
    voyage: kinds.length === 1 ? first.voyage : '',
    pod: kinds.length === 1 ? first.pod : '',
    destAgent: kinds.length === 1 ? first.destAgent : '',
  };
}

/**
 * Copies T/S Vessel Sailing into the switch BL's empty Vessel, Voyage, Place of Discharge and Delivery Agent boxes,
 * once every container sailed onwards on the same vessel. Never overwrites a typed box. Returns true if it changed.
 */
export function fillFromTs(doc, ts) {
  if (doc.blType === 'SOB' || !ts.sailedAll || ts.mixed.length) return false;
  let changed = false;
  const put = (k, v) => {
    if (!doc[k] && v) {
      doc[k] = v;
      changed = true;
    }
  };
  put('vesselName', ts.vessel);
  put('voyage', ts.voyage);
  put('placeOfDischarge', ts.pod);
  put('deliveryAgent', ts.destAgent);
  return changed;
}

/** After T/S Vessel Sailing in this branch: fill the switch BLs holding these containers (keys from the screen). */
export async function fillSwitchBlsAfterSailing(rows) {
  if (!rows.length) return;
  const docs = await SwitchBl.find({
    $or: rows.map((r) => ({ fromBranch: r.fromBranch, leg: r.leg, 'containers.container': r.container })),
    blType: { $ne: 'SOB' },
  });
  for (const d of docs) if (fillFromTs(d, await tsStatusOf(d))) await d.save();
}

/**
 * For T/S Vessel Arrived / Sailing undo in this branch: the RFS / SOB switch BLs holding any of these
 * records' containers, as "Switch BL FVM/SW/... (SOB): CONT1, CONT2". Empty when none.
 */
export async function finalSwitchBlsHolding(recs) {
  if (!recs.length) return [];
  const docs = await SwitchBl.find({
    blType: { $in: ['RFS', 'SOB'] },
    $or: recs.map((r) => ({ fromBranch: r.fromBranch, leg: r.leg, 'containers.container': r.container })),
  })
    .select('switchBlNo blType fromBranch leg containers.container containers.containerNo')
    .lean();
  return docs.map((d) => {
    const mine = recs.filter((r) => r.fromBranch === d.fromBranch && r.leg === d.leg).map((r) => String(r.container));
    const nos = d.containers.filter((c) => mine.includes(String(c.container))).map((c) => c.containerNo);
    return `Switch BL ${d.switchBlNo} (${d.blType}): ${nos.join(', ')}`;
  });
}

const nameOf = (u) => (u && typeof u === 'object' ? u.name || '' : '');

/**
 * Booking 360 (in the booking's branch): "Switch BL issued (port)" when the booking tranships at a port of ours.
 * Done when every BL of the booking has a switch BL that is RFS or SOB.
 */
export async function switchStepFor(booking, bls) {
  const from = currentBranchCode();
  if (!from) return [];
  let port = null;
  let owners = [];
  for (const leg of TS_LEGS) {
    const id = idOf(booking[leg]?.place);
    if (!id) continue;
    const o = await portOwners(id);
    if (o.length) {
      port = await Port.findById(id).select('name').lean();
      owners = o;
      break;
    }
  }
  if (!port) return [];
  const all = [];
  const invoices = [];
  let error = '';
  for (const code of new Set(BRANCH_CODES)) {
    try {
      all.push(
        ...(await runInBranch(code, () =>
          SwitchBl.find({ fromBranch: from, booking: booking._id }).select('firstBl switchBlNo finalAt finalBy').populate('finalBy', 'name').lean()
        ))
      );
      invoices.push(
        ...(await runInBranch(code, () =>
          SwitchInvoice.find({ fromBranch: from, booking: booking._id })
            .select('invAct checked credit creditDate actualTotal balanceAmount payments.status payments.approvedAt payments.approvedBy')
            .populate('payments.approvedBy', 'name')
            .lean()
        ))
      );
    } catch {
      if (owners.includes(code)) error = `Could not read ${fromName(code)}'s switch BLs`;
    }
  }
  const total = bls.length;
  const issued = bls
    .map((b) => all.find((s) => String(s.firstBl) === String(b._id) && s.finalAt))
    .filter(Boolean);
  const done = total > 0 && issued.length === total;
  let best = null;
  for (const s of issued) if (!best || s.finalAt > best.finalAt) best = s;
  const steps = [{
    key: 'switchBl',
    label: `Switch BL issued (${port.name})`,
    state: done ? 'done' : 'pending',
    date: done ? best.finalAt : null,
    by: done ? nameOf(best.finalBy) : '',
    note: error || (done ? '' : total ? `${issued.length} of ${total} BLs` : 'No BL yet'),
  }];
  // "Switch invoice paid": only when a switch invoice exists. Done when every one is approved and paid;
  // CREDIT when the rest are approved and marked CREDIT.
  if (invoices.length) steps.push({ key: 'switchPaid', label: `Switch invoice paid (${port.name})`, ...switchPaidState(invoices) });
  return steps;
}

const isPaid = (i) => i.checked && i.actualTotal > 0 && i.balanceAmount <= 0.004;
const day = (d) => {
  const x = new Date(d);
  return `${String(x.getUTCDate()).padStart(2, '0')}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${x.getUTCFullYear()}`;
};

function switchPaidState(invoices) {
  const unpaid = invoices.filter((i) => !isPaid(i));
  if (!unpaid.length) {
    let best = null;
    for (const i of invoices) {
      for (const p of i.payments || []) if (p.status === 'APPROVED' && p.approvedAt && (!best || p.approvedAt > best.approvedAt)) best = p;
    }
    return { state: 'done', date: best?.approvedAt || null, by: nameOf(best?.approvedBy), note: '' };
  }
  if (unpaid.every((i) => i.checked && i.credit === 'CREDIT')) {
    const due = unpaid.map((i) => i.creditDate).filter(Boolean).sort((a, b) => new Date(a) - new Date(b))[0];
    return { state: 'credit', date: null, by: '', note: `CREDIT${due ? `: due ${day(due)}` : ''}` };
  }
  const waiting = unpaid.find((i) => !i.checked);
  return {
    state: 'pending', date: null, by: '',
    note: waiting ? `${waiting.invAct} not approved yet` : `${invoices.length - unpaid.length} of ${invoices.length} paid`,
  };
}

