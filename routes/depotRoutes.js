import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { listDepots, depotOptions, getDepot, createDepot, updateDepot, deleteDepot } from '../controllers/depotController.js';

// Everyone can read depots; only Admin can add, edit or delete.
const router = Router();
router.use(protect);

router.get('/options', depotOptions);
router.route('/').get(listDepots).post(authorize('Admin'), createDepot);
router.route('/:id').get(getDepot).put(authorize('Admin'), updateDepot).delete(authorize('Admin'), deleteDepot);

export default router;
