import mongoose from 'mongoose';
import { branchModel } from '../utils/branchModel.js';

// Exchange Rate master: one USD rate per day (USD → INR in Mumbai, AED in Dubai, IRR in Bandar Abbas; the field keeps its
// old name usdInr),, entered by Accounts. An invoice takes the rate of
// its bill date (or the last rate before it) and keeps its own copy, so later changes don't alter it.
const exchangeRateSchema = new mongoose.Schema(
  {
    date: { type: Date, required: [true, 'Date is required'], unique: true }, // midnight UTC of the India day
    usdInr: { // local currency for 1 USD: INR in Mumbai, AED in Dubai, IRR in Bandar Abbas
      type: Number,
      required: [true, 'Rate is required'],
      min: [1, 'Rate must be at least 1'],
      max: [1e7, 'Rate is too large'], // each branch's own limit (maxRate) is checked in the controller
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export default branchModel('ExchangeRate', exchangeRateSchema);
