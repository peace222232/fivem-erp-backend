import mongoose from 'mongoose';
import Vessel from '../models/Vessel.js';
import Port from '../models/Port.js';
import Agent from '../models/Agent.js';
import Carrier from '../models/Carrier.js';
import Transhipment, { TS_LEGS } from '../models/Transhipment.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { fmtDay } from '../utils/dates.js';
import { BRANCHES, BRANCH_CODES } from '../utils/branches.js';
import { currentBranch, runInBranch } from '../utils/branchModel.js';
import { pickDate } from './portInController.js';
import { tsCandidates, tsKey, parseKey, routeOf } from '../utils/transhipment.js';
import { finalSwitchBlsHolding, fillSwitchBlsAfterSailing } from '../utils/switchBl.js';

// Transhipment → T/S Vessel Arrived and T/S Vessel Sailing, for containers of any branch's bookings whose
// T/S port belongs to this branch. Records are kept here (Transhipment); the booking's branch is never changed.

const COLLATION = { locale: 'en', strength: 2 };

function pickVoyage(q) {
  if (!mongoose.isValidObjectId(q.vessel)) throw new AppError('Choose a vessel');
  const voyage = String(q.voyage || '').trim();
  if (!voyage) throw new AppError('Choose a voyage');
  return { vessel: String(q.vessel), voyage };
}

function pickKeys(list, label) {
  if (!Array.isArray(list) || !list.length) throw new AppError(`Choose at least one container to ${label}`);
  if (list.length > 500) throw new AppError('Too many containers at once (500 at most)');
  const keys = [...new Set(list.map(String))];
  if (!keys.every(parseKey)) throw new AppError('A chosen container is not valid');
  return keys;
}

const keyOf = (r) => tsKey(r.fromBranch, r.container, r.leg);
const fromName = (code) => BRANCHES[code]?.name || code;

/** Vessel names for a list of { vessel } groups, sorted by name, each with its voyages. */
async function withVesselNames(groups) {
  const vessels = await Vessel.find({ _id: { $in: [...new Set(groups.map((g) => g.vessel))].filter(mongoose.isValidObjectId) } })
    .select('vesselName vesselCode')
    .sort({ vesselName: 1 })
    .lean();
  return vessels.map((v) => ({
    ...v,
    voyages: groups
      .filter((g) => g.vessel === String(v._id))
      .map(({ vessel, ...g }) => g)
      .sort((a, b) => a.voyage.localeCompare(b.voyage)),
  }));
}

/** This branch's records, keyed like the candidates. */
async function ownRecords(filter = {}) {
  const recs = await Transhipment.find(filter)
    .populate([
      { path: 'arrivedBy', select: 'name' },
      { path: 'sailedBy', select: 'name' },
      { path: 'nextVessel', select: 'vesselName' },
      { path: 'pod', select: 'code name' },
      { path: 'tsPort', select: 'code name' },
      { path: 'operator', select: 'name carrierCode' },
      { path: 'destAgent', select: 'agentName agentCode' },
    ])
    .lean();
  return new Map(recs.map((r) => [keyOf(r), r]));
}

/** A row for the screens: the candidate (route, BL…) with this branch's record on top. */
function row(c, r) {
  return {
    _id: c?._id || keyOf(r),
    from: c?.from || r.fromBranch,
    fromName: fromName(c?.from || r.fromBranch),
    containerNo: c?.containerNo || r.containerNo,
    size: c?.size || r.size,
    containerType: c?.containerType || r.containerType,
    booking: c?.booking || String(r.booking),
    bookingNo: c?.bookingNo || r.bookingNo,
    blNo: c?.blNo || '',
    tsPort: c?.tsPort?.name || r?.tsPort?.name || '',
    nextPort: c?.nextPort || null,
    fpod: c?.fpod || '',
    readyDate: c?.readyDate || null,
    arrivedDate: r?.arrivedDate || null,
    arrivedBy: r?.arrivedBy || null,
    sailedDate: r?.sailedDate || null,
    sailedBy: r?.sailedBy || null,
    nextVessel: r?.nextVessel?.vesselName || '',
    nextVoyage: r?.nextVoyage || '',
    pod: r?.pod?.name || '',
    operator: r?.operator?.name || '',
    destAgent: r?.destAgent?.agentName || '',
  };
}

// ---------- T/S Vessel Arrived ----------

