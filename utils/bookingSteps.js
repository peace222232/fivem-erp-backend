import ExportInvoice from '../models/ExportInvoice.js';
import Booking from '../models/Booking.js';
import Container from '../models/Container.js';
import BillOfLading from '../models/BillOfLading.js';
import { tsStepsFor } from './transhipment.js';
import { switchStepFor } from './switchBl.js';

/**
 * The step bar of Booking 360, in this order:
 * Booked → DO (CRO) issued → Containers out → Draft BL Prepared → Container Port In → Vessel Sailed →
 * [T/S Arrived → T/S Sailed, for each T/S port of ours → Switch BL issued] →
 * Invoice approved → Invoice Paid → Final BL issued.
 *
 * Each step: { key, label, state: 'done' | 'pending' | 'credit', date, by, note }.
 * A step is done only when ALL containers (or ALL BLs) have reached it; otherwise `note` says how far ("3 of 4").
 * 'credit' is used only by Invoice Paid: every unpaid invoice is on CREDIT, so `note` gives the due date.
 */
const nameOf = (u) => (u && typeof u === 'object' ? u.name || '' : '');

/** The latest { date, by } among items, or nulls. */
function latest(items) {
  let best = null;
  for (const it of items) if (it.date && (!best || new Date(it.date) > new Date(best.date))) best = it;
  return best ? { date: best.date, by: best.by || '' } : { date: null, by: '' };
}

const fmt = (d) => {
  const x = new Date(d);
  return `${String(x.getUTCDate()).padStart(2, '0')}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${x.getUTCFullYear()}`;
};

/**
 * @param booking  the booking (lean), with createdBy and croIssuedBy populated with name
 * @param containers  its containers out of the depot (lean), with outBy, portInBy, sailBy populated
 * @param bls  its BLs (lean), with createdBy and finalBy populated
 */
