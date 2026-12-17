import mongoose from 'mongoose';
import Port from '../models/Port.js';
import Agent from '../models/Agent.js';
import Vessel from '../models/Vessel.js';
import { allBranchConnections } from './branchModel.js';

/*
 * Port, Agent and Vessel Master used to be kept per branch; now there is one shared list in the main database.
 * This moves anything still in another branch's own lists into the shared ones (matched by port code + type,
 * agent code and vessel code, so nothing is doubled), points that branch's bookings, depots, containers and
 * invoices at the shared records, then renames the branch's old lists to "<name>_old_before_sharing".
 * Safe to run again: a branch with no old lists left is skipped. Runs at start-up and after a restore.
 */

const LEGS = ['inlandFrom', 'portOfLoading', 'transhipment1', 'transhipment2', 'transhipment3', 'portOfDestination', 'inlandTo'];
const oldName = (n) => `${n}_old_before_sharing`;

async function hasCollection(db, name) {
  return (await db.listCollections({ name }, { nameOnly: true }).toArray()).length > 0;
}

/** Copies one old list into the shared one. Returns old id → shared id and how many were added. */
async function moveList(db, collName, Shared, keyOf, prepare = (d) => d) {
  const map = new Map();
  let added = 0;
  if (!(await hasCollection(db, collName))) return { map, added, had: false };
  for (const doc of await db.collection(collName).find().toArray()) {
    const found = await Shared.collection.findOne(keyOf(doc), { projection: { _id: 1 } });
    if (found) {
      map.set(String(doc._id), found._id);
    } else {
      // Keep its own id, so the branch's records that point at it stay right.
      const { __v, ...rest } = prepare(doc);
      await Shared.collection.insertOne(rest);
      map.set(String(doc._id), doc._id);
      added += 1;
    }
  }
  return { map, added, had: true };
}

/** The new id when it changed, else undefined. */
const swap = (map, id) => {
  if (!id) return undefined;
  const to = map.get(String(id));
  return to && String(to) !== String(id) ? to : undefined;
};

/** Sets the changed paths of every record in a collection. fix(doc) returns { path: newValue } or nothing. */
async function rewrite(coll, fix) {
  let n = 0;
  for await (const doc of coll.find()) {
    const set = fix(doc);
    if (set && Object.keys(set).length) {
      await coll.updateOne({ _id: doc._id }, { $set: set });
      n += 1;
    }
  }
  return n;
}

export async function moveBranchMastersToShared(log = console.log) {
  for (const { code, conn } of allBranchConnections()) {
    if (conn === mongoose.connection) continue; // the main database already holds the shared lists
    const db = conn.db;
    const ports = await moveList(db, 'ports', Port, (p) => ({ code: p.code, type: p.type }));
    const agents = await moveList(db, 'agents', Agent, (a) => ({ agentCode: a.agentCode }), (a) => ({
      ...a,
      ports: (a.ports || []).map((id) => ports.map.get(String(id)) || id),
    }));
    const vessels = await moveList(db, 'vessels', Vessel, (v) => ({ vesselCode: v.vesselCode }));
    if (!ports.had && !agents.had && !vessels.had) continue;

    const P = ports.map;
    const A = agents.map;
    const V = vessels.map;
    let fixed = 0;
    fixed += await rewrite(db.collection('depots'), (d) => {
      const to = swap(P, d.location);
      return to ? { location: to } : null;
    });
    fixed += await rewrite(db.collection('bookings'), (b) => {
      const set = {};
      for (const k of LEGS) {
        const place = swap(P, b[k]?.place);
        const agent = swap(A, b[k]?.agent);
        if (place) set[`${k}.place`] = place;
        if (agent) set[`${k}.agent`] = agent;
      }
      const delivery = swap(A, b.deliveryAgent);
      if (delivery) set.deliveryAgent = delivery;
      if ((b.lines || []).some((l) => swap(V, l.vessel))) {
        set.lines = b.lines.map((l) => ({ ...l, vessel: swap(V, l.vessel) || l.vessel }));
      }
      return set;
    });
    fixed += await rewrite(db.collection('containers'), (c) => {
      const to = swap(V, c.sailVessel);
      return to ? { sailVessel: to } : null;
    });
    fixed += await rewrite(db.collection('exportinvoices'), (i) => {
      const to = swap(V, i.vessel);
      return to ? { vessel: to } : null;
    });

    for (const [list, name] of [[ports, 'ports'], [agents, 'agents'], [vessels, 'vessels']]) {
      if (list.had) await db.collection(name).rename(oldName(name), { dropTarget: true });
    }
    log(
      `${code}: Port/Agent/Vessel Master now shared — added ${ports.added} ports, ${agents.added} agents, ${vessels.added} vessels; ` +
        `${fixed} records pointed at the shared lists.`
    );
  }
}
