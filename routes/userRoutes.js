import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { listUsers, createUser, updateUser, resetUserPassword } from '../controllers/userController.js';

const router = Router();
router.use(protect, authorize('Admin'));

router.route('/').get(listUsers).post(createUser);
router.put('/:id', updateUser);
router.put('/:id/reset-password', resetUserPassword);

export default router;
