import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { UNITS, CHARGE_CURRENCIES } from './IncomeCharge.js';

const { ObjectId } = mongoose.Schema.Types;

export const CREDIT_STATUSES = ['NO CREDIT', 'CREDIT'];
export const GST_TYPES = ['CGST+SGST', 'IGST', 'VAT']; // VAT: Dubai, one VAT % per line, no split
export const PAY_TYPES = ['CHEQUE', 'NEFT/RTGS', 'UPI', 'CASH'];
export const PAY_CURRENCIES = ['INR', 'USD', 'AED', 'IRR']; // each branch offers its own two (see utils/branches.js)
export const PAY_STATUSES = ['PENDING', 'APPROVED'];

const text = (max = 100) => ({ type: String, trim: true, maxlength: max, default: '' });
const money = { type: Number, default: 0 };

/**
 * One charge line. CONT charges have one line per container size/type on the BL; DOCS charges one line.
 * Only lines with a rate are kept; the page shows the other active charges as empty rows.
 * Code, description, units and SAC are copied from the Income Master when the line is saved.
 */
const lineSchema = new mongoose.Schema(
  {
    charge: { type: ObjectId, ref: 'IncomeCharge', required: true },
    code: text(12),
    description: text(80),
    unit: { type: String, enum: UNITS, default: 'CONT' },
    sacCode: text(6),
    currency: { type: String, enum: CHARGE_CURRENCIES, default: 'C' }, // "ct New": C = INR, $ = USD
    exRate: { ...money, default: 1 }, // local currency for 1 USD (INR / AED), used when currency is $
    size: text(4),
    containerType: text(6),
    qty: { ...money, min: [0, 'Qty cannot be negative'] },
    rate: { ...money, min: [0, 'Rate cannot be negative'] },
    amount: money, // taxable value in the branch's currency (INR in Mumbai, AED in Dubai)
    gstPercent: money, // GST % in Mumbai, VAT % (typed per line, e.g. 5 or 0) in Dubai
    gstAmount: money, // the GST or VAT amount
    gstManual: { type: Boolean, default: false }, // GST Amount typed by hand on this line
    cgstPercent: money,
    cgstAmount: money,
    sgstPercent: money,
    sgstAmount: money,
    igstPercent: money,
    igstAmount: money,
    total: money,
  },
  { _id: false }
);

/**
 * Export invoice for one BL (Bill Process → Export Invoice). Party, route and cargo details are copied
 * from the BL and its DO when the invoice is made, and again on "Update from BL".
 * Checker: an Accounts or Admin user approves it (N → Y); any change to the charges puts it back to N,
 * and nobody can print it until it is Y.
 */
/**
 * One payment against the invoice, as in TransVision's payment window. Anyone may enter it; it waits
 * (PENDING) until Accounts or Admin checks and approves it, and only APPROVED payments reduce the balance.
 * amount / tds are in rupees; a USD payment keeps what was typed (amountFc, tdsFc) and the rate used.
 * vocNo runs per financial year: RCP/2627/0001.
 */
