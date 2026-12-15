import mongoose from 'mongoose';
import { UNITS, CHARGE_CURRENCIES } from './IncomeCharge.js';

const { ObjectId } = mongoose.Schema.Types;

export const CREDIT_STATUSES = ['NO CREDIT', 'CREDIT'];
export const GST_TYPES = ['CGST+SGST', 'IGST'];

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
    exRate: { ...money, default: 1 }, // INR for 1 USD, used when currency is $
    size: text(4),
    containerType: text(6),
    qty: { ...money, min: [0, 'Qty cannot be negative'] },
    rate: { ...money, min: [0, 'Rate cannot be negative'] },
    amount: money, // taxable value in INR
    gstPercent: money,
    gstAmount: money,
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
const exportInvoiceSchema = new mongoose.Schema(
  {
    bl: { type: ObjectId, ref: 'BillOfLading', required: true, index: true },
    kind: { type: String, default: 'MAIN' }, // one MAIN invoice per BL; extra invoices can come later
    booking: { type: ObjectId, ref: 'Booking', required: true },
    blNo: text(40),
    blAct: text(40),
    bookingNo: text(30),
    doNo: text(30),

    invoiceNo: { type: Number, required: true }, // runs 1, 2, 3… in each financial year
    financialYear: { type: String, required: true }, // e.g. 2627 = April 2026 to March 2027
    invAct: { type: String, required: true, unique: true }, // branch + YYMM + invoice no, e.g. NSA2612001
    invoiceDate: { type: Date, required: true },
    issueDate: { type: Date, default: null }, // BL date of issue
    branch: text(12), // POL agent's code (Agent Master)

    party: { type: ObjectId, ref: 'Client', default: null },
    partyCode: text(20),
    partyName: text(200),
    partyAddress: text(800),
    partyGstin: text(15),
    partyState: text(60),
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

    exRate: { ...money, default: 0 }, // USD → INR rate of the invoice date (Exchange Rate master)
    gstType: { type: String, enum: GST_TYPES, default: 'CGST+SGST' },
    lines: { type: [lineSchema], default: [] },

    amount: money,
    gstAmount: money,
    cgstAmount: money,
    sgstAmount: money,
    igstAmount: money,
    totalAmount: money, // amount + GST
    roundOff: money,
    actualTotal: money, // rounded to the rupee

    // Payments come in Part 3; kept here so the list can show them.
    paymentAmount: money,
    tdsAmount: money,
    balanceAmount: money,
    credit: { type: String, enum: CREDIT_STATUSES, default: 'NO CREDIT' },
    creditDate: { type: Date, default: null },

    remarks: text(500),

    checked: { type: Boolean, default: false },
    checkedBy: { type: ObjectId, ref: 'User', default: null },
    checkedAt: { type: Date, default: null },

    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

exportInvoiceSchema.index({ financialYear: 1, invoiceNo: 1 }, { unique: true });
exportInvoiceSchema.index({ bl: 1, kind: 1 }, { unique: true });
exportInvoiceSchema.index({ vessel: 1, voyage: 1 });
exportInvoiceSchema.index({ 'lines.charge': 1 });

export default mongoose.model('ExportInvoice', exportInvoiceSchema);
