import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { listRates, currentRate, createRate, updateRate, deleteRate } from '../controllers/exchangeRateController.js';

// Everyone can see the rates; Admin and Accounts enter them; only Admin deletes.
const router = Router();
router.use(protect);

router.route('/').get(listRates).post(authorize('Admin', 'Accounts'), createRate);
router.get('/current', currentRate);
router.route('/:id').put(authorize('Admin', 'Accounts'), updateRate).delete(authorize('Admin'), deleteRate);

export default router;
