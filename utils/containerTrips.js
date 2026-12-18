import Container, { LIVE, containerStage } from '../models/Container.js';
import Depot from '../models/Depot.js';
import { AppError } from '../middleware/asyncHandler.js';
import { allBranchConnections, currentBranchCode, runInBranch } from './branchModel.js';
import { BRANCH_CODES, BRANCHES } from './branches.js';

/*
 * Containers are kept as one record per trip in the branch where the trip started (see models/Container.js).
 * These helpers look across all branches: where a container is now, its history, and the empty return that
 * moves it to another depot (and maybe another branch).
 */

const branchName = (code) => BRANCHES[code]?.name || code;
const OLD_INDEX = 'containerNo_1';
const NEW_INDEX = 'containerNo_live_unique';

/**
 * Start-up and after a restore: records from before trips existed are live; the old "one record per number"
 * index is replaced by "one live record per number". Safe to run again.
 */
export async function prepareContainers(log = console.log) {
  for (const { code, conn } of allBranchConnections()) {
    const coll = conn.db.collection('containers');
    const { modifiedCount } = await coll.updateMany({ live: { $exists: false } }, { $set: { live: true } });
    const indexes = await coll.indexes().catch(() => []); // no collection yet: nothing to change
    if (indexes.some((i) => i.name === OLD_INDEX)) {
      await coll.dropIndex(OLD_INDEX);
      log(`${code}: container number index changed to one live record per container.`);
    }
    if (!indexes.some((i) => i.name === NEW_INDEX)) {
      await coll.createIndex({ containerNo: 1 }, { name: NEW_INDEX, unique: true, partialFilterExpression: { live: true } });
    }
    if (modifiedCount) log(`${code}: ${modifiedCount} containers marked as current.`);
  }
}

/** The branch code and live record of a container, wherever it is now; null if no branch has it. */
export async function findLiveContainer(containerNo, { exclude } = {}) {
  for (const code of BRANCH_CODES) {
    const found = await runInBranch(code, async () =>
      await Container.findOne({ containerNo, ...LIVE, ...(exclude && code === exclude.branch ? { _id: { $ne: exclude.id } } : {}) })
        .populate('depot', 'name')
        .lean()
    );
    if (found) return { branch: code, container: found };
  }
  return null;
}

/** Refuses a container number that already exists (live) in any branch. */
export async function checkContainerNoFree(containerNo, excludeId) {
  const here = currentBranchCode();
  const taken = await findLiveContainer(containerNo, excludeId ? { exclude: { branch: here, id: excludeId } } : undefined);
  if (taken) {
    throw new AppError(
      `Container ${containerNo} already exists${taken.branch === here ? '' : ` in ${branchName(taken.branch)} (${taken.container.depot?.name || 'depot'})`}`,
      409
    );
  }
}

/** Live containers in the other branches whose number matches, for "This container is in Dubai – depot X". */
export async function containersElsewhere(search, limit = 5) {
  const here = currentBranchCode();
  const rx = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const out = [];
  for (const code of BRANCH_CODES.filter((c) => c !== here)) {
    const rows = await runInBranch(code, async () =>
      await Container.find({ containerNo: rx, ...LIVE })
        .select('containerNo size containerType status portInDate sailDate depot')
        .populate('depot', 'name')
        .sort({ containerNo: 1 })
        .limit(limit)
        .lean()
    );
    out.push(
      ...rows.map((c) => ({
        branch: code,
        branchName: branchName(code),
        containerNo: c.containerNo,
        size: c.size,
        containerType: c.containerType,
        stage: containerStage(c),
        depot: c.depot?.name || '',
      }))
    );
  }
  return out;
}

/** Everything that happened to a container, in all branches, oldest first. */
export async function containerHistory(containerNo) {
  const events = [];
  let size = '';
  let containerType = '';
  for (const code of BRANCH_CODES) {
    const trips = await runInBranch(code, async () =>
      await Container.find({ containerNo })
        .populate([
          { path: 'depot', select: 'name' },
          { path: 'booking', select: 'bookingNo' },
          { path: 'sailVessel', select: 'vesselName' },
          { path: 'createdBy', select: 'name' },
          { path: 'outBy', select: 'name' },
          { path: 'portInBy', select: 'name' },
          { path: 'sailBy', select: 'name' },
          { path: 'endedBy', select: 'name' },
        ])
        .lean()
    );
    for (const t of trips) {
      const where = { branch: code, branchName: branchName(code), depot: t.depot?.name || '' };
      if (t.live !== false) ({ size, containerType } = t);
      if (t.emptyInDate) {
        events.push({
          ...where,
          date: t.emptyInDate,
          event: 'Empty In',
          detail: `Returned empty to ${where.depot} (${where.branchName})${t.emptyInRef ? ` – ${t.emptyInRef}` : ''}`,
          by: t.createdBy?.name || '',
        });
      } else {
        events.push({
          ...where,
          date: t.inDate || t.createdAt,
          event: 'Added',
          detail: `Added to Container Master at ${where.depot} (${where.branchName})`,
          by: t.createdBy?.name || '',
        });
      }
      const bk = t.booking?.bookingNo ? ` for booking ${t.booking.bookingNo}` : '';
      if (t.outDate) events.push({ ...where, date: t.outDate, event: 'Depot Out', detail: `Out of ${where.depot}${bk}`, by: t.outBy?.name || '' });
      if (t.portInDate) events.push({ ...where, date: t.portInDate, event: 'Port In', detail: `At the port${bk}`, by: t.portInBy?.name || '' });
      if (t.sailDate) {
        const on = [t.sailVessel?.vesselName, t.sailVoyage].filter(Boolean).join(' ');
        events.push({ ...where, date: t.sailDate, event: 'Sailed', detail: `Sailed${on ? ` on ${on}` : ''}${bk}`, by: t.sailBy?.name || '' });
      }
    }
  }
  // Same day: keep the natural order of a trip.
  const ORDER = ['Added', 'Empty In', 'Depot Out', 'Port In', 'Sailed'];
  events.sort((a, b) => new Date(a.date) - new Date(b.date) || ORDER.indexOf(a.event) - ORDER.indexOf(b.event));
  return { containerNo, size, containerType, events };
}

