import mongoose from 'mongoose';
import ExportInvoice from '../models/ExportInvoice.js';
import ImportInvoice from '../models/ImportInvoice.js';
import ImportDetention from '../models/ImportDetention.js';
import SwitchInvoice from '../models/SwitchInvoice.js';
import Booking, { CONTAINER_TYPES } from '../models/Booking.js';
import Container, { LIVE, CONTAINER_LINE } from '../models/Container.js';
import Depot from '../models/Depot.js';
import Carrier from '../models/Carrier.js';
import '../models/Port.js';
import '../models/User.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { toDate, todayLocal } from '../utils/dates.js';
import { currentBranch } from '../utils/branchModel.js';
import { BRANCHES } from '../utils/branches.js';
import { round2 } from '../utils/invoiceMath.js';

/*
 * Reports → Income Summary, Booking Report, Inventory Report. Read only. Every report reads the branch the user is
 * working in (each branch has its own database), so Mumbai sees Mumbai and Dubai sees Dubai.
 */

const DAY = 86400000;
const br = () => currentBranch() || BRANCHES.MUM;
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isId = (v) => mongoose.isValidObjectId(v);
const MAX_ROWS = 5000;

/** { $gte: from, $lt: to + 1 day } from the query's from / to (dd-mm or yyyy-mm-dd, as toDate reads them). */
function dateRange(q) {
  const from = toDate(q.from, 'From Date');
  const to = toDate(q.to, 'To Date');
  if (from && to && from > to) throw new AppError('From Date cannot be after To Date');
  const range = {};
  if (from) range.$gte = from;
  if (to) range.$lt = new Date(to.getTime() + DAY);
  return Object.keys(range).length ? range : null;
}
const inRange = (d, range) => Boolean(d) && (!range || ((!range.$gte || d >= range.$gte) && (!range.$lt || d < range.$lt)));

/* ---------- Income Summary ---------- */

const KINDS = {
  export: { Model: ExportInvoice, title: 'Export Invoice' },
  import: { Model: ImportInvoice, title: 'Import Invoice' },
  detention: { Model: ImportDetention, title: 'Detention Invoice' },
  switch: { Model: SwitchInvoice, title: 'Switch Invoice' },
};
const kindOf = (k) => {
  const kind = KINDS[k];
  if (!kind) throw new AppError('Choose Export, Import, Detention or Switch Invoice');
  return kind;
};
const bankLabel = (code) => br().banks?.find((b) => b.code === code)?.label || code || '';
const joinUnique = (list) => [...new Set(list.filter(Boolean))].join(', ');

/** The payment columns of a row: one payment, or (Bill Date) every approved payment joined. */
function payCols(pays) {
  return {
    bank: joinUnique(pays.map((p) => p.bankName)),
    bankBranch: joinUnique(pays.map((p) => p.bankBranch)),
    payType: joinUnique(pays.map((p) => p.payType)),
    chequeNo: joinUnique(pays.map((p) => p.chequeNo)),
    ourBank: joinUnique(pays.map((p) => bankLabel(p.bankInfo))),
    payDate: pays.length === 1 ? pays[0].payDate : pays.map((p) => p.payDate).sort((a, b) => a - b).at(-1) || null,
    payDates: pays.length > 1 ? pays.map((p) => p.payDate).sort((a, b) => a - b) : undefined,
    vocNo: joinUnique(pays.map((p) => p.vocNo)),
  };
}

/**
 * GET /api/reports/income?kind=export|import|detention|switch&by=bill|pay&from=&to=&branch=
 * by=bill: one row per invoice dated in the range (its approved payments joined in the payment columns).
 * by=pay: one row per approved payment made in the range (Payment / TDS are that payment's).
 */
