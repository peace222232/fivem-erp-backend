import crypto from 'crypto';
import BackupLog from '../models/BackupLog.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { driveConfigured, listBackups, downloadBackup, FOLDER_NAME } from '../utils/googleDrive.js';
import { runBackup, runNightly, runRestore, backupStatus, keepPlan, KEEP_DAYS, KEEP_MONTHS } from '../utils/backup.js';

/** GET /api/backups/status — for the dashboard notice (Admin). */
export const getBackupStatus = asyncHandler(async (_req, res) => {
  res.json(await backupStatus());
});

/** GET /api/backups — the copies in Google Drive and the recent history (Admin). */
export const listBackupPage = asyncHandler(async (_req, res) => {
  const history = await BackupLog.find().sort({ createdAt: -1 }).limit(40).populate('by', 'name').lean();
  let files = [];
  let driveError = '';
  if (driveConfigured()) {
    try {
      const list = await listBackups();
      const keep = keepPlan(list);
      files = list.map((f) => ({
        id: f.id,
        name: f.name,
        size: Number(f.size) || 0,
        createdAt: f.createdTime,
        kind: f.appProperties?.kind || '',
        keptAs: keep.get(f.id) || '',
      }));
    } catch (err) {
      driveError = err.message;
    }
  }
  res.json({ ...(await backupStatus()), folder: FOLDER_NAME, keepDays: KEEP_DAYS, keepMonths: KEEP_MONTHS, files, driveError, history });
});

/** POST /api/backups — Back up now (Admin). */
export const backupNow = asyncHandler(async (req, res) => {
  const r = await runBackup('manual', req.user);
  res.status(201).json(r);
});

/** GET /api/backups/:id/download — the zip itself (Admin). */
export const downloadBackupFile = asyncHandler(async (req, res) => {
  const { name, bytes } = await downloadBackup(req.params.id);
  res.set({
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"`,
    'Content-Length': String(bytes.length),
  });
  res.end(Buffer.from(bytes));
});

/** POST /api/backups/:id/restore { confirm: 'RESTORE' } — puts the whole database back to this copy (Admin). */
export const restoreBackup = asyncHandler(async (req, res) => {
  if (req.body?.confirm !== 'RESTORE') throw new AppError('Type RESTORE in capitals to confirm');
  res.json(await runRestore(req.params.id, req.user));
});

const sameKey = (given, wanted) => {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(wanted)).digest();
  return crypto.timingSafeEqual(a, b);
};

/**
 * POST /api/backups/nightly — called by the nightly GitHub job with the X-Backup-Key header (no login).
 * Its answer shows in GitHub's run log, which is public while the repo is public: keep it to the file name.
 */
export const nightlyBackup = asyncHandler(async (req, res) => {
  const wanted = process.env.BACKUP_KEY || '';
  if (wanted.length < 32) return res.status(503).json({ message: 'The backup key is not set on the server' });
  if (!sameKey(req.get('x-backup-key') || '', wanted)) return res.status(401).json({ message: 'Wrong backup key' });
  try {
    const r = await runNightly();
    res.json({ message: r.skipped ? `Already backed up tonight: ${r.fileName}` : `Backup done: ${r.fileName}` });
  } catch (err) {
    res.status(err.statusCode && err.statusCode < 600 ? err.statusCode : 500).json({ message: 'Backup failed. Open Backups in FIVEM to see why.' });
  }
});
