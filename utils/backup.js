import mongoose from 'mongoose';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import BackupLog from '../models/BackupLog.js';
import { AppError } from '../middleware/asyncHandler.js';
import { connectionFor } from './branchModel.js';
import { moveBranchMastersToShared } from './sharedMasters.js';
import { prepareContainers } from './containerTrips.js';
import { BRANCH_CODES, BRANCHES, DEFAULT_BRANCH } from './branches.js';
import { driveConfigured, uploadBackup, listBackups, downloadBackup, trashBackup } from './googleDrive.js';

const { EJSON } = mongoose.mongo.BSON;

export const APP_NAME = 'FIVEM ERP';
// Format 1: one database (before branches). Format 2: the main database (Mumbai + logins) in data/, and every
// other branch's database in branches/<code>/ (e.g. branches/DXB/ for Dubai).
const FORMAT = 2;
const READABLE_FORMATS = [1, 2];
const DAY = 24 * 60 * 60 * 1000;
export const KEEP_DAYS = 30;
export const KEEP_MONTHS = 12;
// The backup history itself is never backed up or restored.
const SKIP = new Set(['backuplogs']);

// Only one backup or restore at a time (Render runs a single copy of the server).
let busy = null;
export const isRestoring = () => busy === 'restore';
export const busyWith = () => busy;

const indiaParts = (d) =>
  Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(d)
      .map((p) => [p.type, p.value])
  );
const indiaMonth = (d) => {
  const p = indiaParts(d);
  return `${p.year}-${p.month}`;
};
export function fileNameFor(kind, at = new Date()) {
  const p = indiaParts(at);
  return `FIVEM-backup-${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}${kind === 'nightly' ? '' : `-${kind}`}.zip`;
}

/** Every database in a backup: Mumbai's (the main one, which also holds the logins) and each other branch's. */
const parts = () =>
  BRANCH_CODES.map((code) =>
    code === DEFAULT_BRANCH
      ? { code, prefix: 'data/', db: mongoose.connection.db }
      : { code, prefix: `branches/${code}/`, db: connectionFor(code).db }
  );

async function collectionNames(db = mongoose.connection.db) {
  const list = await db.listCollections({}, { nameOnly: true }).toArray();
  return list.map((c) => c.name).filter((n) => !n.startsWith('system.') && !SKIP.has(n)).sort();
}

/** Every table as one JSON file in a zip, in MongoDB's exact JSON form so dates and ids come back as they were. */
async function makeArchive(kind, user) {
  const files = {};
  const info = {};
  let records = 0;
  for (const { code, prefix, db } of parts()) {
    const names = await collectionNames(db);
    const counts = {};
    for (const name of names) {
      const docs = await db.collection(name).find({}).toArray();
      counts[name] = docs.length;
      records += docs.length;
      files[`${prefix}${name}.json`] = strToU8(EJSON.stringify(docs, { relaxed: false }));
    }
    info[code] = { branch: BRANCHES[code].name, database: db.databaseName, collections: names, counts };
  }
  const main = info[DEFAULT_BRANCH];
  const branches = Object.fromEntries(Object.entries(info).filter(([code]) => code !== DEFAULT_BRANCH));
  const at = new Date();
  files['backup-info.json'] = strToU8(
    JSON.stringify(
      { app: APP_NAME, format: FORMAT, kind, createdAt: at.toISOString(), createdBy: user?.name || 'Nightly backup', database: main.database, collections: main.collections, counts: main.counts, branches },
      null,
      2
    )
  );
  files['README.txt'] = strToU8(
    [
      `${APP_NAME} backup made ${at.toISOString()} (${kind}).`,
      'Each file in the data folder is one table of the Mumbai database (which also holds the logins);',
      'each folder under branches is another branch (DXB = Dubai). Files are in MongoDB Extended JSON.',
      'To put it back, open FIVEM as Admin, go to Backups and press Restore on this copy.',
    ].join('\r\n')
  );
  return { bytes: zipSync(files, { level: 6 }), records, at };
}

/**
 * Which copies to keep: every copy from the last 30 days, plus the first copy of each of the last 12 months.
 * The newest copy is always kept. Returns id -> 'daily' | 'monthly' (missing = goes to Drive's trash).
 */