export const incomeSummary = asyncHandler(async (req, res) => {
  const { Model, title } = kindOf(req.query.kind);
  const byPay = req.query.by === 'pay';
  const range = dateRange(req.query);
  const filter = {};
  if (byPay) {
    filter.payments = { $elemMatch: { status: 'APPROVED', ...(range ? { payDate: range } : {}) } };
  } else if (range) {
    filter.invoiceDate = range;
  }
  const branchCode = String(req.query.branch || '').trim();
  if (branchCode) filter.branch = branchCode;

  const [invoices, branches] = await Promise.all([
    Model.find(filter)
      .select('-lines -items -rates -partyAddress -shipperAddress -containers')
      .populate([{ path: 'createdBy', select: 'name' }, { path: 'checkedBy', select: 'name' }])
      .sort({ invoiceDate: 1, invAct: 1 })
      .limit(MAX_ROWS + 1)
      .lean(),
    Model.distinct('branch'),
  ]);
  if (invoices.length > MAX_ROWS) throw new AppError(`More than ${MAX_ROWS} invoices in this range. Choose a shorter date range.`);

  const rows = [];
  for (const inv of invoices) {
    const approved = (inv.payments || []).filter((p) => p.status === 'APPROVED');
    const base = {
      _id: inv._id,
      branch: inv.branch || '',
      bookingNo: inv.bookingNo || '',
      partyCode: inv.partyCode || '',
      partyName: inv.partyName || '',
      voyage: inv.voyage || '',
      vesselName: inv.vesselName || '',
      blNo: inv.blNo || '',
      blDate: inv.issueDate || null,
      invAct: inv.invAct,
      invoiceDate: inv.invoiceDate,
      total: inv.actualTotal || 0,
      balance: inv.balanceAmount || 0,
      createdBy: inv.createdBy?.name || '',
      checker: inv.checked ? 'Y' : 'N',
      checkedBy: inv.checkedBy?.name || '',
      credit: inv.credit || 'NO CREDIT',
      creditDate: inv.creditDate || null,
      pending: (inv.payments || []).filter((p) => p.status === 'PENDING').length,
    };
    if (byPay) {
      for (const p of approved.filter((x) => inRange(x.payDate, range)).sort((a, b) => a.payDate - b.payDate)) {
        rows.push({ ...base, key: `${inv._id}:${p._id}`, payment: p.amount || 0, tds: p.tds || 0, ...payCols([p]) });
      }
    } else {
      rows.push({ ...base, key: String(inv._id), payment: inv.paymentAmount || 0, tds: inv.tdsAmount || 0, ...payCols(approved) });
    }
  }
  // Total / Balance count each invoice once, even when Pay Date lists it on several rows.
  const seen = new Map(rows.map((r) => [String(r._id), r]));
  const totals = {
    invoices: seen.size,
    total: round2([...seen.values()].reduce((s, r) => s + r.total, 0)),
    balance: round2([...seen.values()].reduce((s, r) => s + r.balance, 0)),
    payment: round2(rows.reduce((s, r) => s + r.payment, 0)),
    tds: round2(rows.reduce((s, r) => s + r.tds, 0)),
  };
  res.json({
    title,
    by: byPay ? 'pay' : 'bill',
    branchName: br().name,
    currency: br().currency,
    vat: br().tax === 'VAT',
    branches: branches.filter(Boolean).sort(),
    rows,
    totals,
  });
});

/** GET /api/reports/income/:kind/:id — one invoice for the detail window: charges, party, route, payments. */
export const incomeDetail = asyncHandler(async (req, res) => {
  const { Model, title } = kindOf(req.params.kind);
  if (!isId(req.params.id)) throw new AppError('Invoice not found', 404);
  const inv = await Model.findById(req.params.id)
    .select('-items -rates')
    .populate([{ path: 'createdBy', select: 'name' }, { path: 'checkedBy', select: 'name' }, { path: 'payments.approvedBy', select: 'name' }])
    .lean();
  if (!inv) throw new AppError('Invoice not found', 404);
  res.json({ title, invoice: { ...inv, payments: (inv.payments || []).map((p) => ({ ...p, ourBank: bankLabel(p.bankInfo) })) } });
});

/* ---------- Booking Report ---------- */