const paymentSchema = new mongoose.Schema(
  {
    vocNo: { type: String, required: true },
    payDate: { type: Date, required: true },
    payType: { type: String, enum: PAY_TYPES, required: true },
    currency: { type: String, enum: PAY_CURRENCIES, default: 'INR' },
    fxRate: { type: Number, default: 1 },
    amountFc: money,
    tdsFc: money,
    amount: money,
    tds: money,
    chequeNo: text(40), // cheque no, or the UTR / UPI reference for other payment types
    chequeDate: { type: Date, default: null },
    bankName: text(80), // the client's bank
    accountNo: text(30),
    bankBranch: text(80),
    refNo: text(40),
    bankInfo: text(40), // which FIVEM bank account received it (code from the branch's banks in utils/branches.js)
    otherBranch: text(12), // agent code of the branch that collected it, if not the invoice's branch
    remarks: text(200),
    // Payments saved before the checking step existed were entered by Accounts, so they count as approved.
    status: { type: String, enum: PAY_STATUSES, default: 'APPROVED' },
    approvedBy: { type: ObjectId, ref: 'User', default: null },
    approvedAt: { type: Date, default: null },
    createdBy: { type: ObjectId, ref: 'User' },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

/** The fields of an invoice; the import invoice (models/ImportInvoice.js) uses them too, with a few changed. */
export const invoiceFields = () => ({
    bl: { type: ObjectId, ref: 'BillOfLading', required: true, index: true },
    kind: { type: String, default: 'MAIN' }, // one MAIN invoice per BL; extra invoices can come later
    booking: { type: ObjectId, ref: 'Booking', required: true },
    blNo: text(40),
    blAct: text(40),
    bookingNo: text(30),
    doNo: text(30),

    invoiceNo: { type: Number, required: true }, // runs 1, 2, 3… in each financial year
    financialYear: { type: String, required: true }, // Mumbai: 2627 = April 2026 to March 2027; Dubai: 2026
    invAct: { type: String, required: true, unique: true }, // branch + YYMM + invoice no, e.g. NSA2612001
    invoiceDate: { type: Date, required: true },
    issueDate: { type: Date, default: null }, // BL date of issue
    branch: text(12), // POL agent's code (Agent Master)

    party: { type: ObjectId, ref: 'Client', default: null },
    partyCode: text(20),
    partyName: text(200),
    partyAddress: text(800),
    partyGstin: text(20), // GSTIN in Mumbai, TRN in Dubai, tax number in Bandar Abbas
    partyState: text(60), // state in Mumbai, emirate in Dubai, province in Bandar Abbas
    partyStateCode: text(2),
    shipper: text(150),
    shipperAddress: text(600),

    vessel: { type: ObjectId, ref: 'Vessel', default: null },
    vesselName: text(100),
    voyage: text(30),
    terminal: text(60),
    pol: text(12),
    pod: text(12),
    polName: text(100),
    podName: text(100),
    fpodName: text(100),
    cargo: text(10), // HAZ / NON HAZ
    packages: text(100),
    grossWeight: text(60),
    measurement: text(100),
    containers: {
      type: [new mongoose.Schema({ containerNo: String, size: String, containerType: String }, { _id: false })],
      default: [],
    },

    exRate: { ...money, default: 0 }, // USD → INR (Mumbai) or USD → AED (Dubai) rate of the invoice date (Exchange Rate master)
    gstType: { type: String, enum: GST_TYPES, default: 'CGST+SGST' },
    lines: { type: [lineSchema], default: [] },

    amount: money,
    gstAmount: money,
    cgstAmount: money,
    sgstAmount: money,
    igstAmount: money,
    totalAmount: money, // amount + GST
    roundOff: money,
    actualTotal: money, // rounded to the rupee in Mumbai and the rial in Bandar Abbas; Dubai keeps the fils

    // Payments received (entered by Accounts or Admin); the three totals below are their sums.
    payments: { type: [paymentSchema], default: [] },
    paymentAmount: money,
    tdsAmount: money,
    balanceAmount: money, // actualTotal - paymentAmount - tdsAmount
    // CREDIT lets the BL go to RFS / SOB before payment; creditDate is when payment is due.
    credit: { type: String, enum: CREDIT_STATUSES, default: 'NO CREDIT' },
    creditDate: { type: Date, default: null },
    creditBy: { type: ObjectId, ref: 'User', default: null },

    remarks: text(500),

    checked: { type: Boolean, default: false },
    checkedBy: { type: ObjectId, ref: 'User', default: null },
    checkedAt: { type: Date, default: null },

    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
});

const exportInvoiceSchema = new mongoose.Schema(invoiceFields(), { timestamps: true });

exportInvoiceSchema.index({ financialYear: 1, invoiceNo: 1 }, { unique: true });
exportInvoiceSchema.index({ bl: 1, kind: 1 }, { unique: true });
exportInvoiceSchema.index({ vessel: 1, voyage: 1 });
exportInvoiceSchema.index({ 'lines.charge': 1 });

export default branchModel('ExportInvoice', exportInvoiceSchema);
