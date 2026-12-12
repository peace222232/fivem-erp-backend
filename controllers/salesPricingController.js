import SalesPricingPerson, { ROLES, EMAIL_RE } from '../models/SalesPricingPerson.js';
import { nextCode } from '../models/Counter.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery, paginate, pick } from '../utils/listQuery.js';

const EDITABLE = ['name', 'designation', 'email', 'role'];
const SEARCH = ['employeeCode', 'name', 'designation', 'email', 'role'];
const CODE_PREFIX = 'SP';

const findOr404 = async (id) => {
  const doc = await SalesPricingPerson.findById(id);
  if (!doc) throw new AppError('Person not found', 404);
  return doc;
};

const clean = (v) => (v === undefined || v === null ? '' : String(v).trim());

/** Checks the four fields, so a failed save never uses up an Employee Code. */
async function checkFields(data, excludeId) {
  const errors = [];
  if (!clean(data.name)) errors.push('Name is required');
  if (!clean(data.designation)) errors.push('Designation is required');
  const email = clean(data.email).toLowerCase();
  if (!email) errors.push('Email ID is required');
  else if (!EMAIL_RE.test(email)) errors.push('Email ID is not a valid email address');
  if (!ROLES.includes(data.role)) errors.push('Role must be Salesperson, Pricing or Both');
  if (errors.length) throw new AppError(errors.join(', '), 400, errors);

  const taken = await SalesPricingPerson.findOne({ email, ...(excludeId ? { _id: { $ne: excludeId } } : {}) })
    .select('employeeCode name')
    .lean();
  if (taken) throw new AppError(`Email ID ${email} is already used by ${taken.employeeCode} – ${taken.name}`, 409);
}

/**
 * GET /api/sales-pricing?search=&page=&limit=&role=
 * role=Salesperson or role=Pricing also includes people marked Both (for booking dropdowns later).
 */
export const listPeople = asyncHandler(async (req, res) => {
  const q = parseListQuery(req.query, SEARCH);
  const role = req.query.role;
  if (role === 'Salesperson' || role === 'Pricing') {
    q.filter = { $and: [q.filter, { role: { $in: [role, 'Both'] } }] };
  }
  res.json(await paginate(SalesPricingPerson, q, { employeeCode: 1 }));
});

export const getPerson = asyncHandler(async (req, res) => {
  res.json(await findOr404(req.params.id));
});

export const createPerson = asyncHandler(async (req, res) => {
  const data = pick(req.body, EDITABLE);
  await checkFields(data);
  const person = await SalesPricingPerson.create({
    ...data,
    employeeCode: await nextCode('salesPricing', CODE_PREFIX),
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });
  res.status(201).json(person);
});

export const updatePerson = asyncHandler(async (req, res) => {
  const person = await findOr404(req.params.id);
  const merged = { ...pick(person.toObject(), EDITABLE), ...pick(req.body, EDITABLE) };
  await checkFields(merged, person._id);
  person.set(merged);
  person.updatedBy = req.user._id;
  await person.save();
  res.json(person);
});

export const deletePerson = asyncHandler(async (req, res) => {
  const person = await findOr404(req.params.id);
  await person.deleteOne();
  res.json({ message: `${person.employeeCode} – ${person.name} deleted` });
});
