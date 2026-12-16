import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';

export const UNITS = ['CONT', 'DOCS']; // CONT = per container, DOCS = once per BL
export const CHARGE_CURRENCIES = ['C', '$']; // C = the branch's own currency (INR in Mumbai, AED in Dubai), $ = US dollar
export const CHARGE_CODE_RE = /^[A-Z0-9-]{2,12}$/;
export const SAC_RE = /^\d{6}$/;

// Income Master: the charges an invoice can bill (THC, BL Charges, Seal…). Every active charge is
// listed on an export invoice; the rate is typed on the invoice itself.
const incomeChargeSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      required: [true, 'Code is required'],
      unique: true,
      trim: true,
      uppercase: true,
      match: [CHARGE_CODE_RE, 'Code may only use letters, digits and dashes (2 to 12)'],
    },
    description: {
      type: String,
      required: [true, 'Description is required'],
      unique: true,
      trim: true,
      uppercase: true,
      maxlength: [80, 'Description must be at most 80 characters'],
    },
    unit: { type: String, enum: { values: UNITS, message: 'Unit must be CONT or DOCS' }, default: 'CONT' },
    currency: { type: String, enum: { values: CHARGE_CURRENCIES, message: 'Currency must be C or $' }, default: 'C' },
    gstPercent: { // GST % in Mumbai, VAT % in Dubai
      type: Number,
      default: 18,
      min: [0, 'Tax % cannot be below 0'],
      max: [40, 'Tax % cannot be above 40'],
    },
    sacCode: { type: String, trim: true, default: '', match: [/^(\d{6})?$/, 'SAC Code must be 6 digits'] },
    isActive: { type: Boolean, default: true },
    // The Ocean Freight line, filled from the DO's freight when the Paymode is Prepaid. Only one.
    isOceanFreight: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

incomeChargeSchema.index({ isOceanFreight: 1 }, { unique: true, partialFilterExpression: { isOceanFreight: true } });

export default branchModel('IncomeCharge', incomeChargeSchema);
