import crypto from 'node:crypto';
import mongoose from 'mongoose';
import Booking, { BL_PREFIX_LINE } from '../models/Booking.js';
import Port from '../models/Port.js';
import Agent from '../models/Agent.js';
import Client from '../models/Client.js';
import Vessel from '../models/Vessel.js';
import SalesPricingPerson from '../models/SalesPricingPerson.js';
import Carrier from '../models/Carrier.js';
import Depot from '../models/Depot.js';
import Container from '../models/Container.js';
import BillOfLading from '../models/BillOfLading.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { blank, toDate } from '../utils/dates.js';
import { bookingSteps } from '../utils/bookingSteps.js';
import { importProgressFor } from '../utils/importSteps.js';
import { BRANCHES, branchOfPort } from '../utils/branches.js';
import { currentBranchCode } from '../utils/branchModel.js';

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

const str = (v) => (blank(v) ? '' : String(v).trim());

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
  const line = {
    vessel: toId(raw.vessel, where('Vessel')),
    carrierId: toId(raw.carrierId, where('Carrier')),
    depotId: toId(raw.depotId, where('Depot')),
  };
  for (const k of LINE_TEXT) if (raw[k] !== undefined) line[k] = str(raw[k]);
  for (const k of LINE_DATES) line[k] = toDate(raw[k], where(LABELS[k]));
  for (const k of LINE_NUMBERS) line[k] = toNumber(raw[k], where(LABELS[k]));
  if (raw._id && mongoose.isValidObjectId(raw._id)) line._id = raw._id;
  if (line.unNo) line.unNo = line.unNo.replace(/^UN\s*/i, '');
  if (!line.containerLine) line.containerLine = BL_PREFIX_LINE;
  if (line.carrierId) line.carrier = '';
  if (line.depotId) line.depot = '';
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

/** The other portal a loading port belongs to ("Mundra"), or '' when bookings loading there can be made here. */
function otherPortal(portCode) {
  const owner = branchOfPort(portCode);
  return owner && owner !== currentBranchCode() ? BRANCHES[owner].name : '';
}

