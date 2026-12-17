import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { listAgents, getAgent, createAgent, updateAgent, deleteAgent } from '../controllers/agentController.js';

const router = Router();
router.use(protect);

// One Agent Master for every branch: everyone can see it, only Admin can add, change or delete.
router.route('/').get(listAgents).post(authorize('Admin'), createAgent);
router.route('/:id').get(getAgent).put(authorize('Admin'), updateAgent).delete(authorize('Admin'), deleteAgent);

export default router;