/**
 * GET /api/reports/bookings?from=&to=&carrier= — per carrier (Line) and depot: bookings in the date range (not
 * cancelled), containers booked (Qty), taken out of the depot (Picked), still to pick (Bal), and the empty
 * containers available in that depot now (Avail). Depots with stock but no booking in the range are listed too.
 */
export const bookingReport = asyncHandler(async (req, res) => {
  const range = dateRange(req.query);
  const carrier = String(req.query.carrier || '');
  if (carrier && carrier !== 'none' && !isId(carrier)) throw new AppError('Choose a Line from the list');
  const filter = { status: { $ne: 'Cancelled' } };
  if (range) filter.bookingDate = range;
  const [bookings, depots, carriers, stock] = await Promise.all([
    Booking.find(filter).select('bookingNo lines._id lines.carrierId lines.carrier lines.quantity lines.depotId lines.depot').lean(),
    Depot.find().select('name location').populate('location', 'code name').lean(),
    Carrier.find().select('carrierCode name').sort({ name: 1 }).lean(),
    Container.aggregate([{ $match: { ...LIVE, status: 'Available' } }, { $group: { _id: '$depot', n: { $sum: 1 } } }]),
  ]);
  const depotOf = new Map(depots.map((d) => [String(d._id), d]));
  const carrierOf = new Map(carriers.map((c) => [String(c._id), c]));
  const availOf = new Map(stock.map((s) => [String(s._id), s.n]));

  const groups = new Map();
  const lineGroup = new Map(); // booking line id → group key
  for (const b of bookings) {
    for (const l of b.lines || []) {
      const cId = l.carrierId ? String(l.carrierId) : '';
      if (carrier === 'none' ? cId : carrier && cId !== carrier) continue;
      const dId = l.depotId ? String(l.depotId) : '';
      const key = `${cId || `t:${l.carrier || ''}`}|${dId || `t:${l.depot || ''}`}`;
      let g = groups.get(key);
      if (!g) {
        const c = cId ? carrierOf.get(cId) : null;
        const d = dId ? depotOf.get(dId) : null;
        g = {
          key,
          carrierId: cId || null,
          line: c ? c.name : l.carrier || '',
          lineCode: c ? c.carrierCode : '',
          depotId: dId || null,
          depot: d ? d.name : l.depot || '',
          location: d?.location?.name || '',
          bookings: new Set(),
          qty: 0,
          picked: 0,
          avail: dId ? availOf.get(dId) || 0 : 0,
        };
        groups.set(key, g);
      }
      g.bookings.add(String(b._id));
      g.qty += Number(l.quantity) || 0;
      lineGroup.set(String(l._id), key);
    }
  }
  // Picked: containers taken out of the depot for those booking lines (every trip record, live or returned since).
  if (lineGroup.size) {
    const picked = await Container.aggregate([
      { $match: { bookingLine: { $in: [...lineGroup.keys()].map((id) => new mongoose.Types.ObjectId(id)) }, outDate: { $ne: null } } },
      { $group: { _id: '$bookingLine', n: { $sum: 1 } } },
    ]);
    for (const p of picked) {
      const g = groups.get(lineGroup.get(String(p._id)));
      if (g) g.picked += p.n;
    }
  }
  // Depots holding empty containers with no booking in the range (only when no Line is chosen).
  if (!carrier) {
    const used = new Set([...groups.values()].map((g) => g.depotId).filter(Boolean));
    for (const d of depots) {
      const id = String(d._id);
      if (used.has(id) || !availOf.get(id)) continue;
      groups.set(`|${id}`, { key: `|${id}`, carrierId: null, line: '', lineCode: '', depotId: id, depot: d.name, location: d.location?.name || '', bookings: new Set(), qty: 0, picked: 0, avail: availOf.get(id) });
    }
  }
  const rows = [...groups.values()]
    .map(({ bookings: set, ...g }) => ({ ...g, bookings: set.size, bal: Math.max(g.qty - g.picked, 0) }))
    .sort((a, b) => (a.line || '~').localeCompare(b.line || '~') || a.location.localeCompare(b.location) || a.depot.localeCompare(b.depot));
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  res.json({
    branchName: br().name,
    carriers: carriers.map((c) => ({ value: String(c._id), label: `${c.carrierCode} – ${c.name}` })),
    rows,
    totals: { bookings: new Set(bookings.map((b) => String(b._id))).size, qty: sum('qty'), picked: sum('picked'), bal: sum('bal') },
  });
});

