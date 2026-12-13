import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  bookingOptions, generateRef, listBookings, getBooking, getBookingOverview, createBooking, updateBooking, deleteBooking,
} from '../controllers/bookingController.js';

const router = Router();
router.use(protect);

router.get('/options', bookingOptions);
router.post('/generate-ref', generateRef);
router.route('/').get(listBookings).post(createBooking);
router.get('/:id/overview', getBookingOverview);
router.route('/:id').get(getBooking).put(updateBooking).delete(authorize('Admin'), deleteBooking);

export default router;
