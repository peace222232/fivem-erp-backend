import { AsyncLocalStorage } from 'node:async_hooks';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Port from '../models/Port.js';
import Agent from '../models/Agent.js';
import Vessel from '../models/Vessel.js';
import { BRANCHES, BRANCH_CODES } from './branches.js';
import { AppError } from '../middleware/asyncHandler.js';

/**
 * Branch data: every business model (Booking, Client, BillOfLading…) is defined once with branchModel()
 * and is used exactly like a normal Mongoose model. Each call goes to the database of the branch the
 * request is working in (set by protect() from the X-Branch header), so one branch can never read or
 * change another branch's records by mistake. Logins (User), Port, Agent and Vessel Master and the backup
 * history are shared: one list for every branch, kept in the main database.
 */
const als = new AsyncLocalStorage();
const schemas = new Map(); // model name -> schema
const connections = new Map(); // branch code -> mongoose connection

/** Runs fn with every branch model pointing at this branch. */
export function runInBranch(code, fn) {
  if (!BRANCHES[code]) throw new AppError(`Unknown branch ${code}`, 400);
  return als.run({ code }, fn);
}

export const currentBranchCode = () => als.getStore()?.code || null;
export const currentBranch = () => BRANCHES[currentBranchCode()] || null;

function mustBranch() {
  const code = currentBranchCode();
  if (!code) throw new AppError('Choose a branch first', 400, 'CHOOSE_BRANCH');
  return code;
}

/** The branch's database connection (Mumbai = the main one). Models are compiled on it the first time. */
export function connectionFor(code) {
  let conn = connections.get(code);
  if (!conn) {
    const base = mongoose.connection;
    if (!base.name) throw new Error('The database is not connected yet');
    const { dbSuffix } = BRANCHES[code];
    conn = dbSuffix ? base.useDb(`${base.name}${dbSuffix}`, { useCache: true }) : base;
    for (const [name, schema] of schemas) if (!conn.models[name]) conn.model(name, schema);
    connections.set(code, conn);
  }
  return conn;
}

/** Every branch's connection, e.g. for backups and starting lists. */
export const allBranchConnections = () => BRANCH_CODES.map((code) => ({ code, conn: connectionFor(code) }));

// "ref: 'User'" (or Port, Agent, Vessel) would look in the branch's own database; point those refs at the shared lists.
const SHARED = { User, Port, Agent, Vessel };
function shareRefs(schema) {
  schema.eachPath((_path, type) => {
    const own = type.options?.ref;
    if (typeof own === 'string' && SHARED[own]) type.options.ref = SHARED[own];
    const inner = type.caster?.options?.ref;
    if (typeof inner === 'string' && SHARED[inner]) type.caster.options.ref = SHARED[inner];
    if (type.schema) shareRefs(type.schema);
  });
}

const WITHOUT_BRANCH = new Set(['schema', 'modelName']);

export function branchModel(name, schema) {
  shareRefs(schema);
  schemas.set(name, schema);
  for (const conn of connections.values()) if (!conn.models[name]) conn.model(name, schema);
  const resolve = () => connectionFor(mustBranch()).model(name);
  return new Proxy(function BranchModel() {}, {
    get(_t, prop) {
      if (WITHOUT_BRANCH.has(prop) && !currentBranchCode()) return prop === 'schema' ? schema : name;
      const M = resolve();
      const v = Reflect.get(M, prop, M);
      return typeof v === 'function' && prop !== 'constructor' ? v.bind(M) : v;
    },
    set(_t, prop, value) {
      resolve()[prop] = value;
      return true;
    },
    has(_t, prop) {
      return prop in resolve();
    },
    construct(_t, args) {
      const M = resolve();
      return new M(...args);
    },
  });
}

/** True when another branch already has a record with this value, e.g. usedElsewhere('BillOfLading', 'blNo', no). */
export async function usedElsewhere(name, field, value) {
  const others = BRANCH_CODES.filter((c) => c !== currentBranchCode());
  const found = await Promise.all(others.map((c) => connectionFor(c).model(name).exists({ [field]: value })));
  return found.some(Boolean);
}

/** Opens every branch's database and builds its indexes (call once after connecting). */
export async function initBranches() {
  for (const { conn } of allBranchConnections()) {
    await Promise.all(Object.values(conn.models).map((M) => M.init()));
  }
}
