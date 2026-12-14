import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { portInBookings, portInLists, portIn, undoPortIn } from '../controllers/portInController.js';

// Every signed-in user can port containers in; only Admin can undo it.
const router = Router();
router.use(protect);

router.get('/bookings', portInBookings);
router.get('/', portInLists);
router.post('/', portIn);
router.post('/undo', authorize('Admin'), undoPortIn);

export default router;
