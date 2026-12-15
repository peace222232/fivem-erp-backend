import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  bookingOptions, bookingFilterOptions, generateRef, listBookings, getBooking, getBookingOverview,
  markCroIssued, createBooking, updateBooking, deleteBooking,
} from '../controllers/bookingController.js';

const router = Router();
router.use(protect);

router.get('/options', bookingOptions);
router.get('/filter-options', bookingFilterOptions);
router.post('/generate-ref', generateRef);
router.post('/cro-issued', markCroIssued);
router.route('/').get(listBookings).post(createBooking);
router.get('/:id/overview', getBookingOverview);
router.route('/:id').get(getBooking).put(updateBooking).delete(authorize('Admin'), deleteBooking);

export default router;
