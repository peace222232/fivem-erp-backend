import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  listVessels, getVessel, createVessel, updateVessel, deleteVessel,
} from '../controllers/vesselController.js';

const router = Router();
router.use(protect);

router.route('/').get(listVessels).post(createVessel);
router.route('/:id').get(getVessel).put(updateVessel).delete(authorize('Admin'), deleteVessel);

export default router;
