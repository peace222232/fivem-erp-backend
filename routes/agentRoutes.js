import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { listAgents, getAgent, createAgent, updateAgent, deleteAgent } from '../controllers/agentController.js';

const router = Router();
router.use(protect);

router.route('/').get(listAgents).post(createAgent);
router.route('/:id').get(getAgent).put(updateAgent).delete(authorize('Admin'), deleteAgent);

export default router;
