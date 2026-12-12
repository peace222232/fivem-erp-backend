import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { listCarriers, getCarrier, createCarrier, updateCarrier, deleteCarrier } from '../controllers/carrierController.js';

// Everyone can read carriers (bookings need them); only Admin can add, edit or delete.
const router = Router();
router.use(protect);

router.route('/').get(listCarriers).post(authorize('Admin'), createCarrier);
router.route('/:id').get(getCarrier).put(authorize('Admin'), updateCarrier).delete(authorize('Admin'), deleteCarrier);

export default router;
