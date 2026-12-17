import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';

const { ObjectId } = mongoose.Schema.Types;

// Import → Cargo Arrival Notice: one per import BL, kept in the receiving branch. Everything else on the
// notice is read from the BL (in the exporting branch) and from Vessel Arrived when it is printed.
const importCanSchema = new mongoose.Schema(
  {
    fromBranch: { type: String, required: true },
    bl: { type: ObjectId, required: true }, // the BL's id in the exporting branch
    blNo: { type: String, required: true },
    canDate: { type: Date, required: [true, 'CAN Date is required'] },
    eta: { type: Date, default: null },
    itemNo: { type: String, trim: true, uppercase: true, maxlength: [20, 'Item No is too long'], default: '' },
    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
importCanSchema.index({ fromBranch: 1, bl: 1 }, { unique: true });

export default branchModel('ImportCan', importCanSchema);