/* ---------- Inventory Report ---------- */

/** ISO 6346 size-type code worked out from our size and type (the usual code for each; Container Master keeps no ISO). */
const ISO_TYPE = { GP: 'G1', DC: 'G1', DV: 'G1', SD: 'G1', HD: 'G1', HC: 'G1', HQ: 'G1', GV: 'V1', RF: 'R1', OT: 'U1', FR: 'P1', SR: 'P3', ISO: 'T0' };
export function isoCode(size, type) {
  const high = type === 'HC' || type === 'HQ';
  const head = size === '40' ? (high ? '45' : '42') : high ? '25' : '22';
  return ISO_TYPE[type] ? `${head}${ISO_TYPE[type]}` : '';
}

/**
 * GET /api/reports/inventory?from=&to=&location=&type=&depot=&search= — the empty containers available in this
 * branch's depots now, with their depot IN date (the empty return, or the first In Date) and days in the depot.
 */
export const inventoryReport = asyncHandler(async (req, res) => {
  const range = dateRange(req.query);
  const depots = await Depot.find().select('name location').populate('location', 'code name').sort({ name: 1 }).lean();
  const depotOf = new Map(depots.map((d) => [String(d._id), d]));

  const filter = { ...LIVE, status: 'Available' };
  const type = String(req.query.type || '');
  if (type) {
    if (!CONTAINER_TYPES.includes(type)) throw new AppError('Choose a Type from the list');
    filter.containerType = type;
  }
  const depot = String(req.query.depot || '');
  const location = String(req.query.location || '');
  if (depot) {
    if (!depotOf.has(depot)) throw new AppError('Choose a Depot from the list');
    filter.depot = depot;
  } else if (location) {
    if (!isId(location)) throw new AppError('Choose a Location from the list');
    filter.depot = { $in: depots.filter((d) => String(d.location?._id) === location).map((d) => d._id) };
  }
  const search = String(req.query.search || '').trim();
  if (search) filter.containerNo = { $regex: escapeRegex(search), $options: 'i' };

  const list = await Container.find(filter).select('containerNo size containerType depot line inDate emptyInDate').sort({ containerNo: 1 }).lean();
  const today = todayLocal();
  const rows = list
    .map((c) => {
      const inDate = c.emptyInDate || c.inDate || null;
      const d = depotOf.get(String(c.depot));
      return {
        _id: c._id,
        line: c.line || CONTAINER_LINE,
        containerNo: c.containerNo,
        size: c.size,
        containerType: c.containerType,
        iso: isoCode(c.size, c.containerType),
        depot: d?.name || '',
        location: d?.location?.name || '',
        inDate,
        days: inDate ? Math.max(Math.floor((today - new Date(inDate)) / DAY) + 1, 1) : null,
      };
    })
    .filter((r) => !range || inRange(r.inDate, range))
    .sort((a, b) => (a.inDate ? new Date(a.inDate) : 0) - (b.inDate ? new Date(b.inDate) : 0) || a.containerNo.localeCompare(b.containerNo));
  const n20 = rows.filter((r) => r.size === '20').length;
  const n40 = rows.filter((r) => r.size === '40').length;

  const locations = new Map();
  for (const d of depots) if (d.location) locations.set(String(d.location._id), d.location.name);
  res.json({
    branchName: br().name,
    options: {
      locations: [...locations].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
      depots: depots.map((d) => ({ value: String(d._id), label: d.name, location: d.location ? String(d.location._id) : '' })),
      types: CONTAINER_TYPES,
    },
    rows,
    totals: { containers: rows.length, teus: n20 + n40 * 2, n20, n40 },
  });
});
