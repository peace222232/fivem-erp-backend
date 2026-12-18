import mongoose from 'mongoose';
import BillOfLading from '../models/BillOfLading.js';
import Container from '../models/Container.js';
import Depot from '../models/Depot.js';
import ImportDo from '../models/ImportDo.js';
import ImportDepotIn, { CONDITIONS } from '../models/ImportDepotIn.js';
import ImportDetention from '../models/ImportDetention.js';
import { BRANCHES } from '../utils/branches.js';
import { runInBranch } from '../utils/branchModel.js';
import { receiveEmpty, undoReceive } from '../utils/containerTrips.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { todayLocal, toDate, fmtDay } from '../utils/dates.js';
import { here, parseVessel, readSearch, collectImportBls } from './importBlController.js';
import { parseBlRef, sourceBlOr404 } from './importInvoiceController.js';
import { blTerms } from './importDoController.js';

/*
 * Import → Container Depot In (empty return). Pick the vessel; each container of its import BLs is listed. Tick
 * the containers that came back, give the empty-in date, the depot of this branch, the condition and a remark.
 * The container's trip in the branch that sent it is closed and it becomes Available in this branch's Container
 * Master. A container is taken in only when its BL has a DO, unless Admin gives a reason. Admin can undo a
 * Depot In while the container is still Available here and not billed for detention.
 */

const branchName = (code) => BRANCHES[code]?.name || code;

/** GET /api/import/depot-in?vessel=KEY — every container of the vessel's import BLs and where it is now. */
export const vesselContainers = asyncHandler(async (req, res) => {
  const me = here();
  const v = parseVessel(req.query.vessel);
  if (!v) throw new AppError('Choose a Vessel – Voyage');
  const { rows } = await collectImportBls(me, { ...readSearch({}), vessel: v }, 1000);
  rows.sort((a, b) => a.blNo.localeCompare(b.blNo, 'en', { numeric: true }));
  const blIds = rows.map((r) => r._id);
  // The BLs' container trips, read in the branch that made the BLs.
  const { bls, trips } = await runInBranch(v.from, async () => {
    const found = await BillOfLading.find({ _id: { $in: blIds } }).select('blNo containers').lean();
    const ids = found.flatMap((b) => b.containers.map((c) => c.container));
    const boxes = await Container.find({ _id: { $in: ids } }).select('containerNo live sailDate endedAt endedIn status').lean();
    return { bls: found, trips: new Map(boxes.map((c) => [String(c._id), c])) };
  });
  const [ins, dos, depots] = await Promise.all([
    ImportDepotIn.find({ fromBranch: v.from, bl: { $in: blIds } }).populate([{ path: 'createdBy', select: 'name' }, { path: 'override.by', select: 'name' }]).lean(),
    ImportDo.find({ fromBranch: v.from, bl: { $in: blIds } }).select('bl doNo').lean(),
    Depot.find().populate('location', 'code name').sort({ name: 1 }).lean(),
  ]);
  const inOf = new Map(ins.map((d) => [String(d.record), d]));
  const containers = [];
  for (const r of rows) {
    const bl = bls.find((b) => String(b._id) === String(r._id));
    const doNo = dos.find((d) => String(d.bl) === String(r._id))?.doNo || '';
    for (const c of bl?.containers || []) {
      const trip = trips.get(String(c.container));
      const dIn = inOf.get(String(c.container));
      let state;
      if (dIn) state = 'IN';
      else if (!trip) state = 'MISSING';
      else if (trip.live === false) state = 'ELSEWHERE';
      else if (!trip.sailDate) state = 'NOT_SAILED';
      else state = 'WAITING';
      containers.push({
        ref: `${v.from}:${r._id}`,
        blNo: r.blNo,
        doNo,
        record: String(c.container),
        containerNo: c.containerNo,
        size: c.size,
        containerType: c.containerType,
        state,
        returnedElsewhere: state === 'ELSEWHERE' ? { date: trip.endedAt, branch: branchName(trip.endedIn) } : null,
        depotIn: dIn
          ? {
              _id: dIn._id,
              emptyInDate: dIn.emptyInDate,
              depotName: dIn.depotName,
              condition: dIn.condition,
              remark: dIn.remark,
              by: dIn.createdBy?.name || '',
              override: dIn.override?.reason || '',
            }
          : null,
      });
    }
  }
  res.json({
    vessel: rows[0]?.vesselVoyage || '',
    fromBranch: { code: v.from, name: branchName(v.from) },
    arrivalDate: rows.find((r) => r.arrivalDate)?.arrivalDate || null,
    depots: depots.map((d) => ({ value: String(d._id), label: d.name, hint: d.location ? `${d.location.name} (${d.location.code})` : '' })),
    containers,
  });
});

/**
 * POST /api/import/depot-in { items: [{ bl: "MUM:<blId>", record }], emptyInDate, depot, condition, remark,
 * overrideReason } — takes the ticked containers in. Each one is done on its own; the answer says which failed.
 */
