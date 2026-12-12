import crypto from 'node:crypto';
import mongoose from 'mongoose';
import Booking, { BL_PREFIX_LINE } from '../models/Booking.js';
import Port from '../models/Port.js';
import Agent from '../models/Agent.js';
import Client from '../models/Client.js';
import Vessel from '../models/Vessel.js';
import SalesPricingPerson from '../models/SalesPricingPerson.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';

const COLLATION = { locale: 'en', numericOrdering: true };
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Route legs, the label used in messages, and the kind of place each one takes.
export const LEGS = [
  ['inlandFrom', 'Inland From', 'ICD'],
  ['portOfLoading', 'Port of Loading', 'Sea Port'],
  ['transhipment1', 'Transhipment 1', 'Sea Port'],
  ['transhipment2', 'Transhipment 2', 'Sea Port'],
  ['transhipment3', 'Transhipment 3', 'Sea Port'],
  ['portOfDestination', 'Port of Destination', 'Sea Port'],
  ['inlandTo', 'Inland To', 'ICD'],
];
const REQUIRED_LEGS = ['portOfLoading', 'portOfDestination'];

const HEADER_TEXT = ['attention', 'portnetRefNo', 'paymode', 'detnTariff', 'status', 'statusRemarks', 'srrNote'];
const HEADER_NUMBERS = ['exportLineDetention', 'importLineDetention', 'exportDemurrage', 'importDemurrage'];
const LINE_TEXT = [
  'voyage', 'gateOfPort', 'lineCode', 'viaNo', 'rotNo', 'cutOffTime', 'docCutTime', 'siCutTime', 'loadlistCutTime',
  'carrier', 'size', 'containerType', 'containerStatus', 'currency', 'commodity', 'imoClass', 'unNo',
  'commodityDescription', 'depot', 'saCode', 'shipId', 'scnCode', 'portDoNo', 'shipperName', 'feederVessel',
  'feederVoyage', 'containerLine', 'remarks',
];
const LINE_DATES = ['eta', 'etd', 'ita', 'cutOffDate', 'docCutDate', 'siCutDate', 'loadlistCutDate', 'feederEtd'];
const LINE_NUMBERS = ['quantity', 'noOfBl', 'freightPerCont', 'weightPerCont', 'salesDiscount'];

/* ---------- input cleaning ---------- */

const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const str = (v) => (blank(v) ? '' : String(v).trim());

/** Accepts YYYY-MM-DD (from a date picker) or a full ISO date; stores midnight UTC of that day. */
function toDate(v, label) {
  if (blank(v)) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : new Date(NaN);
  if (Number.isNaN(d.getTime()) || (m && d.getUTCDate() !== +m[3])) throw new AppError(`${label} is not a valid date`);
  return d;
}

function toNumber(v, label) {
  if (blank(v)) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new AppError(`${label} must be a number`);
  return n;
}

function toId(v, label) {
  if (blank(v)) return null;
  const id = typeof v === 'object' && v._id ? v._id : v;
  if (!mongoose.isValidObjectId(id)) throw new AppError(`${label} is not valid`);
  return String(id);
}

const LABELS = {
  eta: 'ETA', etd: 'ETD', ita: 'ITA', cutOffDate: 'Cut Off date', docCutDate: 'Doc Cut date', siCutDate: 'SI Cut date',
  loadlistCutDate: 'Loadlist Cut date', feederEtd: 'Feeder ETD', quantity: 'Quantity', noOfBl: 'No. of BL',
  freightPerCont: 'Freight/Cont', weightPerCont: 'Weight/Cont', salesDiscount: 'Sales Discount',
  exportLineDetention: 'Export Line Detention', importLineDetention: 'Import Line Detention',
  exportDemurrage: 'Export Demurrage', importDemurrage: 'Import Demurrage',
};

