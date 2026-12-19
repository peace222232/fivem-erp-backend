import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import { incomeSummary, incomeDetail, bookingReport, inventoryReport } from '../controllers/reportController.js';

// Reports: read only, for every signed-in user, in the branch they are working in.
const router = Router();
router.use(protect);

router.get('/income', incomeSummary);
router.get('/income/:kind/:id', incomeDetail);
router.get('/bookings', bookingReport);
router.get('/inventory', inventoryReport);

export default router;
