import mongoose from 'mongoose';
import { PAY_TYPES } from '../models/ExportInvoice.js';
import { currentBranch, usedElsewhere } from '../utils/branchModel.js';
import { BRANCHES } from '../utils/branches.js';
import Agent from '../models/Agent.js';
import IncomeCharge from '../models/IncomeCharge.js';
import Counter from '../models/Counter.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { blank, todayLocal, toDate } from '../utils/dates.js';
import { calcLine, calcTotals, financialYear, round2, roundTo } from '../utils/invoiceMath.js';

/*
 * What the export invoice (Bill Process → Export Invoice) and the import invoice (Bill Process → Import Invoice)
 * do the same way: charge lines, Checker, print, delete, credit and payments. Each invoice kind passes its own
 * model and its own "view" (what the page gets back).
 */

export const isId = (v) => mongoose.isValidObjectId(v);
// The branch being worked in: Mumbai and Mundra bill GST in INR, Dubai VAT in AED, Bandar Abbas VAT in IRR.
export const br = () => currentBranch() || BRANCHES.MUM;
export const isVat = () => br().tax === 'VAT';
export const taxWord = () => (isVat() ? 'VAT' : 'GST');
/** Decimals of the branch's currency: 2, or 0 for rials. */
export const decimals = () => br().decimals ?? 2;
/** Money for messages: ₹1234.5 in Mumbai, AED 1234.5 in Dubai, IRR 1,234,500,000 in Bandar Abbas. */
export const cash = (n) => {
  if (br().currency === 'INR') return `₹${n}`;
  return `${br().currency} ${decimals() === 0 ? Number(n).toLocaleString('en-US', { maximumFractionDigits: 0 }) : n}`;
};
export const groupKey = (size, type) => `${size || ''}|${type || ''}`;

/** Container size/type groups on a BL, e.g. [{ size: '20', containerType: 'GP', qty: 2 }]. */
export function blGroups(bl) {
  const map = new Map();
  for (const c of bl.containers || []) {
    const k = groupKey(c.size, c.containerType);
    const g = map.get(k) || { size: c.size || '', containerType: c.containerType || '', qty: 0 };
    g.qty += 1;
    map.set(k, g);
  }
  return [...map.values()].sort((a, b) => groupKey(a.size, a.containerType).localeCompare(groupKey(b.size, b.containerType)));
}

export const joinAddress = (p) =>
  [p.address, p.address1, p.address2, p.poBox ? `P.O. BOX ${p.poBox}` : '', [p.city, p.pincode].filter(Boolean).join(' - '), p.state, p.emirate].map((s) => String(s || '').trim()).filter(Boolean).join(', ');

/** The tax side of a party (Client or Consignee Master): GSTIN / TRN, state / emirate, and the GST type. */
export function partyTax(party) {
  const p = party || {};
  const stateCode = String(p.stateCode || '').trim() || String(p.gstNo || '').slice(0, 2);
  return {
    partyGstin: (isVat() ? p.trn : p.gstNo) || '',
    partyState: (isVat() ? p.emirate : p.state) || '',
    partyStateCode: isVat() ? '' : stateCode,
    gstType: isVat() ? 'VAT' : stateCode && stateCode !== br().stateCode ? 'IGST' : stateCode ? 'CGST+SGST' : 'IGST',
  };
}

/**
 * The next running number of `counter` and the invoice number `actOf(n)` made from it. A number another branch has
 * already printed is passed over (Mumbai's older bookings loading at Mundra give the same MUN… numbers as Mundra).
 */
export async function nextInvoiceNo(model, counter, actOf) {
  for (;;) {
    const { seq } = await Counter.findOneAndUpdate({ _id: counter }, { $inc: { seq: 1 } }, { new: true, upsert: true });
    const invAct = actOf(String(seq).padStart(3, '0'));
    if (!(await usedElsewhere(model, 'invAct', invAct))) return { invoiceNo: seq, invAct };
  }
}

/** Recomputes every line (dropping hand-typed GST if `clearManual`) and the totals. */
export function recalc(inv, { clearManual = false } = {}) {
  inv.lines = inv.lines.map((l) => {
    const plain = typeof l.toObject === 'function' ? l.toObject() : l;
    return calcLine(clearManual ? { ...plain, gstManual: false } : plain, inv.gstType, decimals());
  });
  // Only payments Accounts has checked and approved count.
  const ok = (inv.payments || []).filter((p) => p.status === 'APPROVED');
  const paid = round2(ok.reduce((s, p) => s + p.amount, 0));
  const tds = round2(ok.reduce((s, p) => s + p.tds, 0));
  Object.assign(inv, calcTotals(inv.lines, paid, tds, { roundToWhole: br().roundTotal }));
}

