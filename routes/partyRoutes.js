import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';

// Same route layout for every party-type master (Client, Consignee).
export function makePartyRouter(ctrl) {
  const router = Router();
  router.use(protect);

  router.route('/').get(ctrl.list).post(ctrl.create);
  router
    .route('/:id')
    .get(ctrl.getOne)
    .put(ctrl.update)
    .delete(authorize('Admin'), ctrl.remove);
  router.put('/:id/reset-password', authorize('Admin'), ctrl.resetPassword);

  return router;
}