/** GET /api/transhipment/arrived/vessels: vessels bringing containers to tranship here, with counts. */
export const arrivedVessels = asyncHandler(async (_req, res) => {
  const cands = (await tsCandidates(currentBranch())).filter((c) => c.arr?.vessel && c.arr.voyage);
  const recs = await ownRecords({ container: { $in: cands.map((c) => c.container) } });
  const groups = new Map();
  for (const c of cands) {
    const r = recs.get(c._id);
    const vessel = r ? String(r.arrVessel) : c.arr.vessel;
    const voyage = r ? r.arrVoyage : c.arr.voyage;
    const k = `${vessel}|${voyage}`;
    const g = groups.get(k) || { vessel, voyage, waiting: 0, arrived: 0 };
    if (r) g.arrived += 1;
    else g.waiting += 1;
    groups.set(k, g);
  }
  res.json({ data: await withVesselNames([...groups.values()]) });
});

/** GET /api/transhipment/arrived?vessel=&voyage=: route, containers due (not arrived) and arrived. */
export const arrivedLists = asyncHandler(async (req, res) => {
  const { vessel, voyage } = pickVoyage(req.query);
  const cands = await tsCandidates(currentBranch());
  const recs = await ownRecords({ arrVessel: vessel, arrVoyage: voyage });
  const allRecs = await ownRecords({ container: { $in: cands.map((c) => c.container) } });
  const byKey = new Map(cands.map((c) => [c._id, c]));
  const due = cands.filter((c) => !allRecs.has(c._id) && c.arr?.vessel === vessel && c.arr.voyage === voyage);
  const arrived = [...recs.values()].map((r) => row(byKey.get(keyOf(r)), r));
  const onVoyage = [...due, ...[...recs.keys()].map((k) => byKey.get(k)).filter(Boolean)];
  res.json({
    route: routeOf(onVoyage),
    bookings: [...new Set(onVoyage.map((c) => `${c.bookingNo} (${fromName(c.from)})`))],
    due: due.map((c) => row(c, null)).sort((a, b) => a.containerNo.localeCompare(b.containerNo)),
    arrived: arrived.sort((a, b) => new Date(b.arrivedDate) - new Date(a.arrivedDate) || a.containerNo.localeCompare(b.containerNo)),
  });
});

/** POST /api/transhipment/arrived  { vessel, voyage, containers: [key], arrivedDate } */
export const markArrived = asyncHandler(async (req, res) => {
  const { vessel, voyage } = pickVoyage(req.body);
  const keys = pickKeys(req.body.containers, 'mark as arrived');
  const arrivedDate = pickDate(req.body.arrivedDate, 'T/S Arrived Date');
  const cands = new Map((await tsCandidates(currentBranch())).map((c) => [c._id, c]));
  const recs = await ownRecords({ container: { $in: keys.map((k) => parseKey(k).container) } });
  const problems = [];
  const docs = [];
  for (const k of keys) {
    const c = cands.get(k);
    if (!c) {
      problems.push(`A chosen container is no longer due to tranship here`);
      continue;
    }
    if (recs.has(k)) problems.push(`${c.containerNo} already arrived (${fmtDay(recs.get(k).arrivedDate)})`);
    else if (c.arr?.vessel !== vessel || c.arr.voyage !== voyage) problems.push(`${c.containerNo} is not coming on this vessel and voyage`);
    else if (c.readyDate && arrivedDate < new Date(new Date(c.readyDate).toISOString().slice(0, 10))) {
      problems.push(`${c.containerNo} sailed on ${fmtDay(c.readyDate)}, so T/S Arrived Date cannot be earlier`);
    } else {
      docs.push({
        fromBranch: c.from, container: c.container, containerNo: c.containerNo, size: c.size, containerType: c.containerType,
        booking: c.booking, bookingNo: c.bookingNo, leg: c.leg, tsPort: c.tsPort._id,
        arrVessel: vessel, arrVoyage: voyage, arrivedDate, arrivedBy: req.user._id,
      });
    }
  }
  if (problems.length) throw new AppError(`${problems.join('. ')}. Press Refresh and try again.`, 409, problems);
  try {
    await Transhipment.insertMany(docs, { ordered: true });
  } catch (err) {
    if (err?.code === 11000) throw new AppError('Some of these containers were just marked as arrived. Press Refresh.', 409);
    throw err;
  }
  res.json({ message: `${docs.length} container(s) arrived on ${fmtDay(arrivedDate)}` });
});

