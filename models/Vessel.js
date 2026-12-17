import mongoose from 'mongoose';
import { isValidIMO } from '../utils/validators.js';

const vesselSchema = new mongoose.Schema(
  {
    vesselCode: {
      type: String,
      required: [true, 'Vessel Code is required'],
      unique: true,
      trim: true,
      uppercase: true,
    },
    vesselName: { type: String, required: [true, 'Vessel Name is required'], trim: true, uppercase: true },
    imoCode: {
      type: String,
      trim: true,
      default: '',
      validate: {
        validator: (v) => !v || isValidIMO(v),
        message: 'IMO Code must be a valid 7-digit IMO number',
      },
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

vesselSchema.index({ vesselName: 1 });

// Shared by every branch (one list for Mumbai and Dubai), kept in the main database.
export default mongoose.model('Vessel', vesselSchema);
