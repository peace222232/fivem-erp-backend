import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  invoiceVoyages, voyageInvoices, createInvoices, getInvoice, saveLine, updateInvoice, refreshInvoice,
  approveInvoice, printInvoice, deleteInvoice, setCredit, addPayment, deletePayment,
} from '../controllers/exportInvoiceController.js';

// Everyone makes and edits invoices; Accounts or Admin approve (Checker Y), set CREDIT and enter payments;
// only Admin deletes invoices and payments.
const router = Router();
router.use(protect);

router.get('/voyages', invoiceVoyages);
router.route('/').get(voyageInvoices).post(createInvoices);
router.route('/:id').get(getInvoice).put(updateInvoice).delete(authorize('Admin'), deleteInvoice);
router.put('/:id/lines', saveLine);
router.post('/:id/refresh', refreshInvoice);
router.post('/:id/approve', authorize('Admin', 'Accounts'), approveInvoice);
router.get('/:id/print', printInvoice);
router.put('/:id/credit', authorize('Admin', 'Accounts'), setCredit);
router.post('/:id/payments', authorize('Admin', 'Accounts'), addPayment);
router.delete('/:id/payments/:paymentId', authorize('Admin'), deletePayment);

export default router;