function cleanLine(raw, i) {
  if (!raw || typeof raw !== 'object') throw new AppError(`Container line ${i + 1} is not valid`);
  const where = (label) => `Line ${i + 1}: ${label}`;
  const line = { vessel: toId(raw.vessel, where('Vessel')) };
  for (const k of LINE_TEXT) if (raw[k] !== undefined) line[k] = str(raw[k]);
  for (const k of LINE_DATES) line[k] = toDate(raw[k], where(LABELS[k]));
  for (const k of LINE_NUMBERS) line[k] = toNumber(raw[k], where(LABELS[k]));
  if (raw._id && mongoose.isValidObjectId(raw._id)) line._id = raw._id;
  if (line.unNo) line.unNo = line.unNo.replace(/^UN\s*/i, '');
  if (!line.containerLine) line.containerLine = BL_PREFIX_LINE;
  return line;
}

/** Builds the stored booking from the posted form. Unknown fields are ignored. */
function cleanBooking(body) {
  const b = {
    bookingDate: toDate(body.bookingDate, 'Booking Date'),
    doValidity: toDate(body.doValidity, 'DO Validity'),
    salesperson: toId(body.salesperson, 'Salesperson'),
    rateAgreedBy: toId(body.rateAgreedBy, 'Rate Agreed By'),
    bookingParty: toId(body.bookingParty, 'Booking Party'),
    deliveryAgent: toId(body.deliveryAgent, 'Delivery Agent'),
    blPrefixLine: BL_PREFIX_LINE,
    refNo: str(body.refNo) || undefined,
    doNo: str(body.doNo).toUpperCase() || undefined,
  };
  for (const k of HEADER_TEXT) if (body[k] !== undefined) b[k] = str(body[k]);
  for (const k of HEADER_NUMBERS) b[k] = toNumber(body[k], LABELS[k]);
  for (const [key, label] of LEGS) {
    const leg = body[key] || {};
    b[key] = { place: toId(leg.place, label), agent: toId(leg.agent, `${label} agent`) };
  }
  if (body.lines !== undefined && !Array.isArray(body.lines)) throw new AppError('Container lines must be a list');
  b.lines = (body.lines || []).map(cleanLine);
  return b;
}

/* ---------- checks against the masters ---------- */

