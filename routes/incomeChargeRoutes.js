import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  listIncomeCharges, createIncomeCharge, updateIncomeCharge, deleteIncomeCharge, loadDefaultCharges,
} from '../controllers/incomeChargeController.js';

// Everyone can see the charges; Admin and Accounts change them; only Admin deletes.
const router = Router();
router.use(protect);

router.route('/').get(listIncomeCharges).post(authorize('Admin', 'Accounts'), createIncomeCharge);
router.post('/load-defaults', authorize('Admin', 'Accounts'), loadDefaultCharges);
router.route('/:id').put(authorize('Admin', 'Accounts'), updateIncomeCharge).delete(authorize('Admin'), deleteIncomeCharge);

export default router;
