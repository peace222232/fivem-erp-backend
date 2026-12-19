import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  arrivedVessels, arrivedLists, markArrived, undoArrived,
  sailingVessels, sailingLists, sailingOptions, markSailed, undoSailed,
} from '../controllers/transhipmentController.js';

// Transhipment → T/S Vessel Arrived and T/S Vessel Sailing. Every signed-in user can record them; only Admin can undo.
const router = Router();
router.use(protect);

router.get('/arrived/vessels', arrivedVessels);
router.get('/arrived', arrivedLists);
router.post('/arrived', markArrived);
router.post('/arrived/undo', authorize('Admin'), undoArrived);

router.get('/options', sailingOptions);
router.get('/sailing/vessels', sailingVessels);
router.get('/sailing', sailingLists);
router.post('/sailing', markSailed);
router.post('/sailing/undo', authorize('Admin'), undoSailed);

export default router;
