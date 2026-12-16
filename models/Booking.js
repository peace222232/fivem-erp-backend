import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';

const { ObjectId } = mongoose.Schema.Types;

export const PAYMODES = ['Prepaid', 'Collect'];
export const TARIFFS = ['$', 'C']; // $ = invoice in dollars, C = local currency of the Port of Loading
export const BOOKING_STATUSES = ['Pending', 'Done', 'Cancelled'];
export const SIZES = ['20', '40'];
export const CONTAINER_TYPES = ['DC', 'DV', 'FR', 'GP', 'GV', 'HC', 'HD', 'HQ', 'ISO', 'OT', 'RF', 'SD', 'SR'];
export const CONTAINER_STATUSES = ['FCL', 'LCL', 'MTY'];
export const COMMODITIES = ['General', 'Hazardous', 'ODC'];
export const CURRENCIES = TARIFFS;
export const BL_PREFIX_LINE = 'FIVEM SHIPPING';
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const DO_NO_RE = /^[A-Za-z0-9/-]{1,20}$/;

const text = (max = 100) => ({ type: String, trim: true, maxlength: max, default: '' });
const time = { type: String, trim: true, default: '', match: [TIME_RE, 'Time must be HH:MM (24-hour)'] };
const optionalNumber = (label) => ({ type: Number, min: [0, `${label} cannot be negative`], default: null });

// A place on the route (port or ICD) and the agent chosen for it.
const leg = new mongoose.Schema(
  { place: { type: ObjectId, ref: 'Port', default: null }, agent: { type: ObjectId, ref: 'Agent', default: null } },
  { _id: false }
);

// One "Vessel Details" row: a vessel/voyage with a quantity of one container size and type.
const lineSchema = new mongoose.Schema({
  vessel: { type: ObjectId, ref: 'Vessel', required: [true, 'Vessel is required'] },
  voyage: { ...text(30), required: [true, 'Voyage is required'] },
  gateOfPort: text(60),
  lineCode: text(30),
  viaNo: text(30),
  rotNo: text(30),
  eta: { type: Date, default: null },
  etd: { type: Date, default: null },
  ita: { type: Date, default: null },
  cutOffDate: { type: Date, default: null },
  cutOffTime: time,
  docCutDate: { type: Date, default: null },
  docCutTime: time,
  siCutDate: { type: Date, default: null },
  siCutTime: time,
  loadlistCutDate: { type: Date, default: null },
  loadlistCutTime: time,
  carrierId: { type: ObjectId, ref: 'Carrier', default: null },
  carrier: text(80), // typed text from before Carrier Master; kept only to show old bookings
  quantity: {
    type: Number,
    required: [true, 'Quantity is required'],
    min: [1, 'Quantity must be at least 1'],
    validate: { validator: Number.isInteger, message: 'Quantity must be a whole number' },
  },
  size: { type: String, required: [true, 'Size is required'], enum: { values: SIZES, message: 'Size must be 20 or 40' } },
  containerType: {
    type: String,
    required: [true, 'Type is required'],
    enum: { values: CONTAINER_TYPES, message: 'Unknown container type' },
  },
  containerStatus: {
    type: String,
    required: [true, 'Status is required'],
    enum: { values: CONTAINER_STATUSES, message: 'Status must be FCL, LCL or MTY' },
  },
  noOfBl: {
    type: Number,
    min: [0, 'No. of BL cannot be negative'],
    default: null,
    validate: { validator: (v) => v == null || Number.isInteger(v), message: 'No. of BL must be a whole number' },
  },
  currency: { type: String, enum: { values: CURRENCIES, message: 'Currency must be $ or C' }, default: '$' },
  freightPerCont: optionalNumber('Freight/Cont'),
  weightPerCont: optionalNumber('Weight/Cont'),
  salesDiscount: optionalNumber('Sales Discount'),
  commodity: {
    type: String,
    enum: { values: COMMODITIES, message: 'Commodity must be General, Hazardous or ODC' },
    default: 'General',
  },
  imoClass: text(10), // only for Hazardous
  unNo: { ...text(4), match: [/^(\d{4})?$/, 'UN No. must be 4 digits'] }, // only for Hazardous
  commodityDescription: text(300),
  // Depot at the booking's Port of Loading (Depot Master). Container Depot Out takes containers from it.
  depotId: { type: ObjectId, ref: 'Depot', default: null },
  depot: text(100), // typed text from before Depot Master; kept only to show old bookings
  saCode: text(30),
  shipId: text(30),
  scnCode: text(30),
  portDoNo: text(30),
  shipperName: text(120),
  feederVessel: text(80),
  feederVoyage: text(30),
  feederEtd: { type: Date, default: null },
  containerLine: { ...text(80), default: BL_PREFIX_LINE },
  remarks: text(300),
});

