import IncomeCharge from '../models/IncomeCharge.js';
import ExportInvoice from '../models/ExportInvoice.js';
import ImportInvoice from '../models/ImportInvoice.js';
import SwitchInvoice from '../models/SwitchInvoice.js';
import ImportDetention from '../models/ImportDetention.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery, pick } from '../utils/listQuery.js';
import { blank } from '../utils/dates.js';
import { INCOME_CHARGE_DEFAULTS } from '../utils/incomeChargeDefaults.js';
import { currentBranch } from '../utils/branchModel.js';

// Mumbai bills GST (with SAC codes); Dubai and Bandar Abbas bill VAT and have no SAC codes. gstPercent holds either.
const isVat = () => currentBranch()?.tax === 'VAT';
const taxLabel = () => (isVat() ? 'VAT %' : 'GST %');

const EDITABLE = ['code', 'description', 'unit', 'currency', 'gstPercent', 'sacCode', 'isActive', 'isOceanFreight'];
const SEARCH = ['code', 'description', 'sacCode'];

const findOr404 = async (id) => {
  const doc = await IncomeCharge.findById(id);
  if (!doc) throw new AppError('Charge not found', 404);
  return doc;
};

const gstOf = (v) => {
  if (blank(v)) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new AppError(`${taxLabel()} must be a number`);
  if (Math.abs(Math.round(n * 100) - n * 100) > 1e-6) throw new AppError(`${taxLabel()} can have at most 2 decimals`);
  return n;
};

/** Next free SYS code: one more than the highest SYS number in use. */
async function nextCode() {
  const codes = await IncomeCharge.find({ code: /^SYS\d+$/ }).select('code').lean();
  const max = codes.reduce((m, c) => Math.max(m, Number(c.code.slice(3))), 0);
  return `SYS${String(max + 1).padStart(3, '0')}`;
}

/** Fields from the form, cleaned. */
function fieldsFrom(body) {
  const f = pick(body || {}, EDITABLE);
  if (f.code !== undefined) f.code = String(f.code ?? '').trim();
  if (f.sacCode !== undefined) f.sacCode = isVat() ? '' : String(f.sacCode ?? '').trim();
  if (f.gstPercent !== undefined) f.gstPercent = gstOf(f.gstPercent);
  if (f.isActive !== undefined) f.isActive = Boolean(f.isActive);
  if (f.isOceanFreight !== undefined) f.isOceanFreight = Boolean(f.isOceanFreight);
  return f;
}

async function checkOceanFreight(doc) {
  if (!doc.isOceanFreight) return;
  if (!doc.isActive) throw new AppError('The Ocean Freight charge must stay active');
  const other = await IncomeCharge.findOne({ isOceanFreight: true, _id: { $ne: doc._id } }).select('code').lean();
  if (other) throw new AppError(`${other.code} is already the Ocean Freight charge. Only one charge can be.`);
}

export const listIncomeCharges = asyncHandler(async (req, res) => {
  const { filter, page, limit, skip } = parseListQuery(req.query, SEARCH);
  if (req.query.active === 'true') filter.isActive = true;
  if (req.query.active === 'false') filter.isActive = false;
  const [data, total, all, active] = await Promise.all([
    IncomeCharge.find(filter).sort({ code: 1 }).collation({ locale: 'en', numericOrdering: true }).skip(skip).limit(limit),
    IncomeCharge.countDocuments(filter),
    IncomeCharge.estimatedDocumentCount(),
    IncomeCharge.countDocuments({ isActive: true }),
  ]);
  res.json({ data, total, page, limit, pages: Math.max(Math.ceil(total / limit), 1), counts: { all, active }, nextCode: await nextCode() });
});

export const createIncomeCharge = asyncHandler(async (req, res) => {
  const f = fieldsFrom(req.body);
  if (!f.code) f.code = await nextCode();
  if (f.gstPercent === undefined) f.gstPercent = currentBranch()?.defaultTaxPercent ?? 18;
  const doc = new IncomeCharge({ ...f, createdBy: req.user._id, updatedBy: req.user._id });
  await checkOceanFreight(doc);
  await doc.save();
  res.status(201).json(doc);
});

export const updateIncomeCharge = asyncHandler(async (req, res) => {
  const doc = await findOr404(req.params.id);
  const f = fieldsFrom(req.body);
  if (f.code === '') throw new AppError('Code is required');
  doc.set(f);
  doc.updatedBy = req.user._id;
  await checkOceanFreight(doc);
  await doc.save();
  res.json(doc);
});

export const deleteIncomeCharge = asyncHandler(async (req, res) => {
  const doc = await findOr404(req.params.id);
  if (doc.isOceanFreight) throw new AppError('The Ocean Freight charge cannot be deleted. Mark another charge as Ocean Freight first.');
  if ((await ExportInvoice.exists({ 'lines.charge': doc._id })) || (await ImportInvoice.exists({ 'lines.charge': doc._id })) || (await ImportDetention.exists({ 'lines.charge': doc._id })) || (await SwitchInvoice.exists({ 'lines.charge': doc._id }))) {
    throw new AppError(`${doc.code} is used on invoices, so it cannot be deleted. Edit it and switch it off instead.`, 409);
  }
  await doc.deleteOne();
  res.json({ message: `Charge ${doc.code} – ${doc.description} deleted` });
});

/** One-time: fills an empty Income Master with the starting list. */
export const loadDefaultCharges = asyncHandler(async (req, res) => {
  if (await IncomeCharge.estimatedDocumentCount()) {
    throw new AppError('The Income Master already has charges. The starting list can only be loaded into an empty list.', 409);
  }
  // Dubai: every charge starts at VAT 5%, Bandar Abbas: 10% (changeable per charge here, and per line on each invoice), no SAC.
  const vat = isVat() ? { gstPercent: currentBranch().defaultTaxPercent, sacCode: '' } : {};
  const docs = INCOME_CHARGE_DEFAULTS.map((d) => ({ ...d, ...vat, createdBy: req.user._id, updatedBy: req.user._id }));
  await IncomeCharge.insertMany(docs);
  res.status(201).json({ message: `${docs.length} charges added to the Income Master`, count: docs.length });
});
