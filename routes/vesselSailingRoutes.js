import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { sailingVessels, sailingLists, markSailed, undoSailed } from '../controllers/vesselSailingController.js';

// Every signed-in user can mark containers as sailed; only Admin can undo it.
const router = Router();
router.use(protect);

router.get('/vessels', sailingVessels);
router.get('/', sailingLists);
router.post('/', markSailed);
router.post('/undo', authorize('Admin'), undoSailed);

export default router;