/**
 * Empty return (Import → Container Depot In), run in the receiving branch: the container's current trip is closed
 * and a new live record starts at the chosen depot of this branch, Available for the next booking.
 * The container must have sailed. `expect` ({ branch, id }): the trip that must be the live one (the trip on the
 * import BL); refused when the container has moved on since. Returns the new record.
 */
export async function receiveEmpty({ containerNo, depotId, date, userId, ref = '', expect = null }) {
  const here = currentBranchCode();
  const no = String(containerNo || '').trim().toUpperCase();
  const found = await findLiveContainer(no);
  if (!found) throw new AppError(`Container ${no} is not in any Container Master`, 404);
  const { branch: from, container: old } = found;
  if (expect && (from !== expect.branch || String(old._id) !== String(expect.id))) {
    throw new AppError(`Container ${no} is no longer on this BL's trip (it is now at ${old.depot?.name || 'a depot'}, ${branchName(from)})`, 409);
  }
  if (old.status === 'Available') {
    throw new AppError(`Container ${no} is already empty at ${old.depot?.name || 'a depot'} (${branchName(from)})`, 409);
  }
  if (!old.sailDate) throw new AppError(`Container ${no} has not sailed yet, so it cannot be returned empty`, 409);
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new AppError('Choose the empty-in date');
  if (date < old.sailDate) throw new AppError(`The empty-in date cannot be before the sail date of ${no}`);
  const depot = await Depot.findById(depotId).select('_id name').lean();
  if (!depot) throw new AppError('Choose a depot of this branch');

  // Close the old trip first (so the new record can be the one live record), then start the new one.
  const closed = await runInBranch(from, async () =>
    await Container.updateOne({ _id: old._id, ...LIVE }, { $set: { live: false, endedAt: date, endedIn: here, endedBy: userId } })
  );
  if (!closed.modifiedCount) throw new AppError(`Container ${no} was just changed by someone else. Refresh and try again.`, 409);
  try {
    return await Container.create({
      containerNo: old.containerNo,
      size: old.size,
      containerType: old.containerType,
      line: old.line,
      purchaseDate: old.purchaseDate,
      inDate: old.inDate,
      depot: depot._id,
      status: 'Available',
      cameFrom: { branch: from, record: old._id },
      emptyInDate: date,
      emptyInRef: String(ref || '').slice(0, 80),
      createdBy: userId,
      updatedBy: userId,
    });
  } catch (err) {
    await runInBranch(from, async () =>
      await Container.updateOne({ _id: old._id }, { $set: { live: true, endedAt: null, endedIn: '', endedBy: null } })
    );
    throw err;
  }
}

/**
 * Undo of an empty return (Admin, Import → Container Depot In): removes the record the return started here and
 * makes the closed trip live again. Refused once the container has been used again (no longer Available here).
 */
export async function undoReceive({ newRecordId, from, oldRecordId }) {
  const fresh = await Container.findOne({ _id: newRecordId, ...LIVE }).lean();
  if (!fresh) throw new AppError('This container has moved on since it was returned, so the return cannot be undone', 409);
  if (fresh.status !== 'Available') {
    throw new AppError(`Container ${fresh.containerNo} is already out for a new booking, so the return cannot be undone`, 409);
  }
  const gone = await Container.deleteOne({ _id: fresh._id, status: 'Available', ...LIVE });
  if (!gone.deletedCount) throw new AppError(`Container ${fresh.containerNo} was just changed by someone else. Refresh and try again.`, 409);
  try {
    await runInBranch(from, async () =>
      await Container.updateOne({ _id: oldRecordId }, { $set: { live: true, endedAt: null, endedIn: '', endedBy: null } })
    );
  } catch (err) {
    await Container.create(fresh);
    throw err;
  }
  return fresh;
}
