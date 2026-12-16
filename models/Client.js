import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { partyFields, partySchemaOptions } from './partyFields.js';

const clientSchema = new mongoose.Schema(
  {
    partyCode: { type: String, required: true, unique: true, trim: true },
    partyName: { type: String, required: [true, 'Party Name is required'], trim: true },
    ...partyFields,
  },
  partySchemaOptions
);

clientSchema.index({ partyName: 1 });

export default branchModel('Client', clientSchema);
