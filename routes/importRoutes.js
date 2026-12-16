import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import { importBlOptions, listImportBls, getImportBl } from '../controllers/importBlController.js';

// Import: view only for now. Everyone who may enter the branch can see the BLs arriving there.
const router = Router();
router.use(protect);

router.get('/bl/options', importBlOptions);
router.get('/bl', listImportBls);
router.get('/bl/:from/:id', getImportBl);

export default router;
