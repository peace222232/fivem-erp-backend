import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  vesselDetentions, createDetentions, getInvoice, saveLine, updateInvoice, setParty, saveRates, refreshDetention,
  approveInvoice, printInvoice, deleteInvoice, setCredit, addPayment, approvePayments, deletePayments, paymentOptions,
} from '../controllers/importDetentionController.js';
import { consigneeOptions } from '../controllers/importInvoiceController.js';

// Bill Process → Import Detention. Same rules as the import invoice: everyone makes and edits them and enters
// payments; Accounts or Admin approve (Checker Y), approve payments and set CREDIT; only Admin deletes.
const router = Router();
router.use(protect);

router.get('/consignees', consigneeOptions);
router.get('/payment-options', paymentOptions);
router.route('/').get(vesselDetentions).post(createDetentions);
router.route('/:id').get(getInvoice).put(updateInvoice).delete(authorize('Admin'), deleteInvoice);
router.put('/:id/lines', saveLine);
router.put('/:id/party', setParty);
router.put('/:id/rates', saveRates);
router.post('/:id/refresh', refreshDetention);
router.post('/:id/approve', authorize('Admin', 'Accounts'), approveInvoice);
router.get('/:id/print', printInvoice);
router.put('/:id/credit', authorize('Admin', 'Accounts'), setCredit);
router.post('/:id/payments', addPayment);
router.post('/:id/payments/approve', authorize('Admin', 'Accounts'), approvePayments);
router.post('/:id/payments/delete', deletePayments);

export default router;
