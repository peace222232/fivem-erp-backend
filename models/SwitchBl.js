import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { CONTAINER_STATUSES } from './Booking.js';
import { BL_TYPES, BL_STATUSES, HOLD_STATUSES } from './BillOfLading.js';
import { TS_LEGS } from './Transhipment.js';

const { ObjectId } = mongoose.Schema.Types;

const text = (max = 100) => ({ type: String, trim: true, maxlength: max, default: '' });
const weight = (label) => ({ type: Number, min: [0, `${label} cannot be negative`], default: null });

// One container, copied from the 1st BL (its id is in the 1st BL's branch). The list never changes.
const containerSchema = new mongoose.Schema(
  {
    container: { type: ObjectId, required: true },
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
 * A Switch BL: new papers issued at the transhipment port for a 1st BL of any branch, with its own shipper,
 * POL, POD and vessel. Made and kept by the branch that owns the T/S port; one per 1st BL.
 * The 1st BL, its booking and containers stay in their own branch (fromBranch) and are only read.
 */
const switchBlSchema = new mongoose.Schema(
  {
    switchBlNo: { type: String, required: true, unique: true }, // FVM/SW/<T/S port>/<MMYY>/<running no>
    actBlNo: { ...text(40), uppercase: true },

    fromBranch: { type: String, required: true },
    firstBl: { type: ObjectId, required: true },
    firstBlNo: { type: String, required: true },
    booking: { type: ObjectId, required: true },
    bookingNo: { type: String, default: '' },
    leg: { type: String, enum: TS_LEGS, required: true },
    tsPort: { type: ObjectId, ref: 'Port', required: true },
    containers: { type: [containerSchema], default: [] },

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
    deliveryAgent: text(150), // "For delivery of goods please apply to"

    // Copied from T/S Vessel Sailing when empty; staff may type over them.
    vesselName: text(100),
    voyage: { ...text(40), uppercase: true },
    placeOfDischarge: text(100),

    placeOfAcceptance: text(100),
    portOfLoading: text(100),
    portOfDelivery: text(100),
    modeOfTransport: text(100),
    route: text(200),

    marksNos: text(2000),
    descriptionOfGoods: text(4000),
    packages: text(100),
    measurement: text(100),
    netWeight: text(60),
    grossWeight: text(60),
    cargoType: text(40),

    // The 1st BL's freight term and free days, as they were when the switch BL was made.
    doTerms: {
      type: new mongoose.Schema({ paymode: { type: String, default: '' }, freeDays: { type: Number, default: 0 } }, { _id: false }),
      default: null,
    },
    blDate: { type: Date, default: null },
    noOfOriginals: {
      type: Number,
      min: [0, 'No. of BLs cannot be negative'],
      max: [9, 'No. of BLs cannot be more than 9'],
      default: 3,
      validate: { validator: Number.isInteger, message: 'No. of BLs must be a whole number' },
    },
    freightPayableAt: text(100),
    freightAmount: text(100),
    placeOfIssue: text(100),
    dateOfIssue: { type: Date, default: null },

    finalAt: { type: Date, default: null },
    finalBy: { type: ObjectId, ref: 'User', default: null },
    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

switchBlSchema.pre('validate', function holdNeedsNote(next) {
  if (this.holdStatus === 'HOLD' && !this.holdNote) this.invalidate('holdNote', 'Write a note when the BL is on HOLD');
  next();
});

switchBlSchema.index({ fromBranch: 1, firstBl: 1 }, { unique: true });
switchBlSchema.index({ fromBranch: 1, booking: 1 });
switchBlSchema.index({ 'containers.container': 1 });
switchBlSchema.index({ createdAt: -1 });

export default branchModel('SwitchBl', switchBlSchema);