/** Charges cannot change once money has been received against them. */
export const checkNoPayments = (inv) => {
  if (inv.payments?.length) {
    throw new AppError(`Invoice ${inv.invAct} has payments, so its charges cannot change. Ask Admin to delete the payments first.`, 409);
  }
};

export const unapprove = (inv) => {
  inv.checked = false;
  inv.checkedBy = null;
  inv.checkedAt = null;
};

/**
 * "Update from BL": CONT lines take the BL's new container counts (rates kept); lines for a size/type no
 * longer on the BL are dropped.
 */
export function linesForGroups(inv, groups) {
  const countOf = new Map(groups.map((g) => [groupKey(g.size, g.containerType), g.qty]));
  inv.lines = inv.lines
    .map((l) => (typeof l.toObject === 'function' ? l.toObject() : l))
    .filter((l) => l.unit === 'DOCS' || countOf.has(groupKey(l.size, l.containerType)))
    .map((l) => (l.unit === 'DOCS' ? l : { ...l, qty: countOf.get(groupKey(l.size, l.containerType)) }));
}

/** An Ocean Freight line for one container group. */
export const freightLine = (charge, g, f, exRate) => ({
  charge: charge._id,
  code: charge.code,
  description: charge.description,
  unit: 'CONT',
  sacCode: isVat() ? '' : charge.sacCode,
  currency: f.currency,
  exRate,
  size: g.size,
  containerType: g.containerType,
  qty: g.qty,
  rate: f.rate,
  gstPercent: charge.gstPercent,
});

/** The active charges (and any already on the invoice) for the page. */
export const chargesFor = (inv) =>
  IncomeCharge.find({ $or: [{ isActive: true }, { _id: { $in: (inv.lines || []).map((l) => l.charge) } }] })
    .sort({ code: 1 })
    .collation({ locale: 'en', numericOrdering: true })
    .lean();

/** Warning when the containers on the BL differ from those on the invoice. */
export function containersChanged(bl, inv) {
  const now = (bl?.containers || []).map((c) => `${c.containerNo}|${c.size}|${c.containerType}`).sort().join(',');
  const then = inv.containers.map((c) => `${c.containerNo}|${c.size}|${c.containerType}`).sort().join(',');
  return now !== then;
}

export const num = (v, label, { min = 0, max = 1e10, dp = 4 } = {}) => {
  if (blank(v)) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new AppError(`${label} must be a number`);
  if (n < min) throw new AppError(`${label} cannot be below ${min}`);
  if (n > max) throw new AppError(`${label} is too large`);
  if (Math.abs(Math.round(n * 10 ** dp) - n * 10 ** dp) > 1e-6) throw new AppError(dp === 0 ? `${label} must be a whole number` : `${label} can have at most ${dp} decimals`);
  return n;
};

const cleanText = (v, max) => String(v ?? '').trim().toUpperCase().slice(0, max);
const canCheck = (user) => user.role === 'Admin' || user.role === 'Accounts';

/**
 * The request handlers both invoices share. Model: ExportInvoice or ImportInvoice. view(inv): what the page
 * gets back. beforeApprove(inv): extra checks before Checker Y (the import invoice needs a party).
 * printExtra: added to the print answer (e.g. the PDF title).
 */
