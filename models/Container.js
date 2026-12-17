import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { SIZES, CONTAINER_TYPES, BL_PREFIX_LINE } from './Booking.js';
import { containerNoProblem } from '../utils/validators.js';

const { ObjectId } = mongoose.Schema.Types;

export const CONTAINER_STOCK_STATUSES = ['Available', 'Depot Out'];
// What the screens show. Port In and Sailed are steps after Depot Out: the status stays Depot Out (the container
// still belongs to its booking) and the dates below say how far it has gone.
export const CONTAINER_STAGES = ['Available', 'Depot Out', 'Port In', 'Sailed'];
export const containerStage = (c) => (c.status !== 'Depot Out' ? c.status : c.sailDate ? 'Sailed' : c.portInDate ? 'Port In' : 'Depot Out');
/** Mongo filter for one stage. */
export const stageFilter = (stage) =>
  ({
    Available: { status: 'Available' },
    'Depot Out': { status: 'Depot Out', portInDate: null },
    'Port In': { status: 'Depot Out', portInDate: { $ne: null }, sailDate: null },
    Sailed: { status: 'Depot Out', sailDate: { $ne: null } },
  })[stage];
export const CONTAINER_LINE = BL_PREFIX_LINE; // every container is FIVEM's own

/*
 * One record per trip. A container's current record is "live"; Import → Container Depot In (empty return) closes it
 * (live: false, kept as it was so old BLs and invoices still read its booking and sail dates) and starts a new live
 * record at the chosen depot, in that depot's branch. So a Mumbai container returned at a Dubai depot moves to
 * Dubai's Container Master. Only one live record per container number across all branches.
 */
export const LIVE = { live: { $ne: false } };

// Container Master: FIVEM's own containers and where each one is.
// Available = empty in its depot. Depot Out = taken out of the depot for a booking line
// (Export → Container Depot Out); the booking fields below say which one.
const containerSchema = new mongoose.Schema(
  {
    containerNo: {
      type: String,
      required: [true, 'Container No is required'],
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
    // Export → Container Port IN: the day it reached the port.
    portInDate: { type: Date, default: null },
    portInBy: { type: ObjectId, ref: 'User', default: null },
    // Export → Vessel Sailing: the day it sailed, and on which vessel and voyage (kept even if the booking changes later).
    sailDate: { type: Date, default: null },
    sailBy: { type: ObjectId, ref: 'User', default: null },
    sailVessel: { type: ObjectId, ref: 'Vessel', default: null },
    sailVoyage: { type: String, trim: true, default: '' },
    // Trips (see LIVE above).
    live: { type: Boolean, default: true },
    endedAt: { type: Date, default: null }, // the empty-return date that closed this trip
    endedIn: { type: String, default: '' }, // branch code where it was returned
    endedBy: { type: ObjectId, ref: 'User', default: null },
    cameFrom: { branch: { type: String, default: '' }, record: { type: ObjectId, default: null } }, // the trip before
    emptyInDate: { type: Date, default: null }, // when this record started by an empty return
    emptyInRef: { type: String, trim: true, default: '' }, // e.g. DO / BL no of that return

    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

// Finding available stock by depot, size and type; and the containers out for a booking.
containerSchema.index({ status: 1, depot: 1, size: 1, containerType: 1 });
containerSchema.index({ booking: 1, bookingLine: 1 });
containerSchema.index({ status: 1, portInDate: 1, sailDate: 1 });
// One live record per container number (past trips share the number).
containerSchema.index({ containerNo: 1 }, { name: 'containerNo_live_unique', unique: true, partialFilterExpression: { live: true } });

export default branchModel('Container', containerSchema);
