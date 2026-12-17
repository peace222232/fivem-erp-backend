import mongoose from 'mongoose';
import { LOCATION_CODE_RE } from './Port.js';

// Agent Master: an agent and the ports / ICDs it covers. A booking shows a place's agents only.
const agentSchema = new mongoose.Schema(
  {
    agentCode: {
      type: String,
      required: [true, 'Agent Code is required'],
      unique: true,
      trim: true,
      uppercase: true,
      match: [LOCATION_CODE_RE, 'Agent Code may only use letters, digits, spaces and dashes (max 12)'],
    },
    agentName: { type: String, required: [true, 'Agent Name is required'], trim: true, maxlength: 120 },
    ports: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Port' }],
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

agentSchema.index({ ports: 1 });
agentSchema.index({ agentName: 1 });

// Shared by every branch (one list for Mumbai and Dubai), kept in the main database.
export default mongoose.model('Agent', agentSchema);