export function keepPlan(files, now = new Date()) {
  const keep = new Map();
  const sorted = [...files].sort((a, b) => new Date(b.createdTime) - new Date(a.createdTime));
  if (sorted[0]) keep.set(sorted[0].id, 'daily');
  for (const f of sorted) if (now - new Date(f.createdTime) <= KEEP_DAYS * DAY) keep.set(f.id, 'daily');
  const firstOfMonth = new Map(); // month -> earliest file
  for (const f of sorted) firstOfMonth.set(indiaMonth(new Date(f.createdTime)), f); // sorted newest first, so the last one set is the earliest
  [...firstOfMonth.keys()]
    .sort()
    .reverse()
    .slice(0, KEEP_MONTHS)
    .forEach((m) => keep.set(firstOfMonth.get(m).id, 'monthly'));
  return keep;
}

async function removeOld() {
  const files = await listBackups();
  const keep = keepPlan(files);
  let removed = 0;
  for (const f of files) {
    if (keep.has(f.id)) continue;
    await trashBackup(f.id);
    removed += 1;
  }
  return removed;
}

async function backupNow(kind, user) {
  let fileName = '';
  try {
    const { bytes, records, at } = await makeArchive(kind, user);
    fileName = fileNameFor(kind, at);
    const file = await uploadBackup(fileName, bytes, { kind });
    // Clearing old copies must never make a good backup look failed.
    const removedOld = await removeOld().catch((err) => {
      console.error('Could not clear old backups:', err.message);
      return 0;
    });
    await BackupLog.create({ action: 'backup', kind, status: 'ok', fileName, fileId: file.id, size: bytes.length, records, removedOld, by: user?._id || null });
    return { fileName, fileId: file.id, size: bytes.length, records, removedOld };
  } catch (err) {
    await BackupLog.create({ action: 'backup', kind, status: 'failed', fileName, error: String(err.message || err).slice(0, 500), by: user?._id || null }).catch(() => {});
    if (err instanceof AppError) throw err;
    throw new AppError(`Backup failed: ${err.message}`, 500);
  }
}

function claim(what) {
  if (busy) throw new AppError(`A ${busy} is already running. Wait a minute and try again.`, 409);
  busy = what;
}

/** A backup to Google Drive. kind: nightly | manual. */
export async function runBackup(kind, user = null) {
  if (!driveConfigured()) throw new AppError('Google Drive is not set up yet. Follow the backup setup guide.', 503);
  claim('backup');
  try {
    return await backupNow(kind, user);
  } finally {
    busy = null;
  }
}

/** The nightly run skips itself when a nightly backup already worked in the last 20 hours (GitHub sometimes runs late or twice). */
export async function runNightly() {
  const recent = await BackupLog.findOne({ action: 'backup', kind: 'nightly', status: 'ok', createdAt: { $gte: new Date(Date.now() - 20 * 60 * 60 * 1000) } }).lean();
  if (recent) return { skipped: true, fileName: recent.fileName };
  return runBackup('nightly');
}

function readArchive(bytes) {
  let files;
  try {
    files = unzipSync(bytes);
  } catch {
    throw new AppError('This file is not a readable backup zip');
  }
  let info;
  try {
    info = JSON.parse(strFromU8(files['backup-info.json']));
  } catch {
    throw new AppError('This zip is not a FIVEM backup (backup-info.json is missing)');
  }
  if (info.app !== APP_NAME || !READABLE_FORMATS.includes(info.format) || !Array.isArray(info.collections)) {
    throw new AppError('This zip is not a FIVEM backup this version can restore');
  }
  const readTables = (names, prefix, where) => {
    if (!Array.isArray(names)) throw new AppError(`The backup's list of ${where} tables is damaged`);
    const tables = {};
    for (const name of names) {
      if (typeof name !== 'string' || !/^[\w.-]{1,100}$/.test(name) || name.startsWith('system.') || SKIP.has(name)) {
        throw new AppError(`The backup has a table this app will not restore (${String(name).slice(0, 100)})`);
      }
      const raw = files[`${prefix}${name}.json`];
      if (!raw) throw new AppError(`The backup is incomplete: the ${where} ${name} table is missing`);
      let docs;
      try {
        docs = EJSON.parse(strFromU8(raw), { relaxed: false });
      } catch {
        throw new AppError(`The ${where} ${name} table in the backup is damaged`);
      }
      if (!Array.isArray(docs)) throw new AppError(`The ${where} ${name} table in the backup is damaged`);
      tables[name] = docs;
    }
    return tables;
  };
  // byBranch: code -> tables. A format 1 copy was made before Dubai existed, so Dubai is empty in it.
  const byBranch = { [DEFAULT_BRANCH]: readTables(info.collections, 'data/', BRANCHES[DEFAULT_BRANCH].name) };
  const listed = info.format >= 2 && info.branches && typeof info.branches === 'object' ? info.branches : {};
  for (const code of BRANCH_CODES) {
    if (code === DEFAULT_BRANCH) continue;
    byBranch[code] = listed[code] ? readTables(listed[code].collections, `branches/${code}/`, BRANCHES[code].name) : {};
  }
  const tables = byBranch[DEFAULT_BRANCH];
  // Restoring a copy with no working Admin would lock everyone out of these screens.
  if (!(tables.users || []).some((u) => u.role === 'Admin' && u.isActive !== false)) {
    throw new AppError('This backup has no active Admin login, so it cannot be restored');
  }
  return { info, byBranch };
}