/** `existing`: the stored booking when one is being changed. */
async function checkReferences(b, existing) {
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
    Port.find({ _id: { $in: placeIds } }).select('type name code').lean(),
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
  // The Port of Loading decides the portal: a booking loading at Mundra is made in Mundra, whoever got it. Bookings
  // made before this rule stay where they are and can still be changed there.
  const { place: polId } = b.portOfLoading;
  const portal = polId && String(existing?.portOfLoading?.place || '') !== polId && otherPortal(portById.get(polId)?.code);
  if (portal) {
    errors.push(`Port of Loading ${portById.get(polId).name} belongs to the ${portal} portal. Press Change Branch, open ${portal} and make this booking there`);
  }
  if (b.deliveryAgent && !agentById.has(b.deliveryAgent)) errors.push('The chosen Delivery Agent no longer exists');

  const carrierIds = [...new Set(b.lines.map((l) => l.carrierId).filter(Boolean))];
  const depotIds = [...new Set(b.lines.map((l) => l.depotId).filter(Boolean))];
  const [carrierCount, depots] = await Promise.all([
    carrierIds.length ? Carrier.countDocuments({ _id: { $in: carrierIds } }) : 0,
    depotIds.length ? Depot.find({ _id: { $in: depotIds } }).select('name location').lean() : [],
  ]);
  if (carrierCount !== carrierIds.length) errors.push('A carrier on one of the container lines no longer exists');
  const depotById = new Map(depots.map((d) => [String(d._id), d]));
  const pol = b.portOfLoading.place;
  b.lines.forEach((l, i) => {
    if (!l.depotId) return;
    const d = depotById.get(l.depotId);
    if (!d) errors.push(`Line ${i + 1}: the chosen depot no longer exists`);
    else if (pol && String(d.location) !== pol) {
      const where = portById.get(pol)?.name || 'the Port of Loading';
      errors.push(`Line ${i + 1}: depot ${d.name} is not at ${where}. Choose a depot at the Port of Loading.`);
    }
  });

  const vesselIds = [...new Set(b.lines.map((l) => l.vessel).filter(Boolean))];
  if (vesselIds.length && (await Vessel.countDocuments({ _id: { $in: vesselIds } })) !== vesselIds.length) {
    errors.push('A vessel on one of the container lines no longer exists');
  }

  // Ref No / DO No: unique across all bookings, with a message naming the other booking.
  const not = existing ? { _id: { $ne: existing._id } } : {};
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

/* ---------- containers taken out of the depot (Container Depot Out) ---------- */

/** { lineId: number of containers out of the depot for that booking line } */
async function depotOutByLine(bookingId) {
  const rows = await Container.aggregate([
    { $match: { booking: new mongoose.Types.ObjectId(String(bookingId)), status: 'Depot Out' } },
    { $group: { _id: '$bookingLine', n: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map((r) => [String(r._id), r.n]));
}

/**
 * Once containers are out of the depot for a line, that line must keep its size, type and depot,
 * cannot drop below that many containers, and cannot be removed.
 */
async function checkDepotOut(existing, b) {
  const out = await depotOutByLine(existing._id);
  if (!Object.keys(out).length) return;
  const errors = [];
  const newById = new Map(b.lines.filter((l) => l._id).map((l) => [String(l._id), l]));
  existing.lines.forEach((old, i) => {
    const n = out[String(old._id)];
    if (!n) return;
    const label = `Line ${i + 1} (${old.quantity} × ${old.size}${old.containerType})`;
    const now = newById.get(String(old._id));
    if (!now) return errors.push(`${label} has ${n} container(s) out of the depot and cannot be removed`);
    if (now.size !== old.size || now.containerType !== old.containerType) {
      errors.push(`${label}: size and type cannot change while ${n} container(s) are out of the depot`);
    }
    if (String(now.depotId || '') !== String(old.depotId || '')) {
      errors.push(`${label}: the depot cannot change while ${n} container(s) are out of it`);
    }
    if (now.quantity != null && now.quantity < n) {
      errors.push(`${label}: quantity cannot be less than the ${n} container(s) already out of the depot`);
    }
  });
  if (errors.length) {
    errors.push('Put the containers back in Container Depot Out first');
    throw new AppError(errors.join('. '), 409, errors);
  }
}

/** Available containers per depot, size and type: [{ depot, size, type, n }] */
async function availableStock() {
  const rows = await Container.aggregate([
    { $match: { status: 'Available' } },
    { $group: { _id: { depot: '$depot', size: '$size', type: '$containerType' }, n: { $sum: 1 } } },
  ]);
  return rows.map((r) => ({ depot: r._id.depot, size: r._id.size, type: r._id.type, n: r.n }));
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
  { path: 'lines.carrierId', select: 'carrierCode name' },
  { path: 'lines.depotId', select: 'name' },
];

/** GET /api/bookings/options — everything the booking form's dropdowns need, in one call. */
export const bookingOptions = asyncHandler(async (_req, res) => {
  const [ports, agents, clients, people, vessels, carriers, depots, stock] = await Promise.all([
    Port.find().select('code name type').sort({ name: 1 }).collation(COLLATION).lean(),
    Agent.find().select('agentCode agentName ports').sort({ agentName: 1 }).collation(COLLATION).lean(),
    Client.find().select('partyCode partyName').sort({ partyName: 1 }).collation(COLLATION).lean(),
    SalesPricingPerson.find().select('employeeCode name role').sort({ name: 1 }).collation(COLLATION).lean(),
    Vessel.find().select('vesselCode vesselName').sort({ vesselName: 1 }).collation(COLLATION).lean(),
    Carrier.find().select('carrierCode name').sort({ name: 1 }).collation(COLLATION).lean(),
    Depot.find().select('name location').sort({ name: 1 }).collation(COLLATION).lean(),
    availableStock(),
  ]);
  // portal: the other branch's portal that makes the bookings loading at this port ('' = here).
  res.json({ ports: ports.map((p) => ({ ...p, portal: otherPortal(p.code) })), agents, clients, people, vessels, carriers, depots, stock });
});

/**
 * GET /api/bookings/filter-options — the Booking Parties and ports that appear on at least one booking,
 * for the dropdowns above the booking list.
 */
export const bookingFilterOptions = asyncHandler(async (_req, res) => {
  const [partyIds, polIds, podIds] = await Promise.all([
    Booking.distinct('bookingParty'),
    Booking.distinct('portOfLoading.place'),
    Booking.distinct('portOfDestination.place'),
  ]);
  const clean = (ids) => ids.filter(Boolean);
  const [parties, pols, pods] = await Promise.all([
    Client.find({ _id: { $in: clean(partyIds) } }).select('partyCode partyName').sort({ partyName: 1 }).collation(COLLATION).lean(),
    Port.find({ _id: { $in: clean(polIds) } }).select('code name').sort({ name: 1 }).collation(COLLATION).lean(),
    Port.find({ _id: { $in: clean(podIds) } }).select('code name').sort({ name: 1 }).collation(COLLATION).lean(),
  ]);
  res.json({ parties, pols, pods });
});

/** POST /api/bookings/generate-ref — GENERATE REF. */
export const generateRef = asyncHandler(async (_req, res) => {
  res.json({ refNo: await freeRefNo() });
});

/**
 * GET /api/bookings?from=&to=&search=&status=&party=&pol=&pod=&page=&limit=
 * party, pol and pod are ids (Booking Party, Port of Loading, Port of Destination).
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
  // Booking Party, Port of Loading and Port of Destination dropdowns on the booking list.
  for (const [key, field, label] of [
    ['party', 'bookingParty', 'Booking Party'],
    ['pol', 'portOfLoading.place', 'Port of Loading'],
    ['pod', 'portOfDestination.place', 'Port of Destination'],
  ]) {
    const id = req.query[key] ? String(req.query[key]) : '';
    if (!id) continue;
    if (!mongoose.isValidObjectId(id)) throw new AppError(`${label} filter is not valid`);
    and.push({ [field]: new mongoose.Types.ObjectId(id) });
  }
  // ids=a,b,c: only these bookings (the ticked rows, for Excel).
  if (req.query.ids) {
    const ids = String(req.query.ids).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 500);
    if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new AppError('One of the bookings is not valid');
    and.push({ _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } });
  }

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

  // The status filter is kept apart so the status chips can show counts for every status.
  const status = req.query.status ? String(req.query.status) : '';
  const withoutStatus = and.length ? { $and: and } : {};
  const filter = status ? { $and: [...and, { status }] } : withoutStatus;
  const [data, total, byStatus] = await Promise.all([
    Booking.find(filter)
      .sort({ bookingDate: -1, createdAt: -1 })
      .skip(all ? 0 : (page - 1) * limit)
      .limit(limit)
      .populate(all ? FULL_POPULATE : LIST_POPULATE)
      .lean(),
    Booking.countDocuments(filter),
    all ? [] : Booking.aggregate([{ $match: withoutStatus }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  if (all) {
    return res.json({ data, total, page: 1, limit, pages: 1 });
  }

  // Containers out of the depot for each line on this page (for the container blocks).
  const outRows = data.length
    ? await Container.aggregate([
      { $match: { booking: { $in: data.map((b) => b._id) }, status: 'Depot Out' } },
      { $group: { _id: { b: '$booking', l: '$bookingLine' }, n: { $sum: 1 } } },
    ])
    : [];
  const outMap = {};
  for (const r of outRows) (outMap[String(r._id.b)] ||= {})[String(r._id.l)] = r.n;
  const rows = data.map((b) => ({ ...b, depotOut: outMap[String(b._id)] || {} }));

  const statusCounts = Object.fromEntries(byStatus.map((r) => [r._id, r.n]));
  statusCounts.All = byStatus.reduce((s, r) => s + r.n, 0);
  res.json({ data: rows, total, page, limit, pages: Math.max(Math.ceil(total / limit), 1), statusCounts });
});

export const getBooking = asyncHandler(async (req, res) => {
  const booking = await Booking.findById(req.params.id).lean();
  if (!booking) throw new AppError('Booking not found', 404);
  res.json({ ...booking, depotOut: await depotOutByLine(booking._id) });
});

/**
 * GET /api/bookings/:id/overview — read-only Booking 360: the booking with every name filled in,
 * its containers out of the depot (with who released them), and who created and last changed it.
 */
export const getBookingOverview = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new AppError('Booking not found', 404);
  const booking = await Booking.findById(req.params.id)
    .populate([
      ...FULL_POPULATE,
      { path: 'createdBy', select: 'name' },
      { path: 'updatedBy', select: 'name' },
      { path: 'croIssuedBy', select: 'name' },
    ])
    .lean();
  if (!booking) throw new AppError('Booking not found', 404);

  const containers = await Container.find({ booking: booking._id, status: 'Depot Out' })
    .select('containerNo size containerType bookingLine outDate portDoNo outBy depot updatedAt portInDate portInBy sailDate sailBy sailVoyage')
    .populate([
      { path: 'outBy', select: 'name' },
      { path: 'portInBy', select: 'name' },
      { path: 'sailBy', select: 'name' },
      { path: 'depot', select: 'name' },
    ])
    .sort({ outDate: 1, containerNo: 1 })
    .lean();

  const outByLine = {};
  for (const c of containers) outByLine[String(c.bookingLine)] = (outByLine[String(c.bookingLine)] || 0) + 1;
  const lines = booking.lines.map((l, i) => ({ ...l, no: i + 1, outCount: outByLine[String(l._id)] || 0 }));

  const bls = await BillOfLading.find({ booking: booking._id })
    .select('blNo actBlNo blType blStatus holdStatus containers.containerNo createdAt createdBy finalAt finalBy')
    .populate([{ path: 'createdBy', select: 'name' }, { path: 'finalBy', select: 'name' }])
    .sort({ createdAt: 1 })
    .lean();

  const { steps, invoices } = await bookingSteps(booking, containers, bls);
  // Where the BLs are at the branch they go to (its Import step bar), view only. Never stops Booking 360.
  const importProgress = await importProgressFor(booking, bls).catch(() => []);
  res.json({ ...booking, lines, containers, bls, steps, invoices, importProgress });
});

/**
 * POST /api/bookings/cro-issued { ids } — the CRO (DO) PDF of these bookings was downloaded. Saves the first
 * time and who did it ("DO (CRO) issued" on Booking 360); later downloads change nothing.
 */
export const markCroIssued = asyncHandler(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) throw new AppError('No booking given');
  const r = await Booking.updateMany(
    { _id: { $in: ids }, croIssuedAt: null },
    { $set: { croIssuedAt: new Date(), croIssuedBy: req.user._id } },
    { timestamps: false }
  );
  res.json({ marked: r.modifiedCount });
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
  await checkReferences(data, booking);
  await checkDepotOut(booking, data);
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
  const out = await Container.countDocuments({ booking: booking._id, status: 'Depot Out' });
  if (out) {
    throw new AppError(
      `Booking ${booking.bookingNo} has ${out} container(s) out of the depot. Put them back in Container Depot Out before deleting.`,
      409
    );
  }
  await booking.deleteOne();
  res.json({ message: `Booking ${booking.bookingNo} deleted` });
});
