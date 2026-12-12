import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { listPorts, portOptions, getPort, createPort, updatePort, deletePort } from '../controllers/portController.js';

const router = Router();
router.use(protect);

router.get('/options', portOptions);
router.route('/').get(listPorts).post(createPort);
router.route('/:id').get(getPort).put(updatePort).delete(authorize('Admin'), deletePort);

export default router;
