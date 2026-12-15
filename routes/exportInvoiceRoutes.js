import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  invoiceVoyages, voyageInvoices, createInvoices, getInvoice, saveLine, updateInvoice, refreshInvoice,
  approveInvoice, printInvoice, deleteInvoice,
} from '../controllers/exportInvoiceController.js';

// Everyone makes and edits invoices; Accounts or Admin approve (Checker Y); only Admin deletes.
const router = Router();
router.use(protect);

router.get('/voyages', invoiceVoyages);
router.route('/').get(voyageInvoices).post(createInvoices);
router.route('/:id').get(getInvoice).put(updateInvoice).delete(authorize('Admin'), deleteInvoice);
router.put('/:id/lines', saveLine);
router.post('/:id/refresh', refreshInvoice);
router.post('/:id/approve', authorize('Admin', 'Accounts'), approveInvoice);
router.get('/:id/print', printInvoice);

export default router;
