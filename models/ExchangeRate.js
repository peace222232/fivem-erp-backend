import mongoose from 'mongoose';

// Exchange Rate master: one USD → INR rate per day, entered by Accounts. An invoice takes the rate of
// its bill date (or the last rate before it) and keeps its own copy, so later changes don't alter it.
const exchangeRateSchema = new mongoose.Schema(
  {
    date: { type: Date, required: [true, 'Date is required'], unique: true }, // midnight UTC of the India day
    usdInr: {
      type: Number,
      required: [true, 'Rate is required'],
      min: [1, 'Rate must be at least 1'],
      max: [1000, 'Rate must be below 1000'],
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export default mongoose.model('ExchangeRate', exchangeRateSchema);
