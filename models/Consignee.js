import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';
import { partyFields, partySchemaOptions } from './partyFields.js';

const consigneeSchema = new mongoose.Schema(
  {
    consigneeCode: { type: String, required: true, unique: true, trim: true },
    consigneeName: { type: String, required: [true, 'Consignee Name is required'], trim: true },
    contactNo: { type: String, trim: true, default: '' },
    serviceTaxNo: { type: String, trim: true, uppercase: true, default: '' },
    ...partyFields,
  },
  partySchemaOptions
);

consigneeSchema.index({ consigneeName: 1 });

export default branchModel('Consignee', consigneeSchema);
