import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';

const { ObjectId } = mongoose.Schema.Types;

// Import → Vessel Arrived: one record per vessel and voyage bringing another branch's BLs to this branch.
// Kept in the receiving branch; the exporting branch's BLs are never changed.
const importArrivalSchema = new mongoose.Schema(
  {
    fromBranch: { type: String, required: true }, // the branch whose BLs are on this vessel
    vessel: { type: ObjectId, ref: 'Vessel', required: true },
    voyage: { type: String, trim: true, default: '' },
    arrivalDate: { type: Date, required: [true, 'Arrival Date is required'] },
    igmNo: { type: String, trim: true, uppercase: true, maxlength: [40, 'IGM / MRN No is too long'], default: '' },
    igmDate: { type: Date, default: null },
    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
importArrivalSchema.index({ fromBranch: 1, vessel: 1, voyage: 1 }, { unique: true });

export default branchModel('ImportArrival', importArrivalSchema);
