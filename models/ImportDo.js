import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';

const { ObjectId } = mongoose.Schema.Types;
const text = (max) => ({ type: String, trim: true, maxlength: max, default: '' });

export const DESTUFF = ['', 'FACTORY', 'DOCK'];

/*
 * Import → Import DO: one per import BL, kept in the receiving branch (the BL stays in the branch that made it).
 * First the BL release (original BL received, or the surrender / seaway confirmed: a tick and a date), then the
 * Delivery Order itself. The DO is issued only when the BL's import invoice is approved and fully paid, unless
 * Admin overrides with a reason. DO No = discharge port + loading port + YYMM + 3 random digits, never given twice
 * (shared with import invoice numbers, so a DO and an invoice never have the same number).
 */
const importDoSchema = new mongoose.Schema(
  {
    fromBranch: { type: String, required: true },
    bl: { type: ObjectId, required: true }, // the BL's id in the exporting branch
    blNo: { type: String, required: true },

    release: {
      done: { type: Boolean, default: false },
      date: { type: Date, default: null },
      remark: text(200),
      by: { type: ObjectId, ref: 'User', default: null },
    },

    doNo: text(20), // empty until the DO is issued
    invoiceNo: { type: Number, default: null },
    doDate: { type: Date, default: null },
    validTill: { type: Date, default: null },
    portDoNo: text(40),
    party: { type: ObjectId, ref: 'Consignee', default: null },
    toName: text(200),
    toAddress: text(800),
    cha: text(150), // CHA / clearing agent
    customRegNo: text(40),
    depot: { type: ObjectId, ref: 'Depot', default: null }, // where the consignee returns the empty containers
    depotName: text(100),
    depotAddress: text(300),
    cfsName: text(100),
    surveyor: text(100),
    destuff: { type: String, enum: { values: DESTUFF, message: 'Destuff must be Factory or Dock' }, default: '' },
    remarks: text(500),
    invoice: { type: ObjectId, default: null }, // the BL's import invoice when the DO was issued
    override: {
      reason: text(300), // Admin's reason for issuing before the invoice was fully paid
      by: { type: ObjectId, ref: 'User', default: null },
      at: { type: Date, default: null },
    },
    issuedBy: { type: ObjectId, ref: 'User', default: null },
    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
importDoSchema.index({ fromBranch: 1, bl: 1 }, { unique: true });
importDoSchema.index({ doNo: 1 }, { unique: true, partialFilterExpression: { doNo: { $gt: '' } } });

export default branchModel('ImportDo', importDoSchema);
