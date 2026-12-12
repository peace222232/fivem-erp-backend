import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  listPeople, getPerson, createPerson, updatePerson, deletePerson,
} from '../controllers/salesPricingController.js';

const router = Router();
router.use(protect);

router.route('/').get(listPeople).post(createPerson);
router.route('/:id').get(getPerson).put(updatePerson).delete(authorize('Admin'), deletePerson);

export default router;
