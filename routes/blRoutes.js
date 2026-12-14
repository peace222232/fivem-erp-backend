import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import {
  blBookings, blBookingDetails, assignContainers, mergeBl, setActBl,
  blOptions, blFilterOptions, listBls, getBl, updateBl,
} from '../controllers/blController.js';

// Every signed-in user can make and fill in BLs. Once a BL is SOB, only Admin can change it (checked in the controller).
const router = Router();
router.use(protect);

router.get('/bookings', blBookings);
router.get('/booking/:bookingId', blBookingDetails);
router.post('/booking/:bookingId/assign', assignContainers);
router.get('/options', blOptions);
router.get('/filter-options', blFilterOptions);
router.get('/', listBls);
router.post('/:id/merge', mergeBl);
router.patch('/:id/act-bl', setActBl);
router.route('/:id').get(getBl).put(updateBl);

export default router;
