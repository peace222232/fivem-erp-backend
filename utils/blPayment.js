import ExportInvoice from '../models/ExportInvoice.js';
import { currentBranch } from './branchModel.js';

/** ₹1,234.50 in Mumbai, AED 1,234.50 in Dubai, IRR 1,234,500,000 in Bandar Abbas. */
const inr = (n) => {
  const cur = currentBranch()?.currency || 'INR';
  const dp = currentBranch()?.decimals ?? 2;
  const v = Number(n || 0).toLocaleString(cur === 'INR' ? 'en-IN' : 'en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return cur === 'INR' ? `₹${v}` : `${cur} ${v}`;
};

/**
 * May this BL be RFS / SOB? Every invoice of the BL must be approved (Checker Y) and either
 * fully paid (approved payments + TDS cover the Actual Total) or marked CREDIT. A BL with no invoice may not.
 * Returns { ok, message, invoices }; message says what is missing when ok is false.
 */
export async function blPaymentStatus(blId) {
  return paymentStatusOf(ExportInvoice, blId, 'No invoice yet: make the invoice in Bill Process → Export Invoice first.');
}

/**
 * The same check for the invoices (Model) of one BL or switch BL. noInvoice: the message when there is none,
 * or '' when a BL without an invoice is fine (a switch BL without a switch invoice).
 */
export async function paymentStatusOf(Model, blId, noInvoice) {
  const list = await Model.find({ bl: blId })
    .select('invAct checked credit creditDate actualTotal paymentAmount tdsAmount balanceAmount payments.status')
    .sort({ createdAt: 1 })
    .lean();
  const invoices = list.map((i) => {
    const paid = i.actualTotal > 0 && i.balanceAmount <= 0.004;
    const clear = i.checked && (paid || i.credit === 'CREDIT');
    let pending = '';
    if (!i.checked) pending = `invoice ${i.invAct} is not approved yet (Checker N)`;
    else if (!clear) {
      const waiting = (i.payments || []).filter((p) => p.status === 'PENDING').length;
      pending = `invoice ${i.invAct} has a balance of ${inr(i.balanceAmount)}`;
      if (waiting) pending += ` (${waiting} payment${waiting > 1 ? 's' : ''} waiting for Accounts to check)`;
    }
    return { _id: i._id, invAct: i.invAct, checked: i.checked, credit: i.credit, creditDate: i.creditDate, actualTotal: i.actualTotal, balanceAmount: i.balanceAmount, paid, clear, pending };
  });
  if (!invoices.length) return { ok: !noInvoice, message: noInvoice || '', invoices };
  const pending = invoices.filter((i) => !i.clear).map((i) => i.pending);
  if (pending.length) {
    return {
      ok: false,
      message: `Payment pending: ${pending.join('; ')}. Enter the payment and ask Accounts to approve it, or ask Accounts to mark the invoice CREDIT.`,
      invoices,
    };
  }
  return { ok: true, message: '', invoices };
}
