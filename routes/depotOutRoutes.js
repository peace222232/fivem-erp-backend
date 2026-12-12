import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import { depotOutBookings, depotOutDetails, takeOut, putBack } from '../controllers/depotOutController.js';

// Every signed-in user can take containers out for a booking and put them back.
const router = Router();
router.use(protect);

router.get('/bookings', depotOutBookings);
router.get('/:bookingId', depotOutDetails);
router.post('/:bookingId/out', takeOut);
router.post('/:bookingId/back', putBack);

export default router;
