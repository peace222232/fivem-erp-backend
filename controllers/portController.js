import Port, { PORT_TYPES } from '../models/Port.js';
import Agent from '../models/Agent.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery, paginate, pick } from '../utils/listQuery.js';

const EDITABLE = ['code', 'name', 'type', 'country'];
const SEARCH = ['code', 'name', 'country'];
const NAME_SORT = { name: 1 };
const COLLATION = { locale: 'en', numericOrdering: true };

const findOr404 = async (id) => {
  const port = await Port.findById(id);
  if (!port) throw new AppError('Port not found', 404);
  return port;
};

const typeFilter = (type) => (PORT_TYPES.includes(type) ? { type } : {});

/** Same code may exist once per type; say clearly which record already has it. */
async function checkUnique({ code, type }, excludeId) {
  const c = String(code || '').trim().toUpperCase();
  if (!c || !PORT_TYPES.includes(type)) return; // schema validation reports these
  const taken = await Port.findOne({ code: c, type, ...(excludeId ? { _id: { $ne: excludeId } } : {}) })
    .select('name')
    .lean();
  if (taken) throw new AppError(`${type} code ${c} already exists (${taken.name})`, 409);
}

/** GET /api/ports?search=&page=&limit=&type=Sea Port|ICD */
export const listPorts = asyncHandler(async (req, res) => {
  const q = parseListQuery(req.query, SEARCH);
  q.filter = { ...q.filter, ...typeFilter(req.query.type) };
  res.json(await paginate(Port, q, NAME_SORT));
});

/** GET /api/ports/options?type= — every port, small fields only, for dropdowns and pickers. */
export const portOptions = asyncHandler(async (req, res) => {
  const data = await Port.find(typeFilter(req.query.type))
    .select('code name type')
    .sort(NAME_SORT)
    .collation(COLLATION)
    .lean();
  res.json({ data, total: data.length });
});

export const getPort = asyncHandler(async (req, res) => {
  res.json(await findOr404(req.params.id));
});

export const createPort = asyncHandler(async (req, res) => {
  const data = pick(req.body, EDITABLE);
  await checkUnique(data);
  const port = await Port.create({ ...data, createdBy: req.user._id, updatedBy: req.user._id });
  res.status(201).json(port);
});

export const updatePort = asyncHandler(async (req, res) => {
  const port = await findOr404(req.params.id);
  const merged = { ...pick(port.toObject(), EDITABLE), ...pick(req.body, EDITABLE) };
  await checkUnique(merged, port._id);
  port.set(merged);
  port.updatedBy = req.user._id;
  await port.save();
  res.json(port);
});

/** DELETE (Admin): also removes the port from every agent that covered it. */
export const deletePort = asyncHandler(async (req, res) => {
  const port = await findOr404(req.params.id);
  const { modifiedCount } = await Agent.updateMany({ ports: port._id }, { $pull: { ports: port._id } });
  await port.deleteOne();
  const note = modifiedCount ? ` and removed from ${modifiedCount} agent${modifiedCount === 1 ? '' : 's'}` : '';
  res.json({ message: `${port.code} – ${port.name} deleted${note}` });
});
