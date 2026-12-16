import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { PHONE_REGEX, EMAIL_REGEX } from '../utils/validators.js';

// Optional: an empty value passes `match`.
const optional = (re, message) => ({ type: String, trim: true, default: '', match: [re, message] });

// Depot Master: container depots, each at one location from Port Master.
// A booking line can only use a depot at the booking's Port of Loading.
const depotSchema = new mongoose.Schema(
  {
    name: { type: String, required: [true, 'Depot Name is required'], trim: true, uppercase: true, maxlength: 100 },
    location: { type: mongoose.Schema.Types.ObjectId, ref: 'Port', required: [true, 'Location is required'] },
    address: { type: String, trim: true, maxlength: 300, default: '' },
    phone: optional(PHONE_REGEX, 'Phone is not a valid phone number'),
    email: { ...optional(EMAIL_REGEX, 'Email is not a valid email'), lowercase: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

// The same depot name may be used once per location.
depotSchema.index({ location: 1, name: 1 }, { unique: true });

export default branchModel('Depot', depotSchema);
