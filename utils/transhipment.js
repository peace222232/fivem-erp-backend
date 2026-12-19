import Port from '../models/Port.js';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import BillOfLading from '../models/BillOfLading.js';
import Transhipment, { TS_LEGS } from '../models/Transhipment.js';
import { BRANCHES, BRANCH_CODES } from './branches.js';
import { currentBranchCode, runInBranch } from './branchModel.js';

// Transhipment: a booking of any branch whose T/S 1, 2 or 3 port belongs to a branch is handled by that branch
// (Mumbai: its import ports, e.g. Nhava Sheva; Dubai: every UAE port), the same ports each branch imports at.

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Port Master filter for the ports a branch owns, or null. */
export function ownPortFilter(b) {
  const or = [];
  if (b.importPorts?.length) or.push({ code: { $in: b.importPorts } });
  if (b.importCountry) or.push({ code: { $regex: `^${escapeRegex(b.importCountry)}` } });
  return or.length ? { $or: or } : null;
}

/** The ids of the ports a branch owns. */
export async function ownPortIds(b) {
  const filter = ownPortFilter(b);
  if (!filter) return [];
  return (await Port.find(filter).select('_id').lean()).map((p) => p._id);
}

/** The branch codes owning a port (usually one). */
export async function portOwners(portId) {
  const out = [];
  for (const code of BRANCH_CODES) {
    const filter = ownPortFilter(BRANCHES[code]);
    if (filter && (await Port.exists({ _id: portId, ...filter }))) out.push(code);
  }
  return out;
}

/** "MUM:<container id>:transhipment1": one container trip at one T/S port, as the screens tick it. */
export const tsKey = (from, container, leg) => `${from}:${container}:${leg}`;
const KEY_RE = /^([A-Z]{2,5}):([0-9a-f]{24}):(transhipment[123])$/;
export function parseKey(k) {
  const m = KEY_RE.exec(String(k || ''));
  if (!m || !BRANCHES[m[1]]) return null;
  return { from: m[1], container: m[2], leg: m[3] };
}

const ROUTE = [
  ['icdFrom', 'inlandFrom'],
  ['pol', 'portOfLoading'],
  ['ts1', 'transhipment1'],
  ['ts2', 'transhipment2'],
  ['ts3', 'transhipment3'],
  ['fpod', 'portOfDestination'],
  ['icdTo', 'inlandTo'],
];
const placeName = (p) => (p ? `${p.name} (${p.code})` : '');
const idOf = (v) => (v && typeof v === 'object' && v._id ? v._id : v);

/** Each route box: the place, or every different place joined with " / " when the bookings differ. */
export function routeOf(items) {
  return Object.fromEntries(
    ROUTE.map(([key]) => [key, [...new Set(items.map((i) => i.route?.[key]).filter(Boolean))].join(' / ')])
  );
}

/**
 * Every container trip (of any branch) that is due to tranship at one of `here`'s ports, with what is known
 * about how it gets there: `arr` = the vessel and voyage it arrives on and `readyDate` (the day it left the
 * port before). For the first T/S port that is the Export → Vessel Sailing of its booking; for a later one,
 * the T/S Vessel Sailing at the T/S port before it. A trip that has not left that port yet has `arr` null.
 */
export async function tsCandidates(here) {
  const mine = await ownPortIds(here);
  if (!mine.length) return [];
  const mineSet = new Set(mine.map(String));
  const out = [];
  for (const from of BRANCH_CODES) {
    const rows = await runInBranch(from, async () => {
      const bookings = await Booking.find({
        status: { $ne: 'Cancelled' },
        $or: TS_LEGS.map((l) => ({ [`${l}.place`]: { $in: mine } })),
      })
        .select(`bookingNo ${ROUTE.map(([, l]) => `${l}.place`).join(' ')}`)
        .populate(ROUTE.map(([, l]) => ({ path: `${l}.place`, select: 'code name' })))
        .lean();
      if (!bookings.length) return [];
      const containers = await Container.find({ booking: { $in: bookings.map((b) => b._id) }, status: 'Depot Out', sailDate: { $ne: null } })
        .select('containerNo size containerType booking sailDate sailVessel sailVoyage')
        .lean();
      const bls = containers.length
        ? await BillOfLading.find({ 'containers.container': { $in: containers.map((c) => c._id) } }).select('blNo containers.container').lean()
        : [];
      const blOf = new Map();
      for (const bl of bls) for (const c of bl.containers || []) blOf.set(String(c.container), bl.blNo);
      const byId = new Map(bookings.map((b) => [String(b._id), b]));
      const list = [];
      for (const c of containers) {
        const b = byId.get(String(c.booking));
        const route = Object.fromEntries(ROUTE.map(([key, l]) => [key, placeName(b[l]?.place)]));
        TS_LEGS.forEach((leg, i) => {
          const port = b[leg]?.place;
          if (!port || !mineSet.has(String(port._id))) return;
          const prevLeg = TS_LEGS.slice(0, i).reverse().find((l) => b[l]?.place) || null;
          const later = TS_LEGS.slice(i + 1).find((l) => b[l]?.place);
          const nextPort = (later ? b[later].place : b.portOfDestination?.place) || null;
          list.push({
            _id: tsKey(from, c._id, leg),
            from,
            container: String(c._id),
            containerNo: c.containerNo,
            size: c.size,
            containerType: c.containerType,
            booking: String(b._id),
            bookingNo: b.bookingNo,
            blNo: blOf.get(String(c._id)) || '',
            leg,
            tsPort: { _id: String(port._id), code: port.code, name: port.name },
            nextPort: nextPort ? { _id: String(nextPort._id), code: nextPort.code, name: nextPort.name } : null,
            fpod: b.portOfDestination?.place?.name || '',
            route,
            prevLeg,
            arr: prevLeg ? null : { vessel: String(c.sailVessel || ''), voyage: c.sailVoyage || '' },
            readyDate: prevLeg ? null : c.sailDate,
          });
        });
      }
      return list;
    });
    out.push(...rows);
  }

  // A later T/S port: the trip arrives on the vessel it was loaded on at the T/S port before.
  const needPrev = out.filter((c) => c.prevLeg);
  if (needPrev.length) {
    const prevOf = new Map();
    for (const code of BRANCH_CODES) {
      const recs = await runInBranch(code, () =>
        Transhipment.find({ container: { $in: needPrev.map((c) => c.container) }, sailedDate: { $ne: null } })
          .select('fromBranch container leg nextVessel nextVoyage sailedDate')
          .lean()
      );
      for (const r of recs) prevOf.set(tsKey(r.fromBranch, r.container, r.leg), r);
    }
    for (const c of needPrev) {
      const p = prevOf.get(tsKey(c.from, c.container, c.prevLeg));
      if (p) {
        c.arr = { vessel: String(p.nextVessel || ''), voyage: p.nextVoyage || '' };
        c.readyDate = p.sailedDate;
      }
    }
  }
  return out;
}