async function checkReferences(b, excludeId) {
  const errors = [];

  if (b.doValidity && b.bookingDate && b.doValidity < b.bookingDate) errors.push('DO Validity cannot be before the Booking Date');
  if (b.lines.length && !b.doNo) errors.push('Generate the DO No before adding container lines');

  const [salesperson, pricing, party] = await Promise.all([
    b.salesperson && SalesPricingPerson.findById(b.salesperson).select('role').lean(),
    b.rateAgreedBy && SalesPricingPerson.findById(b.rateAgreedBy).select('role').lean(),
    b.bookingParty && Client.exists({ _id: b.bookingParty }),
  ]);
  if (b.salesperson && !salesperson) errors.push('The chosen Salesperson no longer exists');
  else if (salesperson && salesperson.role === 'Pricing') errors.push('The chosen Salesperson is set up as Pricing only');
  if (b.rateAgreedBy && !pricing) errors.push('The chosen Rate Agreed By person no longer exists');
  else if (pricing && pricing.role === 'Salesperson') errors.push('Rate Agreed By must be a Pricing person');
  if (b.bookingParty && !party) errors.push('The chosen Booking Party no longer exists');

  // Places: right kind (Sea Port / ICD), and each agent must cover its place.
  const placeIds = LEGS.map(([k]) => b[k].place).filter(Boolean);
  const agentIds = [...LEGS.map(([k]) => b[k].agent), b.deliveryAgent].filter(Boolean);
  const [ports, agents] = await Promise.all([
    Port.find({ _id: { $in: placeIds } }).select('type name').lean(),
    Agent.find({ _id: { $in: agentIds } }).select('ports agentName').lean(),
  ]);
  const portById = new Map(ports.map((p) => [String(p._id), p]));
  const agentById = new Map(agents.map((a) => [String(a._id), a]));

  for (const [key, label, kind] of LEGS) {
    const { place, agent } = b[key];
    if (!place) {
      if (REQUIRED_LEGS.includes(key)) errors.push(`${label} is required`);
      if (agent) errors.push(`Choose the ${label} before its agent`);
      continue;
    }
    const port = portById.get(place);
    if (!port) { errors.push(`The chosen ${label} no longer exists`); continue; }
    if (port.type !== kind) errors.push(`${label} must be ${kind === 'ICD' ? 'an ICD' : 'a sea port'}`);
    if (agent) {
      const a = agentById.get(agent);
      if (!a) errors.push(`The chosen ${label} agent no longer exists`);
      else if (!a.ports.some((p) => String(p) === place)) errors.push(`${a.agentName} does not cover ${port.name} (${label})`);
    }
  }
  if (b.deliveryAgent && !agentById.has(b.deliveryAgent)) errors.push('The chosen Delivery Agent no longer exists');

  const vesselIds = [...new Set(b.lines.map((l) => l.vessel).filter(Boolean))];
  if (vesselIds.length && (await Vessel.countDocuments({ _id: { $in: vesselIds } })) !== vesselIds.length) {
    errors.push('A vessel on one of the container lines no longer exists');
  }

  // Ref No / DO No: unique across all bookings, with a message naming the other booking.
  const not = excludeId ? { _id: { $ne: excludeId } } : {};
  const [refTaken, doTaken] = await Promise.all([
    b.refNo && Booking.findOne({ refNo: b.refNo, ...not }).select('bookingNo').lean(),
    b.doNo && Booking.findOne({ doNo: b.doNo, ...not }).select('bookingNo').lean(),
  ]);
  if (refTaken) errors.push(`Ref No ${b.refNo} is already used by booking ${refTaken.bookingNo}. Generate a new one.`);
  if (doTaken) errors.push(`DO No ${b.doNo} is already used by booking ${doTaken.bookingNo}`);

  if (errors.length) throw new AppError(errors.join('. '), 400, errors);
}

/* ---------- numbers ---------- */

const randomDigits = (n) => String(crypto.randomInt(10 ** (n - 1), 10 ** n));

/** A 5-digit number not used by any booking as its Ref No or DO No. */
async function freeRefNo() {
  for (let i = 0; i < 40; i++) {
    const n = randomDigits(5);
    if (!(await Booking.exists({ $or: [{ refNo: n }, { doNo: n }] }))) return n;
  }
  throw new AppError('Could not find a free Ref No. Please try again.', 503);
}

/* ---------- handlers ---------- */

const LIST_POPULATE = [
  { path: 'bookingParty', select: 'partyCode partyName' },
  { path: 'salesperson', select: 'employeeCode name' },
  { path: 'rateAgreedBy', select: 'employeeCode name' },
  { path: 'portOfLoading.place', select: 'code name' },
  { path: 'portOfDestination.place', select: 'code name' },
  { path: 'lines.vessel', select: 'vesselCode vesselName' },
];
const FULL_POPULATE = [
  ...LIST_POPULATE,
  ...LEGS.flatMap(([k]) => [
    { path: `${k}.place`, select: 'code name type' },
    { path: `${k}.agent`, select: 'agentCode agentName' },
  ]),
  { path: 'deliveryAgent', select: 'agentCode agentName' },
];

/** GET /api/bookings/options — everything the booking form's dropdowns need, in one call. */
export const bookingOptions = asyncHandler(async (_req, res) => {
  const [ports, agents, clients, people, vessels] = await Promise.all([
    Port.find().select('code name type').sort({ name: 1 }).collation(COLLATION).lean(),
    Agent.find().select('agentCode agentName ports').sort({ agentName: 1 }).collation(COLLATION).lean(),
    Client.find().select('partyCode partyName').sort({ partyName: 1 }).collation(COLLATION).lean(),
    SalesPricingPerson.find().select('employeeCode name role').sort({ name: 1 }).collation(COLLATION).lean(),
    Vessel.find().select('vesselCode vesselName').sort({ vesselName: 1 }).collation(COLLATION).lean(),
  ]);
  res.json({ ports, agents, clients, people, vessels });
});

