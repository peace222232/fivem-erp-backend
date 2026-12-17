import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import {
  importBlOptions, listImportBls, getImportBl, getCan, saveCan, getArrival, saveArrival,
} from '../controllers/importBlController.js';

// Import. Everyone who may enter the branch can see the BLs arriving there and keep this branch's import records
// (Cargo Arrival Notice, Vessel Arrived). The other branch's BLs are only read.
const router = Router();
router.use(protect);

router.get('/bl/options', importBlOptions);
router.get('/bl', listImportBls);
router.get('/bl/:from/:id', getImportBl);
router.route('/can/:from/:id').get(getCan).put(saveCan);
router.route('/arrivals').get(getArrival).put(saveArrival);

export default router;
