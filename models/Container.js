import mongoose from 'mongoose';
import { SIZES, CONTAINER_TYPES, BL_PREFIX_LINE } from './Booking.js';
import { containerNoProblem } from '../utils/validators.js';

const { ObjectId } = mongoose.Schema.Types;

export const CONTAINER_STOCK_STATUSES = ['Available', 'Depot Out'];
export const CONTAINER_LINE = BL_PREFIX_LINE; // every container is FIVEM's own

// Container Master: FIVEM's own containers and where each one is.
// Available = empty in its depot. Depot Out = taken out of the depot for a booking line
// (Export → Container Depot Out); the booking fields below say which one.
const containerSchema = new mongoose.Schema(
  {
    containerNo: {
      type: String,
      required: [true, 'Container No is required'],
      unique: true,
      trim: true,
      uppercase: true,
      validate: { validator: (v) => !containerNoProblem(v), message: (p) => containerNoProblem(p.value) },
    },
    size: { type: String, required: [true, 'Size is required'], enum: { values: SIZES, message: 'Size must be 20 or 40' } },
    containerType: {
      type: String,
      required: [true, 'Type is required'],
      enum: { values: CONTAINER_TYPES, message: 'Unknown container type' },
    },
    depot: { type: ObjectId, ref: 'Depot', required: [true, 'Depot is required'] },
    line: { type: String, default: CONTAINER_LINE },
    purchaseDate: { type: Date, required: [true, 'Purchase Date is required'] },
    inDate: { type: Date, required: [true, 'In Date is required'] },

    status: { type: String, enum: CONTAINER_STOCK_STATUSES, default: 'Available' },
    booking: { type: ObjectId, ref: 'Booking', default: null },
    bookingLine: { type: ObjectId, default: null }, // _id of the booking's container line
    outDate: { type: Date, default: null },
    portDoNo: { type: String, trim: true, maxlength: 30, default: '' },
    outBy: { type: ObjectId, ref: 'User', default: null },

    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

// Finding available stock by depot, size and type; and the containers out for a booking.
containerSchema.index({ status: 1, depot: 1, size: 1, containerType: 1 });
containerSchema.index({ booking: 1, bookingLine: 1 });

export default mongoose.model('Container', containerSchema);
