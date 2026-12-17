import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  listContainers, getContainer, getContainerHistory, createContainer, updateContainer, deleteContainer,
} from '../controllers/containerController.js';

// Everyone can see the container stock; only Admin can add, edit or delete containers.
const router = Router();
router.use(protect);

router.route('/').get(listContainers).post(authorize('Admin'), createContainer);
// Before '/:id'. Everyone can see a container's moves across Mumbai and Dubai.
router.get('/history/:containerNo', getContainerHistory);
router.route('/:id').get(getContainer).put(authorize('Admin'), updateContainer).delete(authorize('Admin'), deleteContainer);

export default router;
