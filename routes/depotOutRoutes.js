import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { depotOutBookings, depotOutDetails, takeOut, putBack } from '../controllers/depotOutController.js';

// Every user can take containers out for a booking; only Admin can put them back.
const router = Router();
router.use(protect);

router.get('/bookings', depotOutBookings);
router.get('/:bookingId', depotOutDetails);
router.post('/:bookingId/out', takeOut);
router.post('/:bookingId/back', authorize('Admin'), putBack);

export default router;