export async function bookingSteps(booking, containers, bls) {
  const total = (booking.lines || []).reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  const of = (n, m, what) => `${n} of ${m} ${what}`;
  const steps = [];

  steps.push({ key: 'booked', label: 'Booked', state: 'done', date: booking.bookingDate || booking.createdAt, by: nameOf(booking.createdBy), note: '' });

  steps.push({
    key: 'cro', label: 'DO (CRO) issued',
    state: booking.croIssuedAt ? 'done' : 'pending',
    date: booking.croIssuedAt || null, by: nameOf(booking.croIssuedBy),
    note: booking.croIssuedAt ? '' : 'CRO PDF not downloaded yet',
  });

  // Containers: out, at the port, sailed. All of the booking's containers must reach the step.
  const containerStep = (key, label, dateKey, byKey, what) => {
    const reached = containers.filter((c) => c[dateKey]);
    const done = total > 0 && reached.length >= total;
    const last = latest(reached.map((c) => ({ date: c[dateKey], by: nameOf(c[byKey]) })));
    return { key, label, state: done ? 'done' : 'pending', ...(done ? last : { date: null, by: '' }), note: done ? '' : of(reached.length, total, what) };
  };
  steps.push(containerStep('out', 'Containers out', 'outDate', 'outBy', 'out'));

  // Draft BL: every container of the booking is on a BL.
  const onBl = bls.reduce((s, b) => s + (b.containers?.length || 0), 0);
  const draftDone = bls.length > 0 && total > 0 && onBl >= total;
  steps.push({
    key: 'draft', label: 'Draft BL Prepared',
    state: draftDone ? 'done' : 'pending',
    ...(draftDone ? latest(bls.map((b) => ({ date: b.createdAt, by: nameOf(b.createdBy) }))) : { date: null, by: '' }),
    note: draftDone ? '' : bls.length ? of(onBl, total, 'containers on a BL') : 'No BL yet',
  });

  steps.push(containerStep('portIn', 'Container Port In', 'portInDate', 'portInBy', 'at the port'));
  steps.push(containerStep('sailed', 'Vessel Sailed', 'sailDate', 'sailBy', 'sailed'));

  // Transhipment: T/S Arrived and T/S Sailed for each T/S port one of our branches works at (none for direct bookings).
  steps.push(...(await tsStepsFor(booking, containers, total).catch(() => [])));
  steps.push(...(await switchStepFor(booking, bls).catch(() => [])));

  // Invoices: every BL must have an approved invoice, then be paid (or on CREDIT).
  const invoices = bls.length
    ? await ExportInvoice.find({ bl: { $in: bls.map((b) => b._id) } })
        .select('bl invAct checked checkedAt checkedBy credit creditDate actualTotal balanceAmount payments.status payments.approvedAt payments.approvedBy')
        .populate([{ path: 'checkedBy', select: 'name' }, { path: 'payments.approvedBy', select: 'name' }])
        .lean()
    : [];
  const invOf = new Map();
  for (const i of invoices) {
    const k = String(i.bl);
    if (!invOf.has(k)) invOf.set(k, []);
    invOf.get(k).push(i);
  }
  const blInvoices = bls.map((b) => invOf.get(String(b._id)) || []);
  const noBl = { state: 'pending', date: null, by: '', note: 'No BL yet' };

  const approvedBls = blInvoices.filter((list) => list.length && list.every((i) => i.checked));
  const approvedDone = bls.length > 0 && approvedBls.length === bls.length;
  steps.push({
    key: 'approved', label: 'Invoice approved',
    ...(!bls.length
      ? noBl
      : approvedDone
        ? { state: 'done', ...latest(invoices.map((i) => ({ date: i.checkedAt, by: nameOf(i.checkedBy) }))), note: '' }
        : {
            state: 'pending', date: null, by: '',
            note: invoices.length ? of(approvedBls.length, bls.length, bls.length === 1 ? 'BL' : 'BLs') : 'No invoice yet',
          }),
  });

  const isPaid = (i) => i.checked && i.actualTotal > 0 && i.balanceAmount <= 0.004;
  const paidBls = blInvoices.filter((list) => list.length && list.every(isPaid));
  const unpaid = blInvoices.filter((list) => !(list.length && list.every(isPaid)));
  const onCredit = unpaid.length > 0 && unpaid.every((list) => list.length && list.every((i) => isPaid(i) || (i.checked && i.credit === 'CREDIT')));
  const payDates = invoices.flatMap((i) => (i.payments || []).filter((p) => p.status !== 'PENDING').map((p) => ({ date: p.approvedAt, by: nameOf(p.approvedBy) })));
  let paidStep;
  if (!bls.length) paidStep = noBl;
  else if (!unpaid.length) paidStep = { state: 'done', ...latest(payDates), note: '' };
  else if (onCredit) {
    const due = invoices.filter((i) => !isPaid(i) && i.creditDate).map((i) => new Date(i.creditDate)).sort((a, b) => a - b)[0];
    paidStep = { state: 'credit', date: null, by: '', note: `CREDIT${due ? `: due ${fmt(due)}` : ''}` };
  } else {
    paidStep = { state: 'pending', date: null, by: '', note: invoices.length ? of(paidBls.length, bls.length, bls.length === 1 ? 'BL paid' : 'BLs paid') : 'No invoice yet' };
  }
  steps.push({ key: 'paid', label: 'Invoice Paid', ...paidStep });

  // Final BL: every BL is RFS or SOB.
  const finals = bls.filter((b) => b.blType === 'RFS' || b.blType === 'SOB');
  const finalDone = bls.length > 0 && finals.length === bls.length;
  const finalWhen = latest(finals.map((b) => ({ date: b.finalAt, by: nameOf(b.finalBy) })));
  steps.push({
    key: 'final', label: 'Final BL issued',
    ...(!bls.length
      ? noBl
      : finalDone
        ? { state: 'done', ...finalWhen, note: finals.some((b) => !b.finalAt) && !finalWhen.date ? 'Date not recorded' : '' }
        : { state: 'pending', date: null, by: '', note: of(finals.length, bls.length, bls.length === 1 ? 'BL final' : 'BLs final') }),
  });

  return { steps, invoices: invoices.map((i) => ({ _id: i._id, bl: i.bl, invAct: i.invAct })) };
}

/**
 * Booking 360's step bar for one booking of the current branch, loaded here (the import BL page of the other
 * branch reads it through runInBranch). Same containers and BLs as Booking 360 uses. Null if there is no booking.
 */
export async function bookingStepsById(id) {
  const booking = await Booking.findById(id)
    .select('bookingNo bookingDate createdAt createdBy croIssuedAt croIssuedBy lines.quantity status transhipment1.place transhipment2.place transhipment3.place')
    .populate([{ path: 'createdBy', select: 'name' }, { path: 'croIssuedBy', select: 'name' }])
    .lean();
  if (!booking) return null;
  const [containers, bls] = await Promise.all([
    Container.find({ booking: booking._id, status: 'Depot Out' })
      .select('outDate outBy portInDate portInBy sailDate sailBy')
      .populate([{ path: 'outBy', select: 'name' }, { path: 'portInBy', select: 'name' }, { path: 'sailBy', select: 'name' }])
      .lean(),
    BillOfLading.find({ booking: booking._id })
      .select('blNo blType containers.containerNo createdAt createdBy finalAt finalBy')
      .populate([{ path: 'createdBy', select: 'name' }, { path: 'finalBy', select: 'name' }])
      .sort({ createdAt: 1 })
      .lean(),
  ]);
  const { steps } = await bookingSteps(booking, containers, bls);
  return { bookingNo: booking.bookingNo, status: booking.status, steps };
}
