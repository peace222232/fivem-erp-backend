import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { invoiceFields } from './ExportInvoice.js';

const { ObjectId } = mongoose.Schema.Types;

/**
 * Import invoice (Bill Process → Import Invoice), kept in the branch the cargo arrives at. It bills a BL made by
 * another branch: `fromBranch` says which, and `bl` / `booking` are ids in that branch's database (only read).
 * Same charges, Checker, credit and payments as the export invoice. The party comes from this branch's
 * Consignee Master. The number is discharge port + loading port + YYMM + 3 random digits, e.g. JEANSA2612417,
 * never given twice (numbers of deleted invoices are not used again either).
 */
const importInvoiceSchema = new mongoose.Schema(
  {
    ...invoiceFields(),
    fromBranch: { type: String, required: true }, // code of the branch that made the BL, e.g. MUM
    bl: { type: ObjectId, required: true },
    booking: { type: ObjectId, default: null },
    party: { type: ObjectId, ref: 'Consignee', default: null },
    consignee: { type: String, trim: true, maxlength: 600, default: '' }, // the consignee as written on the BL
    paymode: { type: String, trim: true, maxlength: 20, default: '' }, // Prepaid / Collect (from the booking)
  },
  { timestamps: true }
);

importInvoiceSchema.index({ fromBranch: 1, bl: 1, kind: 1 }, { unique: true });
importInvoiceSchema.index({ vessel: 1, voyage: 1 });
importInvoiceSchema.index({ 'lines.charge': 1 });

export default branchModel('ImportInvoice', importInvoiceSchema);
