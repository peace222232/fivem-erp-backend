import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  candidates, createSwitchBl, switchOptions, listSwitchBls, getSwitchBl, updateSwitchBl, deleteSwitchBl,
} from '../controllers/switchBlController.js';

// Every signed-in user can make and fill in switch BLs. Once SOB, only Admin can change one (checked in the
// controller); only Admin deletes, and only a DRAFT one.
const router = Router();
router.use(protect);

router.get('/candidates', candidates);
router.get('/options', switchOptions);
router.route('/').get(listSwitchBls).post(createSwitchBl);
router.route('/:id').get(getSwitchBl).put(updateSwitchBl).delete(authorize('Admin'), deleteSwitchBl);

export default router;
