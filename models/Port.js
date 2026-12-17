import mongoose from 'mongoose';

export const PORT_TYPES = ['Sea Port', 'ICD'];
// Usually a 5-letter UN/LOCODE (INNSA), sometimes with a suffix or a space (INBGK6, ICD DUBAI).
export const LOCATION_CODE_RE = /^[A-Z0-9][A-Z0-9 -]{0,11}$/;

// Port Master: sea ports and ICDs used on bookings (loading, transhipment, destination, inland).
const portSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      required: [true, 'Code is required'],
      trim: true,
      uppercase: true,
      match: [LOCATION_CODE_RE, 'Code may only use letters, digits, spaces and dashes (max 12)'],
    },
    name: { type: String, required: [true, 'Name is required'], trim: true, uppercase: true, maxlength: 100 },
    type: {
      type: String,
      required: [true, 'Type is required'],
      enum: { values: PORT_TYPES, message: 'Type must be Sea Port or ICD' },
    },
    country: { type: String, trim: true, maxlength: 60, default: '' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

// The same code may exist once as a Sea Port and once as an ICD (e.g. INDUR6).
portSchema.index({ code: 1, type: 1 }, { unique: true });
portSchema.index({ name: 1 });

// Shared by every branch (one list for Mumbai and Dubai), kept in the main database.
export default mongoose.model('Port', portSchema);
