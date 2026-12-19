import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  listSwitchInvoices, clientOptions, createInvoices, getInvoice, saveLine, updateInvoice, setParty, refreshInvoice,
  approveInvoice, printInvoice, deleteInvoice, setCredit, addPayment, approvePayments, deletePayments, paymentOptions,
} from '../controllers/switchInvoiceController.js';

// Same rules as the export invoice: everyone makes and edits invoices and enters payments; Accounts or Admin
// approve invoices (Checker Y) and payments, and set CREDIT; only Admin deletes invoices and approved payments.
const router = Router();
router.use(protect);

router.get('/clients', clientOptions);
router.get('/payment-options', paymentOptions);
router.route('/').get(listSwitchInvoices).post(createInvoices);
router.route('/:id').get(getInvoice).put(updateInvoice).delete(authorize('Admin'), deleteInvoice);
router.put('/:id/lines', saveLine);
router.put('/:id/party', setParty);
router.post('/:id/refresh', refreshInvoice);
router.post('/:id/approve', authorize('Admin', 'Accounts'), approveInvoice);
router.get('/:id/print', printInvoice);
router.put('/:id/credit', authorize('Admin', 'Accounts'), setCredit);
router.post('/:id/payments', addPayment);
router.post('/:id/payments/approve', authorize('Admin', 'Accounts'), approvePayments);
router.post('/:id/payments/delete', deletePayments);

export default router;