/** POST /api/bookings/generate-ref — GENERATE REF. */
export const generateRef = asyncHandler(async (_req, res) => {
  res.json({ refNo: await freeRefNo() });
});

/**
 * GET /api/bookings?from=&to=&search=&status=&page=&limit=
 * Search matches Booking No, Ref No, DO No, Portnet Ref, Attention, Voyage, Booking Party and Vessel.
 * all=1 returns every match (up to 5,000) with every field filled in, for Excel.
 */
export const listBookings = asyncHandler(async (req, res) => {
  const all = req.query.all === '1';
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = all ? 5000 : Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 100);
  const and = [];

  const from = toDate(req.query.from, 'From Date');
  const to = toDate(req.query.to, 'To Date');
  if (from || to) {
    and.push({ bookingDate: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } });
  }
  if (req.query.status) and.push({ status: String(req.query.status) });

  const search = str(req.query.search);
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    const [partyIds, vesselIds] = await Promise.all([
      Client.find({ $or: [{ partyName: rx }, { partyCode: rx }] }).distinct('_id'),
      Vessel.find({ $or: [{ vesselName: rx }, { vesselCode: rx }] }).distinct('_id'),
    ]);
    and.push({
      $or: [
        { bookingNo: rx }, { refNo: rx }, { doNo: rx }, { portnetRefNo: rx }, { attention: rx }, { 'lines.voyage': rx },
        { bookingParty: { $in: partyIds } }, { 'lines.vessel': { $in: vesselIds } },
      ],
    });
  }

  const filter = and.length ? { $and: and } : {};
  const [data, total] = await Promise.all([
    Booking.find(filter)
      .sort({ bookingDate: -1, createdAt: -1 })
      .skip(all ? 0 : (page - 1) * limit)
      .limit(limit)
      .populate(all ? FULL_POPULATE : LIST_POPULATE)
      .lean(),
    Booking.countDocuments(filter),
  ]);
  res.json({ data, total, page: all ? 1 : page, limit, pages: all ? 1 : Math.max(Math.ceil(total / limit), 1) });
});

export const getBooking = asyncHandler(async (req, res) => {
  const booking = await Booking.findById(req.params.id).lean();
  if (!booking) throw new AppError('Booking not found', 404);
  res.json(booking);
});

export const createBooking = asyncHandler(async (req, res) => {
  const data = cleanBooking(req.body);
  await checkReferences(data);
  // Random 6-digit Booking No; try again in the rare case it is already taken.
  for (let attempt = 0; ; attempt++) {
    try {
      const booking = await Booking.create({
        ...data,
        bookingNo: randomDigits(6),
        createdBy: req.user._id,
        updatedBy: req.user._id,
      });
      return res.status(201).json(booking);
    } catch (err) {
      if (err.code !== 11000 || !err.keyValue?.bookingNo || attempt >= 9) throw err;
    }
  }
});

export const updateBooking = asyncHandler(async (req, res) => {
  const booking = await Booking.findById(req.params.id);
  if (!booking) throw new AppError('Booking not found', 404);
  const data = cleanBooking(req.body);
  await checkReferences(data, booking._id);
  // Ref No / DO No may be cleared on edit.
  if (!data.refNo) booking.refNo = undefined;
  if (!data.doNo) booking.doNo = undefined;
  booking.set(data);
  booking.updatedBy = req.user._id;
  await booking.save();
  res.json(booking);
});

export const deleteBooking = asyncHandler(async (req, res) => {
  const booking = await Booking.findById(req.params.id);
  if (!booking) throw new AppError('Booking not found', 404);
  await booking.deleteOne();
  res.json({ message: `Booking ${booking.bookingNo} deleted` });
});