/** POST /api/transhipment/arrived/undo (Admin)  { containers: [key] }: only while not sailed onwards. */
export const undoArrived = asyncHandler(async (req, res) => {
  const keys = pickKeys(req.body.containers, 'undo');
  const recs = await ownRecords({ container: { $in: keys.map((k) => parseKey(k).container) } });
  const found = keys.map((k) => recs.get(k)).filter(Boolean);
  if (!found.length) throw new AppError('None of the chosen containers have arrived. Press Refresh.', 409);
  const sailed = found.filter((r) => r.sailedDate);
  if (sailed.length) {
    throw new AppError(
      `T/S arrival cannot be undone after the container sailed onwards: ${sailed.map((r) => r.containerNo).join(', ')}. Undo T/S Vessel Sailing first.`,
      409
    );
  }
  const switchHeld = await finalSwitchBlsHolding(found);
  if (switchHeld.length) {
    throw new AppError(`T/S arrival cannot be undone while the switch BL is RFS or SOB: ${switchHeld.join('; ')}. Make the switch BL DRAFT first.`, 409);
  }
  const { deletedCount } = await Transhipment.deleteMany({ _id: { $in: found.map((r) => r._id) }, sailedDate: null });
  res.json({ message: `T/S arrival undone for ${deletedCount} container(s)` });
});

// ---------- T/S Vessel Sailing ----------

/** GET /api/transhipment/sailing/vessels: the vessels containers arrived on here, with counts. */
export const sailingVessels = asyncHandler(async (_req, res) => {
  const recs = await Transhipment.find().select('arrVessel arrVoyage sailedDate').lean();
  const groups = new Map();
  for (const r of recs) {
    const k = `${r.arrVessel}|${r.arrVoyage}`;
    const g = groups.get(k) || { vessel: String(r.arrVessel), voyage: r.arrVoyage, waiting: 0, sailed: 0 };
    if (r.sailedDate) g.sailed += 1;
    else g.waiting += 1;
    groups.set(k, g);
  }
  res.json({ data: await withVesselNames([...groups.values()]) });
});

/** GET /api/transhipment/sailing?vessel=&voyage=: arrived and waiting, and sailed onwards. */
export const sailingLists = asyncHandler(async (req, res) => {
  const { vessel, voyage } = pickVoyage(req.query);
  const recs = await ownRecords({ arrVessel: vessel, arrVoyage: voyage });
  const cands = new Map((await tsCandidates(currentBranch())).map((c) => [c._id, c]));
  const rows = [...recs.values()].map((r) => row(cands.get(keyOf(r)), r));
  const waiting = rows.filter((r) => !r.sailedDate).sort((a, b) => a.containerNo.localeCompare(b.containerNo));
  const sailed = rows.filter((r) => r.sailedDate).sort((a, b) => new Date(b.sailedDate) - new Date(a.sailedDate) || a.containerNo.localeCompare(b.containerNo));
  // The next port most of the waiting containers go to, to fill in POD.
  const next = new Map();
  for (const r of waiting) if (r.nextPort) next.set(r.nextPort._id, { ...r.nextPort, n: (next.get(r.nextPort._id)?.n || 0) + 1 });
  const suggestPod = [...next.values()].sort((a, b) => b.n - a.n)[0] || null;
  const onVoyage = [...recs.keys()].map((k) => cands.get(k)).filter(Boolean);
  res.json({
    route: routeOf(onVoyage),
    bookings: [...new Set(rows.map((r) => `${r.bookingNo} (${r.fromName})`))],
    waiting,
    sailed,
    suggestPod: suggestPod && { _id: suggestPod._id, code: suggestPod.code, name: suggestPod.name },
  });
});

/** GET /api/transhipment/options: next vessel, vessel operator, destination agent and POD lists. */
export const sailingOptions = asyncHandler(async (_req, res) => {
  const [vessels, carriers, agents, ports] = await Promise.all([
    Vessel.find().select('vesselCode vesselName').sort({ vesselName: 1 }).collation(COLLATION).lean(),
    Carrier.find().select('carrierCode name').sort({ name: 1 }).collation(COLLATION).lean(),
    Agent.find().select('agentCode agentName').sort({ agentName: 1 }).collation(COLLATION).lean(),
    Port.find().select('code name type').sort({ name: 1 }).collation(COLLATION).lean(),
  ]);
  res.json({ vessels, carriers, agents, ports });
});

const optionalId = (v, label) => {
  if (v === undefined || v === null || v === '') return null;
  if (!mongoose.isValidObjectId(v)) throw new AppError(`Choose a valid ${label}`);
  return String(v);
};