export const receiveContainers = asyncHandler(async (req, res) => {
  const me = here();
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) throw new AppError('Tick the containers that came back');
  if (items.length > 300) throw new AppError('Take in at most 300 containers at a time');
  const date = toDate(b.emptyInDate, 'Empty In Date');
  if (!date) throw new AppError('Enter the Empty In Date');
  if (date > todayLocal()) throw new AppError('Empty In Date cannot be in the future');
  if (!mongoose.isValidObjectId(b.depot)) throw new AppError('Choose the depot (Masters → Depot Master of this branch)');
  const depot = await Depot.findById(b.depot).select('name').lean();
  if (!depot) throw new AppError('Choose the depot (Masters → Depot Master of this branch)');
  const condition = CONDITIONS.includes(String(b.condition || '').toUpperCase()) ? String(b.condition).toUpperCase() : 'SOUND';
  const remark = String(b.remark ?? '').trim().slice(0, 200);
  const reason = String(b.overrideReason ?? '').trim();
  const isAdmin = req.user.role === 'Admin';

  const done = [];
  const failed = [];
  const srcCache = new Map();
  for (const item of items) {
    const ref = parseBlRef(item?.bl);
    const label = () => String(item?.containerNo || item?.record || '?');
    try {
      if (!ref || !mongoose.isValidObjectId(item.record)) throw new AppError('Unknown container');
      const key = `${ref.from}:${ref.id}`;
      if (!srcCache.has(key)) {
        const src = await sourceBlOr404(me, ref.from, ref.id);
        const [doDoc, terms] = await Promise.all([
          ImportDo.findOne({ fromBranch: ref.from, bl: src.bl._id }).select('doNo').lean(),
          blTerms({ ...src, from: ref.from }),
        ]);
        srcCache.set(key, { src, doNo: doDoc?.doNo || '', arrival: terms.arrival });
      }
      const { src, doNo, arrival } = srcCache.get(key);
      const box = src.bl.containers.find((c) => String(c.container) === String(item.record));
      if (!box) throw new AppError(`is not on BL ${src.bl.blNo}`);
      const name = box.containerNo;
      if (await ImportDepotIn.exists({ fromBranch: ref.from, record: box.container })) throw new AppError(`${name} is already in`);
      if (arrival?.arrivalDate && date < arrival.arrivalDate) throw new AppError(`${name}: Empty In Date cannot be before the arrival date (${fmtDay(arrival.arrivalDate)})`);
      let override = { reason: '', by: null };
      if (!doNo) {
        if (!isAdmin) throw new AppError(`${name}: BL ${src.bl.blNo} has no DO yet. Only Admin can take it in, with a reason.`);
        if (reason.length < 5) throw new AppError(`${name}: BL ${src.bl.blNo} has no DO yet. Type the reason (at least 5 letters).`);
        override = { reason: reason.slice(0, 300), by: req.user._id };
      }
      const ref2 = `${doNo ? `DO ${doNo}` : `BL ${src.bl.blNo}`}${condition === 'DAMAGED' ? ' – DAMAGED' : ''}`;
      const fresh = await receiveEmpty({ containerNo: name, depotId: depot._id, date, userId: req.user._id, ref: ref2, expect: { branch: ref.from, id: box.container } });
      try {
        await ImportDepotIn.create({
          fromBranch: ref.from, bl: src.bl._id, blNo: src.bl.blNo, doNo, record: box.container, newRecord: fresh._id,
          containerNo: name, size: box.size, containerType: box.containerType, emptyInDate: date, depot: depot._id,
          depotName: depot.name, condition, remark, override, createdBy: req.user._id,
        });
      } catch (err) {
        await undoReceive({ newRecordId: fresh._id, from: ref.from, oldRecordId: box.container });
        throw err;
      }
      done.push(name);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      failed.push(err.message.startsWith('is ') ? `${label()} ${err.message}` : err.message);
    }
  }
  if (!done.length) throw new AppError(failed.join(' '), 409);
  res.status(201).json({
    message: `${done.length} container(s) taken in at ${depot.name} on ${fmtDay(date)}: ${done.join(', ')}.${failed.length ? ` Not taken in: ${failed.join(' ')}` : ''}`,
    done,
    failed,
  });
});

/** DELETE /api/import/depot-in/:id (Admin) — undoes one Depot In. */
export const undoDepotIn = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new AppError('Depot In not found', 404);
  const doc = await ImportDepotIn.findById(req.params.id);
  if (!doc) throw new AppError('Depot In not found', 404);
  const billed = await ImportDetention.findOne({ 'items.record': doc.record }).select('invAct').lean();
  if (billed) throw new AppError(`${doc.containerNo} is billed on detention invoice ${billed.invAct}, so its return cannot be undone`, 409);
  await undoReceive({ newRecordId: doc.newRecord, from: doc.fromBranch, oldRecordId: doc.record });
  await doc.deleteOne();
  res.json({ message: `Depot In of ${doc.containerNo} undone. It is back on BL ${doc.blNo}'s trip.` });
});
