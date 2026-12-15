import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { protect, authorize } from '../middleware/auth.js';
import { getBackupStatus, listBackupPage, backupNow, downloadBackupFile, restoreBackup, nightlyBackup } from '../controllers/backupController.js';

const router = Router();

// The nightly job has no login, only the backup key; a few tries an hour is plenty.
const nightlyLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { message: 'Too many backup calls, try later' } });
router.post('/nightly', nightlyLimiter, nightlyBackup);

router.use(protect, authorize('Admin'));
router.get('/status', getBackupStatus);
router.route('/').get(listBackupPage).post(backupNow);
router.get('/:id/download', downloadBackupFile);
router.post('/:id/restore', restoreBackup);

export default router;