/**
 * Puts the whole database back to the chosen copy.
 * Order: read and check the whole copy first, then take a "before-restore" backup (stop if that fails), then replace the tables.
 */
export async function runRestore(fileId, user) {
  if (!driveConfigured()) throw new AppError('Google Drive is not set up yet. Follow the backup setup guide.', 503);
  claim('restore');
  let fileName = '';
  try {
    const file = await downloadBackup(fileId);
    fileName = file.name;
    const { info, byBranch } = readArchive(file.bytes);

    const safety = await backupNow('before-restore', user);

    let records = 0;
    for (const { code, db } of parts()) {
      const tables = byBranch[code] || {};
      // Tables that did not exist at backup time are emptied, so everything matches that moment.
      for (const name of await collectionNames(db)) if (!tables[name]) await db.collection(name).deleteMany({});
      for (const [name, docs] of Object.entries(tables)) {
        const col = db.collection(name);
        await col.deleteMany({});
        for (let i = 0; i < docs.length; i += 500) await col.insertMany(docs.slice(i, i + 500), { ordered: true });
        records += docs.length;
      }
    }
    // A copy made before Port/Agent/Vessel Master were shared brings back a branch's own lists: share them again.
    await moveBranchMastersToShared();
    await prepareContainers();
    await BackupLog.create({ action: 'restore', status: 'ok', fileName, fileId, records, by: user._id });
    return { fileName, backupTime: info.createdAt, records, safetyCopy: safety.fileName };
  } catch (err) {
    await BackupLog.create({ action: 'restore', status: 'failed', fileName, fileId: String(fileId).slice(0, 200), error: String(err.message || err).slice(0, 500), by: user._id }).catch(() => {});
    if (err instanceof AppError) throw err;
    throw new AppError(`Restore stopped: ${err.message}. The copy made just before the restore ("before-restore") has the data as it was.`, 500);
  } finally {
    busy = null;
  }
}

/** For the Admin dashboard notice and the Backups page. */
export async function backupStatus() {
  const configured = driveConfigured();
  const [lastOk, lastNightly] = await Promise.all([
    BackupLog.findOne({ action: 'backup', status: 'ok' }).sort({ createdAt: -1 }).lean(),
    BackupLog.findOne({ action: 'backup', kind: 'nightly' }).sort({ createdAt: -1 }).lean(),
  ]);
  let alert = null;
  if (!configured) alert = { level: 'setup' };
  else if (lastNightly?.status === 'failed' && (!lastOk || lastOk.createdAt < lastNightly.createdAt)) alert = { level: 'failed', at: lastNightly.createdAt, error: lastNightly.error };
  else if (!lastOk) alert = { level: 'none' };
  else if (Date.now() - lastOk.createdAt > 2 * DAY) alert = { level: 'old', at: lastOk.createdAt };
  return {
    configured,
    busy,
    lastOk: lastOk ? { at: lastOk.createdAt, fileName: lastOk.fileName, kind: lastOk.kind } : null,
    alert,
  };
}
