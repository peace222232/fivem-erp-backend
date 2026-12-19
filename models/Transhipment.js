import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';

const { ObjectId } = mongoose.Schema.Types;

export const TS_LEGS = ['transhipment1', 'transhipment2', 'transhipment3'];

// Transhipment → T/S Vessel Arrived and T/S Vessel Sailing: one record per container trip and transhipment port.
// Kept in the branch that owns the transhipment port (e.g. Dubai for Jebel Ali). The booking and the container
// belong to the branch that made the booking (fromBranch) and are never changed here.
const transhipmentSchema = new mongoose.Schema(
  {
    fromBranch: { type: String, required: true }, // the branch of the booking and container
    container: { type: ObjectId, required: true }, // the container trip record in fromBranch
    containerNo: { type: String, required: true },
    size: { type: String, default: '' },
    containerType: { type: String, default: '' },
    booking: { type: ObjectId, required: true }, // in fromBranch
    bookingNo: { type: String, default: '' },
    leg: { type: String, enum: TS_LEGS, required: true }, // which T/S box of the booking this port is
    tsPort: { type: ObjectId, ref: 'Port', required: true },

    // T/S Vessel Arrived: the vessel it came in on.
    arrVessel: { type: ObjectId, ref: 'Vessel', required: true },
    arrVoyage: { type: String, trim: true, default: '' },
    arrivedDate: { type: Date, required: true },
    arrivedBy: { type: ObjectId, ref: 'User' },

    // T/S Vessel Sailing: the next vessel it was loaded on.
    sailedDate: { type: Date, default: null }, // loading date
    sailedBy: { type: ObjectId, ref: 'User', default: null },
    nextVessel: { type: ObjectId, ref: 'Vessel', default: null },
    nextVoyage: { type: String, trim: true, uppercase: true, default: '' },
    operator: { type: ObjectId, ref: 'Carrier', default: null }, // Carrier Master of this branch
    destAgent: { type: ObjectId, ref: 'Agent', default: null },
    pod: { type: ObjectId, ref: 'Port', default: null },
  },
  { timestamps: true }
);
transhipmentSchema.index({ fromBranch: 1, container: 1, leg: 1 }, { unique: true });
transhipmentSchema.index({ arrVessel: 1, arrVoyage: 1 });

export default branchModel('Transhipment', transhipmentSchema);