/** POST /api/transhipment/sailing  { vessel, voyage, containers: [key], nextVessel, nextVoyage, operator, destAgent, pod, loadDate } */
export const markSailed = asyncHandler(async (req, res) => {
  const { vessel, voyage } = pickVoyage(req.body);
  const keys = pickKeys(req.body.containers, 'mark as sailed');
  const loadDate = pickDate(req.body.loadDate, 'Loading Date');
  const nextVessel = optionalId(req.body.nextVessel, 'next vessel');
  if (!nextVessel) throw new AppError('Next Vessel is required');
  const nextVoyage = String(req.body.nextVoyage || '').trim().toUpperCase().slice(0, 30);
  if (!nextVoyage) throw new AppError('Next Voyage is required');
  const pod = optionalId(req.body.pod, 'POD');
  if (!pod) throw new AppError('POD is required');
  const operator = optionalId(req.body.operator, 'vessel operator');
  const destAgent = optionalId(req.body.destAgent, 'destination agent');
  const [v, p, o, a] = await Promise.all([
    Vessel.exists({ _id: nextVessel }),
    Port.exists({ _id: pod }),
    operator ? Carrier.exists({ _id: operator }) : true,
    destAgent ? Agent.exists({ _id: destAgent }) : true,
  ]);
  if (!v) throw new AppError('The next vessel is not in Vessel Master');
  if (!p) throw new AppError('The POD is not in Port Master');
  if (!o) throw new AppError('The vessel operator is not in Carrier Master');
  if (!a) throw new AppError('The destination agent is not in Agent Master');
  if (nextVessel === vessel && nextVoyage === voyage.toUpperCase()) throw new AppError('The next vessel and voyage must differ from the one they arrived on');

  const recs = await ownRecords({ container: { $in: keys.map((k) => parseKey(k).container) } });
  const problems = [];
  const ids = [];
  for (const k of keys) {
    const r = recs.get(k);
    if (!r) problems.push('A chosen container has not arrived here (do T/S Vessel Arrived first)');
    else if (r.sailedDate) problems.push(`${r.containerNo} already sailed onwards (${fmtDay(r.sailedDate)})`);
    else if (String(r.arrVessel) !== vessel || r.arrVoyage !== voyage) problems.push(`${r.containerNo} did not arrive on this vessel and voyage`);
    else if (loadDate < r.arrivedDate) problems.push(`${r.containerNo} arrived on ${fmtDay(r.arrivedDate)}, so Loading Date cannot be earlier`);
    else ids.push(r._id);
  }
  if (problems.length) throw new AppError(`${problems.join('. ')}. Press Refresh and try again.`, 409, problems);
  const { modifiedCount } = await Transhipment.updateMany(
    { _id: { $in: ids }, sailedDate: null },
    { $set: { sailedDate: loadDate, sailedBy: req.user._id, nextVessel, nextVoyage, operator, destAgent, pod } }
  );
  // Switch BLs of these containers get the next vessel, voyage and POD in their empty boxes.
  await fillSwitchBlsAfterSailing(keys.map((k) => recs.get(k)).filter(Boolean));
  res.json({ message: `${modifiedCount} container(s) sailed onwards on ${fmtDay(loadDate)}` });
});

/** POST /api/transhipment/sailing/undo (Admin)  { containers: [key] }: back to "arrived, waiting". */
export const undoSailed = asyncHandler(async (req, res) => {
  const keys = pickKeys(req.body.containers, 'undo');
  const recs = await ownRecords({ container: { $in: keys.map((k) => parseKey(k).container) } });
  const found = keys.map((k) => recs.get(k)).filter((r) => r?.sailedDate);
  if (!found.length) throw new AppError('None of the chosen containers have sailed onwards. Press Refresh.', 409);
  const switchHeld = await finalSwitchBlsHolding(found);
  if (switchHeld.length) {
    throw new AppError(`T/S sailing cannot be undone while the switch BL is RFS or SOB: ${switchHeld.join('; ')}. Make the switch BL DRAFT first.`, 409);
  }
  // Not once it arrived at a later T/S port (in any branch).
  const blocked = [];
  for (const code of BRANCH_CODES) {
    for (const r of found) {
      const later = TS_LEGS.slice(TS_LEGS.indexOf(r.leg) + 1);
      if (!later.length) continue;
      const hit = await runInBranch(code, () => Transhipment.exists({ fromBranch: r.fromBranch, container: r.container, leg: { $in: later } }));
      if (hit) blocked.push(`${r.containerNo} (arrived at the next T/S port, ${BRANCHES[code].name})`);
    }
  }
  if (blocked.length) throw new AppError(`T/S sailing cannot be undone: ${blocked.join(', ')}. Undo that T/S arrival first.`, 409);
  const { modifiedCount } = await Transhipment.updateMany(
    { _id: { $in: found.map((r) => r._id) } },
    { $set: { sailedDate: null, sailedBy: null, nextVessel: null, nextVoyage: '', operator: null, destAgent: null, pod: null } }
  );
  res.json({ message: `T/S sailing undone for ${modifiedCount} container(s)` });
});
