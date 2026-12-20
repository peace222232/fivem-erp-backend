import ExchangeRate from '../models/ExchangeRate.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { blank, toDate, todayLocal, fmtDay } from '../utils/dates.js';
import { currentBranch } from '../utils/branchModel.js';

const WHO = [
  { path: 'createdBy', select: 'name' },
  { path: 'updatedBy', select: 'name' },
];

const rateOf = (v) => {
  if (blank(v)) throw new AppError('Rate is required');
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new AppError('Rate must be a number above 0');
  const max = currentBranch()?.maxRate ?? 1000;
  if (n > max) throw new AppError(`Rate must be below ${max.toLocaleString('en-US')}`);
  if (Math.abs(Math.round(n * 10000) - n * 10000) > 1e-6) throw new AppError('Rate can have at most 4 decimals');
  return n;
};

/** The rate for a day: that day's, or else the last one before it. */
export const rateOn = (day) => ExchangeRate.findOne({ date: { $lte: day } }).sort({ date: -1 }).populate(WHO);

const withFlag = (doc, day) => (doc ? { ...doc.toObject(), isSameDay: doc.date.getTime() === day.getTime() } : null);

export const listRates = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const today = todayLocal();
  const [data, total, current] = await Promise.all([
    ExchangeRate.find({}).sort({ date: -1 }).skip((page - 1) * limit).limit(limit).populate(WHO),
    ExchangeRate.countDocuments({}),
    rateOn(today),
  ]);
  res.json({ data, total, page, limit, pages: Math.max(Math.ceil(total / limit), 1), today, current: withFlag(current, today) });
});

/** GET /current?date=YYYY-MM-DD (default today): the rate an invoice of that date uses. */
export const currentRate = asyncHandler(async (req, res) => {
  const day = toDate(req.query.date, 'Date') || todayLocal();
  res.json({ date: day, rate: withFlag(await rateOn(day), day) });
});

export const createRate = asyncHandler(async (req, res) => {
  const b = req.body || {};
  const date = toDate(b.date, 'Date') || todayLocal();
  if (date > todayLocal()) throw new AppError('The date cannot be in the future');
  const usdInr = rateOf(b.usdInr);
  if (await ExchangeRate.exists({ date })) {
    throw new AppError(`A rate for ${fmtDay(date)} is already saved. Edit that one instead.`, 409);
  }
  const doc = await ExchangeRate.create({ date, usdInr, createdBy: req.user._id, updatedBy: req.user._id });
  res.status(201).json(await doc.populate(WHO));
});

export const updateRate = asyncHandler(async (req, res) => {
  const doc = await ExchangeRate.findById(req.params.id);
  if (!doc) throw new AppError('Rate not found', 404);
  doc.usdInr = rateOf(req.body?.usdInr);
  doc.updatedBy = req.user._id;
  await doc.save();
  res.json(await doc.populate(WHO));
});

export const deleteRate = asyncHandler(async (req, res) => {
  const doc = await ExchangeRate.findById(req.params.id);
  if (!doc) throw new AppError('Rate not found', 404);
  await doc.deleteOne();
  res.json({ message: `Rate for ${fmtDay(doc.date)} deleted` });
});
