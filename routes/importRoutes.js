import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  importBlOptions, listImportBls, getImportBl, getCan, saveCan, getArrival, saveArrival,
} from '../controllers/importBlController.js';
import { vesselDos, getDo, saveRelease, saveDo, deleteDo } from '../controllers/importDoController.js';
import { vesselContainers, receiveContainers, undoDepotIn } from '../controllers/depotInController.js';
import { getImportSteps } from '../controllers/importStepsController.js';

// Import. Everyone who may enter the branch can see the BLs arriving there and keep this branch's import records
// (Cargo Arrival Notice, Vessel Arrived, BL release, DO, Depot In). The other branch's BLs are only read.
// Admin alone deletes a DO, undoes a Depot In, and overrides the "paid first" / "DO first" rules (with a reason).
const router = Router();
router.use(protect);

router.get('/bl/options', importBlOptions);
router.get('/bl', listImportBls);
router.get('/bl/:from/:id', getImportBl);
router.get('/bl/:from/:id/steps', getImportSteps);
router.route('/can/:from/:id').get(getCan).put(saveCan);
router.route('/arrivals').get(getArrival).put(saveArrival);

router.get('/dos', vesselDos);
router.route('/dos/:from/:id').get(getDo).put(saveDo).delete(authorize('Admin'), deleteDo);
router.put('/dos/:from/:id/release', saveRelease);

router.route('/depot-in').get(vesselContainers).post(receiveContainers);
router.delete('/depot-in/:id', authorize('Admin'), undoDepotIn);

export default router;