/**
 * For the branch that sailed them (Export → Vessel Sailing): its containers already recorded as arrived at a
 * T/S port in any branch, as "CONTNO (T/S Arrived at JEBEL ALI, Dubai)".
 */
export async function tsArrivedHolding(containerIds) {
  const from = currentBranchCode();
  const ids = containerIds.map(String);
  const found = [];
  for (const code of BRANCH_CODES) {
    const recs = await runInBranch(code, () =>
      Transhipment.find({ fromBranch: from, container: { $in: ids } }).select('containerNo tsPort').populate('tsPort', 'name').lean()
    );
    for (const r of recs) found.push(`${r.containerNo} (T/S Arrived at ${r.tsPort?.name || 'T/S port'}, ${BRANCHES[code].name})`);
  }
  return found;
}

const nameOf = (u) => (u && typeof u === 'object' ? u.name || '' : '');
function latest(items) {
  let best = null;
  for (const it of items) if (it.date && (!best || new Date(it.date) > new Date(best.date))) best = it;
  return best ? { date: best.date, by: best.by || '' } : { date: null, by: '' };
}

/**
 * Booking 360: for each T/S port of the booking that one of our branches owns, two steps,
 * "T/S Arrived (port)" and "T/S Sailed (port)", read from that branch. Runs in the booking's branch.
 */
export async function tsStepsFor(booking, containers, total) {
  const from = currentBranchCode();
  const steps = [];
  if (!from) return steps;
  const ids = containers.map((c) => String(c._id));
  for (const leg of TS_LEGS) {
    const portId = idOf(booking[leg]?.place);
    if (!portId) continue;
    const port = await Port.findById(portId).select('code name').lean();
    if (!port) continue;
    const owners = await portOwners(port._id);
    if (!owners.length) continue; // a port none of our branches works at: nothing to show
    let recs = [];
    let error = '';
    for (const code of owners) {
      try {
        recs.push(
          ...(await runInBranch(code, () =>
            Transhipment.find({ fromBranch: from, container: { $in: ids }, leg })
              .select('arrivedDate arrivedBy sailedDate sailedBy')
              .populate([{ path: 'arrivedBy', select: 'name' }, { path: 'sailedBy', select: 'name' }])
              .lean()
          ))
        );
      } catch {
        error = `Could not read ${BRANCHES[code].name}'s transhipment records`;
      }
    }
    recs = recs.filter((r) => r.arrivedDate);
    const at = port.name;
    const step = (key, label, items, what) => {
      const done = total > 0 && items.length >= total;
      return {
        key: `${key}-${leg}`,
        label: `${label} (${at})`,
        state: done ? 'done' : 'pending',
        ...(done ? latest(items) : { date: null, by: '' }),
        note: error || (done ? '' : `${items.length} of ${total} ${what}`),
      };
    };
    steps.push(step('tsArrived', 'T/S Arrived', recs.map((r) => ({ date: r.arrivedDate, by: nameOf(r.arrivedBy) })), 'arrived'));
    const sailed = recs.filter((r) => r.sailedDate);
    steps.push(step('tsSailed', 'T/S Sailed', sailed.map((r) => ({ date: r.sailedDate, by: nameOf(r.sailedBy) })), 'sailed onwards'));
  }
  return steps;
}