export function invoiceHandlers({ Model, view, populate, beforeApprove = () => {}, printExtra = {} }) {
  async function findOr404(id) {
    if (!isId(id)) throw new AppError('Invoice not found', 404);
    const inv = await Model.findById(id);
    if (!inv) throw new AppError('Invoice not found', 404);
    return inv;
  }

  const needApproved = (inv) => {
    if (!inv.checked) throw new AppError(`Invoice ${inv.invAct} is not approved yet (Checker N). Approve it first.`, 409);
  };

  const getInvoice = asyncHandler(async (req, res) => {
    res.json(await view(await findOr404(req.params.id)));
  });

  /**
   * PUT /:id/lines: saves one charge line (the Edit window). Rate or Qty 0 removes the line.
   * Body: { charge, size, containerType, currency, exRate, qty, rate, gstPercent, gstAmount? }
   * Any change puts Checker back to N.
   */
  const saveLine = asyncHandler(async (req, res) => {
    const inv = await findOr404(req.params.id);
    const b = req.body || {};
    if (!isId(b.charge)) throw new AppError('Choose the charge');
    const charge = await IncomeCharge.findById(b.charge).lean();
    if (!charge) throw new AppError('Charge not found in the Income Master', 404);
    checkNoPayments(inv);
    const size = charge.unit === 'DOCS' ? '' : String(b.size || '');
    const containerType = charge.unit === 'DOCS' ? '' : String(b.containerType || '');
    const currency = b.currency === '$' ? '$' : b.currency === 'C' ? 'C' : null;
    if (!currency) throw new AppError('ct must be C or $');
    const qty = num(b.qty, 'Qty', { max: 9999, dp: 2 });
    const rate = num(b.rate, 'Rate', currency === 'C' && decimals() === 0 ? { max: br().maxAmount, dp: 0 } : { max: 1e9, dp: 2 });
    const gstPercent = num(b.gstPercent, `${taxWord()} %`, { max: 40, dp: 2 });
    const exRate = currency === '$' ? num(b.exRate, 'Currency rate/$', { max: br().maxRate, dp: 4 }) : 1;
    if (currency === '$' && rate > 0 && !exRate) throw new AppError('Enter the Currency rate/$ for a $ line');
    const manual = !blank(b.gstAmount);
    const gstAmount = manual ? num(b.gstAmount, `${taxWord()} Amount`, { max: br().maxAmount, dp: decimals() }) : 0;

    const idx = inv.lines.findIndex((l) => String(l.charge) === String(charge._id) && l.size === size && l.containerType === containerType);
    if (!rate || !qty) {
      if (idx >= 0) inv.lines.splice(idx, 1);
    } else {
      const line = {
        charge: charge._id,
        code: charge.code,
        description: charge.description,
        unit: charge.unit,
        sacCode: isVat() ? '' : charge.sacCode,
        currency,
        exRate,
        size,
        containerType,
        qty,
        rate,
        gstPercent,
        gstAmount,
        gstManual: manual,
      };
      const done = calcLine(line, inv.gstType, decimals());
      if (manual && gstAmount > done.amount) throw new AppError(`${taxWord()} Amount cannot be more than the Amount`);
      if (idx >= 0) inv.lines.splice(idx, 1, done);
      else inv.lines.push(done);
    }
    recalc(inv);
    unapprove(inv);
    inv.updatedBy = req.user._id;
    await inv.save();
    res.json(await view(inv));
  });

  /** PUT /:id { remarks }: notes only; does not change the Checker. */
  const updateInvoice = asyncHandler(async (req, res) => {
    const inv = await findOr404(req.params.id);
    if (req.body?.remarks !== undefined) inv.remarks = String(req.body.remarks).slice(0, 500);
    inv.updatedBy = req.user._id;
    await inv.save();
    res.json(await view(inv));
  });

  /** POST /:id/approve: Accounts or Admin sets Checker to Y. */
  const approveInvoice = asyncHandler(async (req, res) => {
    const inv = await findOr404(req.params.id);
    if (inv.checked) throw new AppError(`Invoice ${inv.invAct} is already approved`, 409);
    if (!inv.lines.length) throw new AppError('Add at least one charge before approving');
    beforeApprove(inv);
    inv.checked = true;
    inv.checkedBy = req.user._id;
    inv.checkedAt = new Date();
    await inv.save();
    res.json({ message: `Invoice ${inv.invAct} approved`, ...(await view(inv)) });
  });

  /** GET /:id/print: the invoice for the PDF, only once the Checker is Y. */
  const printInvoice = asyncHandler(async (req, res) => {
    const inv = await findOr404(req.params.id);
    if (!inv.checked) throw new AppError(`Invoice ${inv.invAct} is not approved yet (Checker N). Accounts must approve it before it can be printed.`, 403);
    const doc = await Model.findById(inv._id).populate(populate).lean();
    res.json({ invoice: { ...doc, payments: doc.payments || [], ...printExtra } });
  });

  /** DELETE /:id (Admin). The invoice number is not reused. */
  const deleteInvoice = asyncHandler(async (req, res) => {
    const inv = await findOr404(req.params.id);
    checkNoPayments(inv);
    await inv.deleteOne();
    res.json({ message: `Invoice ${inv.invAct} (BL ${inv.blNo}) deleted. Its number is not used again.` });
  });

  /** PUT /:id/credit { credit: 'NO CREDIT' | 'CREDIT', creditDate } — CREDIT needs the date payment is due. */
  const setCredit = asyncHandler(async (req, res) => {
    const inv = await findOr404(req.params.id);
    needApproved(inv);
    const credit = req.body?.credit;
    if (credit !== 'CREDIT' && credit !== 'NO CREDIT') throw new AppError('Credit Status must be CREDIT or NO CREDIT');
    if (credit === 'CREDIT') {
      const due = toDate(req.body?.creditDate, 'Credit Date');
      if (!due) throw new AppError('Enter the Credit Date (when payment is due)');
      if (due < inv.invoiceDate) throw new AppError('Credit Date cannot be before the Invoice Date');
      inv.credit = 'CREDIT';
      inv.creditDate = due;
    } else {
      inv.credit = 'NO CREDIT';
      inv.creditDate = null;
    }
    inv.creditBy = req.user._id;
    inv.updatedBy = req.user._id;
    await inv.save();
    const msg = credit === 'CREDIT' ? `Invoice ${inv.invAct} marked CREDIT, due ${req.body.creditDate}` : `Invoice ${inv.invAct} set to NO CREDIT`;
    res.json({ message: msg, ...(await view(inv)) });
  });

  /** GET /payment-options: the lists in the payment window (FIVEM's bank accounts, branches). */
  const paymentOptions = asyncHandler(async (_req, res) => {
    const agents = await Agent.find().select('agentCode agentName').sort({ agentCode: 1 }).lean();
    res.json({
      banks: br().banks,
      branches: agents.map((a) => ({ code: a.agentCode, name: a.agentName })),
      currencies: br().payCurrencies,
      tds: !isVat(), // TDS is Indian; Dubai and Bandar Abbas payments have none
      payTypes: PAY_TYPES,
    });
  });

  /**
   * POST /:id/payments — anyone enters a payment; it waits for Accounts / Admin to approve it.
   * Body: { payDate, payType, currency, fxRate, amount, tds, chequeNo, chequeDate, bankName, accountNo,
   *         bankBranch, bankInfo, otherBranch, remarks }. amount / tds are in the chosen currency.
   * Approved + waiting payments cannot add up to more than the invoice. Voc Nos (RCP/2627/0001) are one
   * series for export and import payments of the branch.
   */
  const addPayment = asyncHandler(async (req, res) => {
    const inv = await findOr404(req.params.id);
    needApproved(inv);
    const b = req.body || {};
    const payDate = toDate(b.payDate, 'Payment Date') || todayLocal();
    if (payDate > todayLocal()) throw new AppError('Payment Date cannot be in the future');
    if (!PAY_TYPES.includes(b.payType)) throw new AppError(`Payment Type must be ${PAY_TYPES.join(', ')}`);
    if (isVat() && b.payType === 'UPI') throw new AppError(`UPI is not used in ${br().name}. Choose Cash, Cheque or Bank transfer.`);
    const currency = b.currency || br().currency;
    if (!br().payCurrencies.includes(currency)) throw new AppError(`Currency must be ${br().payCurrencies.join(' or ')}`);
    const fxRate = currency === 'USD' ? num(b.fxRate, 'EX.Rate', { max: br().maxRate, dp: 4 }) : 1;
    if (!fxRate) throw new AppError('Enter the EX.Rate for a USD payment');
    const amountFc = num(b.amount, 'Payment Amount', { max: br().maxAmount, dp: currency === 'USD' ? 2 : decimals() });
    const tdsFc = num(b.tds, 'TDS Amount', { dp: 2 });
    if (isVat() && tdsFc) throw new AppError(`There is no TDS in ${br().name}. Leave the TDS Amount empty.`);
    if (amountFc + tdsFc <= 0) throw new AppError('Enter the Payment Amount or the TDS Amount');
    let amount = roundTo(amountFc * fxRate, decimals());
    const tds = round2(tdsFc * fxRate);

    const entered = round2(inv.payments.reduce((s, p) => s + p.amount + p.tds, 0));
    const room = round2(inv.actualTotal - entered);
    // One US cent is thousands of rials, so a USD payment can miss the rial total by a little. Within half a cent it pays the rest in full.
    if (currency === 'USD' && decimals() === 0 && room > 0 && Math.abs(room - amount) <= fxRate * 0.005 + 1) amount = room;
    if (round2(amount + tds) > room) {
      const waiting = inv.payments.some((p) => p.status === 'PENDING') ? ' (counting payments waiting for check)' : '';
      throw new AppError(`Payment + TDS (${cash(round2(amount + tds))}) is more than what is left to pay: ${cash(room)}${waiting}`);
    }

    const bankInfo = cleanText(b.bankInfo, 40);
    if (bankInfo && !br().banks.some((x) => x.code === bankInfo)) throw new AppError('Choose a Bank Info from the list');
    const otherBranch = cleanText(b.otherBranch, 12);
    if (otherBranch && !(await Agent.exists({ agentCode: otherBranch }))) throw new AppError('Choose an Other Branch from the list');

    const p = {
      payDate,
      payType: b.payType,
      currency,
      fxRate,
      amountFc,
      tdsFc,
      amount,
      tds,
      chequeNo: cleanText(b.chequeNo, 40),
      bankName: cleanText(b.bankName, 80),
      accountNo: cleanText(b.accountNo, 30),
      bankBranch: cleanText(b.bankBranch, 80),
      bankInfo,
      otherBranch,
      remarks: String(b.remarks ?? '').trim().slice(0, 200),
      status: 'PENDING',
      createdBy: req.user._id,
    };
    // A TDS-only entry moves no money, so it needs no cheque or reference.
    if (amountFc > 0) {
      if (b.payType === 'CHEQUE') {
        p.chequeDate = toDate(b.chequeDate, 'Cheque Date');
        if (!/^\d{6}$/.test(p.chequeNo)) throw new AppError('Cheque No must be 6 digits');
        if (!p.bankName) throw new AppError("Enter the client's Bank Name");
      } else if (b.payType !== 'CASH') {
        if (!/^[A-Z0-9/-]{4,40}$/.test(p.chequeNo)) {
          throw new AppError(`Enter the ${b.payType === 'UPI' ? 'UPI reference' : 'UTR / reference'} no in the Cheque No box (letters and digits)`);
        }
      }
    }
    if (p.accountNo && !/^[A-Z0-9-]{4,30}$/.test(p.accountNo)) throw new AppError('A/c No may only use letters and digits');

    const fy = financialYear(payDate, br().yearStartMonth);
    const { seq } = await Counter.findOneAndUpdate({ _id: `invoicePayment:${fy}` }, { $inc: { seq: 1 } }, { new: true, upsert: true });
    p.vocNo = `RCP/${fy}/${String(seq).padStart(4, '0')}`;
    inv.payments.push(p);
    recalc(inv);
    inv.updatedBy = req.user._id;
    await inv.save();
    res.status(201).json({ message: `Payment ${p.vocNo} saved. It waits for Accounts to check and approve it.`, ...(await view(inv)) });
  });

  const pickPayments = (inv, ids) => {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
    if (!list.length) throw new AppError('Tick the payments first');
    return list.map((id) => {
      const p = isId(id) && inv.payments.id(id);
      if (!p) throw new AppError('A ticked payment was not found. Close the window and open it again.', 404);
      return p;
    });
  };

  /** POST /:id/payments/approve { ids } (Accounts or Admin): the payments were checked; now they count. */
  const approvePayments = asyncHandler(async (req, res) => {
    const inv = await findOr404(req.params.id);
    const chosen = pickPayments(inv, req.body?.ids);
    const done = chosen.filter((p) => p.status === 'APPROVED');
    if (done.length) throw new AppError(`${done.map((p) => p.vocNo).join(', ')} is already approved`, 409);
    for (const p of chosen) {
      p.status = 'APPROVED';
      p.approvedBy = req.user._id;
      p.approvedAt = new Date();
    }
    recalc(inv);
    inv.updatedBy = req.user._id;
    await inv.save();
    const left = inv.balanceAmount > 0 ? ` Balance ${cash(inv.balanceAmount.toFixed(2))}.` : ' The invoice is fully paid.';
    res.json({ message: `Approved ${chosen.map((p) => p.vocNo).join(', ')}.${left}`, ...(await view(inv)) });
  });

  /**
   * POST /:id/payments/delete { ids }. A payment waiting for check may be deleted by whoever entered it or by
   * Accounts / Admin; an approved one only by Admin. Voc Nos are not used again.
   */
  const deletePayments = asyncHandler(async (req, res) => {
    const inv = await findOr404(req.params.id);
    const chosen = pickPayments(inv, req.body?.ids);
    for (const p of chosen) {
      if (p.status === 'APPROVED' && req.user.role !== 'Admin') {
        throw new AppError(`${p.vocNo} is approved. Only Admin can delete an approved payment.`, 403);
      }
      if (p.status === 'PENDING' && !canCheck(req.user) && String(p.createdBy) !== String(req.user._id)) {
        throw new AppError(`${p.vocNo} was entered by someone else. Ask Accounts to delete it.`, 403);
      }
    }
    const nos = chosen.map((p) => p.vocNo);
    for (const p of chosen) p.deleteOne();
    recalc(inv);
    inv.updatedBy = req.user._id;
    await inv.save();
    res.json({ message: `Deleted ${nos.join(', ')}`, ...(await view(inv)) });
  });

  return {
    findOr404, getInvoice, saveLine, updateInvoice, approveInvoice, printInvoice, deleteInvoice, setCredit,
    paymentOptions, addPayment, approvePayments, deletePayments,
  };
}