lineSchema.pre('validate', function hazardousOnly(next) {
  if (this.commodity === 'Hazardous') {
    if (!this.imoClass) this.invalidate('imoClass', 'Class is required for hazardous cargo');
    if (!this.unNo) this.invalidate('unNo', 'UN No. is required for hazardous cargo');
  } else {
    this.imoClass = '';
    this.unNo = '';
  }
  next();
});

const bookingSchema = new mongoose.Schema(
  {
    bookingNo: { type: String, required: true, unique: true },
    bookingDate: { type: Date, required: [true, 'Booking Date is required'] },
    doValidity: { type: Date, default: null },
    salesperson: { type: ObjectId, ref: 'SalesPricingPerson', required: [true, 'Salesperson is required'] },
    rateAgreedBy: { type: ObjectId, ref: 'SalesPricingPerson', required: [true, 'Rate Agreed By is required'] },
    bookingParty: { type: ObjectId, ref: 'Client', required: [true, 'Booking Party is required'] },
    attention: text(100),
    exportLineDetention: optionalNumber('Export Line Detention'),
    importLineDetention: optionalNumber('Import Line Detention'),
    exportDemurrage: optionalNumber('Export Demurrage'),
    importDemurrage: optionalNumber('Import Demurrage'),
    portnetRefNo: text(40),
    blPrefixLine: { type: String, default: BL_PREFIX_LINE },
    paymode: { type: String, enum: { values: PAYMODES, message: 'Paymode must be Prepaid or Collect' }, default: 'Prepaid' },
    detnTariff: { type: String, enum: { values: TARIFFS, message: 'Detn. Tariff must be $ or C' }, default: '$' },

    inlandFrom: { type: leg, default: () => ({}) },
    portOfLoading: { type: leg, default: () => ({}) },
    transhipment1: { type: leg, default: () => ({}) },
    transhipment2: { type: leg, default: () => ({}) },
    transhipment3: { type: leg, default: () => ({}) },
    portOfDestination: { type: leg, default: () => ({}) },
    inlandTo: { type: leg, default: () => ({}) },
    deliveryAgent: { type: ObjectId, ref: 'Agent', default: null },

    // GENERATE REF. gives a 5-digit number; GENERATE DO NO copies it into DO No, which stays editable.
    refNo: { type: String, match: [/^\d{5}$/, 'Ref No must be 5 digits'] },
    doNo: { type: String, trim: true, uppercase: true, match: [DO_NO_RE, 'DO No may use letters, digits, / and - (max 20)'] },
    lines: { type: [lineSchema], default: [] },

    status: { type: String, enum: { values: BOOKING_STATUSES, message: 'Unknown booking status' }, default: 'Pending' },
    statusRemarks: text(500),
    srrNote: text(2000), // internal note for the destination office; never emailed
    // First time the CRO (DO) PDF was downloaded, and by whom: the "DO (CRO) issued" step of Booking 360.
    croIssuedAt: { type: Date, default: null },
    croIssuedBy: { type: ObjectId, ref: 'User', default: null },
    createdBy: { type: ObjectId, ref: 'User' },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

// Ref No and DO No are optional, but once given they must be unique.
bookingSchema.index({ refNo: 1 }, { unique: true, partialFilterExpression: { refNo: { $type: 'string' } } });
bookingSchema.index({ doNo: 1 }, { unique: true, partialFilterExpression: { doNo: { $type: 'string' } } });
bookingSchema.index({ bookingDate: -1, createdAt: -1 });
bookingSchema.index({ bookingParty: 1 });

export default branchModel('Booking', bookingSchema);
