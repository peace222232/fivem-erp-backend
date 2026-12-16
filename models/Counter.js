import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';

// Atomic sequence per key, used for auto codes like P0001 / C0001.
const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

const Counter = branchModel('Counter', counterSchema);

export async function nextCode(key, prefix, width = 4) {
  const { seq } = await Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return `${prefix}${String(seq).padStart(width, '0')}`;
}

export default Counter;
