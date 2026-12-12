import Carrier from '../models/Carrier.js';
import Booking from '../models/Booking.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery, paginate, pick } from '../utils/listQuery.js';

const EDITABLE = ['name', 'phone', 'email'];
const SEARCH = ['carrierCode', 'name', 'phone', 'email'];
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Words left out of the initials: company forms and small words.
const SKIP = new Set([
  'LLC', 'LTD', 'LIMITED', 'PTE', 'PVT', 'PRIVATE', 'CO', 'COMPANY', 'INC', 'CORP', 'CORPORATION', 'FZCO', 'FZE', 'FZ',
  'LLP', 'PLC', 'SA', 'AG', 'BV', 'GMBH', 'THE', 'OF', 'AND',
]);

/** Initials of the name, e.g. "Oman Container Line LLC" → OCL; a one-word name → its first 3 letters. */
export function baseCarrierCode(name) {
  const words = String(name).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const kept = words.filter((w) => !SKIP.has(w));
  const use = kept.length ? kept : words;
  if (!use.length) return 'CAR';
  return use.length === 1 ? use[0].slice(0, 3) : use.slice(0, 4).map((w) => w[0]).join('');
}

/** The base code, or the base code with the lowest free number after it (OCL, OCL2, OCL3…). */
async function freeCarrierCode(name) {
  const base = baseCarrierCode(name);
  const taken = new Set(
    await Carrier.find({ carrierCode: { $regex: `^${escapeRegex(base)}\\d*$` } }).distinct('carrierCode')
  );
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}${n}`)) return `${base}${n}`;
}

async function checkUniqueName(name, excludeId) {
  const n = String(name || '').trim();
  if (!n) return; // schema validation reports a missing name
  const taken = await Carrier.findOne({
    name: { $regex: `^${escapeRegex(n)}$`, $options: 'i' },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  })
    .select('carrierCode')
    .lean();
  if (taken) throw new AppError(`A carrier named "${n}" already exists (${taken.carrierCode})`, 409);
}

const findOr404 = async (id) => {
  const carrier = await Carrier.findById(id);
  if (!carrier) throw new AppError('Carrier not found', 404);
  return carrier;
};

/** GET /api/carriers?search=&page=&limit= */
export const listCarriers = asyncHandler(async (req, res) => {
  res.json(await paginate(Carrier, parseListQuery(req.query, SEARCH), { name: 1 }));
});

export const getCarrier = asyncHandler(async (req, res) => {
  res.json(await findOr404(req.params.id));
});

/** POST (Admin): the code is made from the name. */
export const createCarrier = asyncHandler(async (req, res) => {
  const data = pick(req.body, EDITABLE);
  await checkUniqueName(data.name);
  for (let attempt = 0; ; attempt++) {
    try {
      const carrier = await Carrier.create({
        ...data,
        carrierCode: await freeCarrierCode(data.name || ''),
        createdBy: req.user._id,
        updatedBy: req.user._id,
      });
      return res.status(201).json(carrier);
    } catch (err) {
      // Two carriers saved at the same moment may get the same code; take the next free one.
      if (err.code !== 11000 || !err.keyValue?.carrierCode || attempt >= 4) throw err;
    }
  }
});

/** PUT (Admin): name, phone and email. The code stays as it is. */
export const updateCarrier = asyncHandler(async (req, res) => {
  const carrier = await findOr404(req.params.id);
  const data = pick(req.body, EDITABLE);
  await checkUniqueName(data.name ?? carrier.name, carrier._id);
  carrier.set(data);
  carrier.updatedBy = req.user._id;
  await carrier.save();
  res.json(carrier);
});

/** DELETE (Admin): not while a booking line uses the carrier. */
export const deleteCarrier = asyncHandler(async (req, res) => {
  const carrier = await findOr404(req.params.id);
  const used = await Booking.countDocuments({ 'lines.carrierId': carrier._id });
  if (used) {
    throw new AppError(`${carrier.carrierCode} is used on ${used} booking${used === 1 ? '' : 's'} and cannot be deleted`, 409);
  }
  await carrier.deleteOne();
  res.json({ message: `${carrier.carrierCode} – ${carrier.name} deleted` });
});
