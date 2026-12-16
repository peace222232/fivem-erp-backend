import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { CONTAINER_STATUSES } from './Booking.js';

const { ObjectId } = mongoose.Schema.Types;

export const BL_TYPES = ['DRAFT', 'RFS', 'SOB']; // RFS = Received for Shipment, SOB = Shipped on Board
export const BL_STATUSES = ['Accepted', 'Surrender', 'Seaway'];
export const HOLD_STATUSES = ['RELEASE', 'HOLD'];

const text = (max = 100) => ({ type: String, trim: true, maxlength: max, default: '' });
const weight = (label) => ({ type: Number, min: [0, `${label} cannot be negative`], default: null });

// One container on the BL. Container No, size and type are copied from Container Master when it is added.
const blContainerSchema = new mongoose.Schema(
  {
    container: { type: ObjectId, ref: 'Container', required: true },
    containerNo: { type: String, required: true },
    size: text(4),
    containerType: text(6),
    agentSeal: text(30),
    customsSeal: text(30),
    pieces: { ...weight('Pieces'), validate: { validator: (v) => v == null || Number.isInteger(v), message: 'Pieces must be a whole number' } },
    cargoStatus: { type: String, enum: { values: CONTAINER_STATUSES, message: 'Status must be FCL, LCL or MTY' }, default: 'FCL' },
    tareWeight: weight('Tare Weight'),
    netWeight: weight('Net Weight'),
    grossWeight: weight('Gross Weight'),
  },
  { _id: false }
);

/**
 * A Bill of Lading. Made on Split or Merge BL from containers already taken out at Container Depot Out
 * for one booking, then filled in on the Bill of Lading page. Party and cargo boxes are free text, as printed.
 */
const billOfLadingSchema = new mongoose.Schema(
  {
    blNo: { type: String, required: true, unique: true }, // FVM/<POL>/<MMYY>/<running no>
    actBlNo: { ...text(40), uppercase: true },
    booking: { type: ObjectId, ref: 'Booking', required: true, index: true },
    containers: { type: [blContainerSchema], default: [] },

    blType: { type: String, enum: { values: BL_TYPES, message: 'BL Type must be DRAFT, RFS or SOB' }, default: 'DRAFT' },
    blStatus: { type: String, enum: { values: BL_STATUSES, message: 'BL Status must be Accepted, Surrender or Seaway' }, default: 'Accepted' },
    holdStatus: { type: String, enum: { values: HOLD_STATUSES, message: 'Release / Hold must be RELEASE or HOLD' }, default: 'RELEASE' },
    holdNote: text(1000),

    shipper: text(150),
    shipperAddress: text(600),
    consignee: text(150),
    consigneeAddress: text(600),
    consigneeEmail: text(200),
    notify: text(800),
    notifyEmail: text(200),

    placeOfAcceptance: text(100),
    portOfLoading: text(100),
    placeOfDischarge: text(100),
    portOfDelivery: text(100),
    modeOfTransport: text(100),
    route: text(200),

    marksNos: text(2000),
    descriptionOfGoods: text(4000),
    packages: text(100),
    measurement: text(100),
    netWeight: text(60),
    grossWeight: text(60),

    blDate: { type: Date, default: null },
    noOfOriginals: {
      type: Number,
      min: [0, 'No. of BLs cannot be negative'],
      max: [9, 'No. of BLs cannot be more than 9'],
      default: 3,
      validate: { validator: Number.isInteger, message: 'No. of BLs must be a whole number' },
    },
    freightPayableAt: text(100),
    // No longer typed: the BL prints the DO's Import Line Detn. instead (see doTerms). Kept for old BLs.
    freeDaysAtPod: text(60),
    // The DO's Paymode and Import Line Detn. as they were when the BL became SOB. Before SOB the BL follows the DO;
    // after, only Admin can take them from the DO again.
    doTerms: {
      type: new mongoose.Schema(
        { paymode: { type: String, default: '' }, freeDays: { type: Number, default: 0 }, lockedAt: { type: Date, default: null } },
        { _id: false }
      ),
      default: null,
    },
    freightAmount: text(100),
    placeOfIssue: text(100),
    dateOfIssue: { type: Date, default: null },

    // When the BL first left DRAFT (RFS or SOB) and who did it: the "Final BL issued" step of Booking 360.
    // Empty for BLs made final before this was recorded, and cleared if the BL goes back to DRAFT.
    finalAt: { type: Date, default: null },
    finalBy: { type: ObjectId, ref: 'User', default: null },
    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

billOfLadingSchema.pre('validate', function holdNeedsNote(next) {
  if (this.holdStatus === 'HOLD' && !this.holdNote) this.invalidate('holdNote', 'Write a note when the BL is on HOLD');
  next();
});

// A container can be on only one BL.
billOfLadingSchema.index({ 'containers.container': 1 }, { unique: true, partialFilterExpression: { 'containers.container': { $exists: true } } });
billOfLadingSchema.index({ createdAt: -1 });

export default branchModel('BillOfLading', billOfLadingSchema);
