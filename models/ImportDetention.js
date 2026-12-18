import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { invoiceFields } from './ExportInvoice.js';

const { ObjectId } = mongoose.Schema.Types;

/*
 * Bill Process → Import Detention: a detention invoice for containers of an import BL, kept in the receiving
 * branch. Days run from the vessel's arrival date to each container's empty-in date (both days counted); the BL's
 * free days (Import Line Detn.) are taken off. One USD rate per day for each size is typed; the lines are
 * days × rate, converted at the invoice day's rate. Each container is billed once (a BL whose containers come back
 * on different days can have more than one detention invoice). Party, VAT / GST, Checker, credit and payments
 * work as on the import invoice. Number: discharge port + loading port + YY + "D" + MM + 3 random digits,
 * e.g. SHJNSA26D12583, never given twice.
 */
const itemSchema = new mongoose.Schema(
  {
    record: { type: ObjectId, required: true }, // the container's trip on the BL (in the exporting branch)
    containerNo: String,
    size: String,
    containerType: String,
    emptyInDate: Date,
    days: Number, // arrival → empty in, both days counted
    chargeDays: Number, // days after the free days
  },
  { _id: false }
);

const importDetentionSchema = new mongoose.Schema(
  {
    ...invoiceFields(),
    fromBranch: { type: String, required: true },
    bl: { type: ObjectId, required: true },
    booking: { type: ObjectId, default: null },
    party: { type: ObjectId, ref: 'Consignee', default: null },
    consignee: { type: String, trim: true, maxlength: 600, default: '' },
    paymode: { type: String, trim: true, maxlength: 20, default: '' },
    arrivalDate: { type: Date, default: null },
    freeDays: { type: Number, default: 0 },
    rates: { type: [new mongoose.Schema({ size: String, rate: Number }, { _id: false })], default: [] }, // USD per day
    items: { type: [itemSchema], default: [] },
  },
  { timestamps: true }
);

importDetentionSchema.index({ fromBranch: 1, bl: 1 });
// A container is billed once.
importDetentionSchema.index({ 'items.record': 1 }, { unique: true, partialFilterExpression: { 'items.record': { $exists: true } } });
importDetentionSchema.index({ vessel: 1, voyage: 1 });
importDetentionSchema.index({ 'lines.charge': 1 });

export default branchModel('ImportDetention', importDetentionSchema);
