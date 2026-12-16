import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { PHONE_REGEX, EMAIL_REGEX } from '../utils/validators.js';

// Carrier Master: vessel operators, chosen on booking container lines.
// The code (e.g. OCL) is made from the name when the carrier is created and never changes.
const carrierSchema = new mongoose.Schema(
  {
    carrierCode: { type: String, required: true, unique: true, uppercase: true, trim: true },
    name: { type: String, required: [true, 'Name is required'], trim: true, maxlength: 100 },
    phone: {
      type: String,
      required: [true, 'Phone is required'],
      trim: true,
      match: [PHONE_REGEX, 'Phone is not a valid phone number'],
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      trim: true,
      lowercase: true,
      match: [EMAIL_REGEX, 'Email is not a valid email'],
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

carrierSchema.index({ name: 1 });

export default branchModel('Carrier', carrierSchema);
