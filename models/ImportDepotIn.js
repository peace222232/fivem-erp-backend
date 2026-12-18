import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';

const { ObjectId } = mongoose.Schema.Types;
const text = (max) => ({ type: String, trim: true, maxlength: max, default: '' });

export const CONDITIONS = ['SOUND', 'DAMAGED'];

/*
 * Import → Container Depot In (empty return): one per container of an import BL, kept in the receiving branch.
 * Saving it closes the container's trip in the branch that sent it and starts a new Available record at the
 * chosen depot here (utils/containerTrips.js receiveEmpty), so the container moves to this branch's Container
 * Master. Its date is where Import Detention stops counting.
 */
const importDepotInSchema = new mongoose.Schema(
  {
    fromBranch: { type: String, required: true },
    bl: { type: ObjectId, required: true },
    blNo: { type: String, required: true },
    doNo: text(20),
    record: { type: ObjectId, required: true }, // the container's trip on the BL (in the exporting branch)
    newRecord: { type: ObjectId, ref: 'Container', required: true }, // the record started here
    containerNo: { type: String, required: true },
    size: text(4),
    containerType: text(6),
    emptyInDate: { type: Date, required: true },
    depot: { type: ObjectId, ref: 'Depot', required: true },
    depotName: text(100),
    condition: { type: String, enum: { values: CONDITIONS, message: 'Condition must be Sound or Damaged' }, default: 'SOUND' },
    remark: text(200),
    override: {
      reason: text(300), // Admin's reason for taking it in before the BL had a DO
      by: { type: ObjectId, ref: 'User', default: null },
    },
    createdBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
importDepotInSchema.index({ fromBranch: 1, record: 1 }, { unique: true });
importDepotInSchema.index({ fromBranch: 1, bl: 1 });

export default branchModel('ImportDepotIn', importDepotInSchema);
