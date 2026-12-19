import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { invoiceFields } from './ExportInvoice.js';

const { ObjectId } = mongoose.Schema.Types;

/**
 * Switch invoice (Bill Process → Switch Invoice): one per switch BL, kept in the branch that made the switch BL
 * (the transhipment port). Same charges, Checker, credit and payments as the export invoice. `bl` is the switch BL;
 * `fromBranch` / `booking` / `firstBlNo` say which branch's booking and 1st BL it belongs to (only read there).
 * The party comes from this branch's Client Master. Number: SW + T/S port + YYMM + running no per financial year,
 * e.g. SWJEA2612001; numbers of deleted invoices are not used again.
 */
const switchInvoiceSchema = new mongoose.Schema(
  {
    ...invoiceFields(),
    bl: { type: ObjectId, ref: 'SwitchBl', required: true },
    booking: { type: ObjectId, default: null },
    fromBranch: { type: String, required: true },
    firstBlNo: { type: String, trim: true, maxlength: 40, default: '' },
    party: { type: ObjectId, ref: 'Client', default: null },
  },
  { timestamps: true }
);

switchInvoiceSchema.index({ financialYear: 1, invoiceNo: 1 }, { unique: true });
switchInvoiceSchema.index({ bl: 1, kind: 1 }, { unique: true });
switchInvoiceSchema.index({ fromBranch: 1, booking: 1 });
switchInvoiceSchema.index({ 'lines.charge': 1 });

export default branchModel('SwitchInvoice', switchInvoiceSchema);
