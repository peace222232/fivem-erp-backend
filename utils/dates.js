import { AppError } from '../middleware/asyncHandler.js';
import { currentBranch } from './branchModel.js';

export const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/** Accepts YYYY-MM-DD (from a date picker) or a full ISO date; stores midnight UTC of that day. */
export function toDate(v, label) {
  if (blank(v)) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : new Date(NaN);
  if (Number.isNaN(d.getTime()) || (m && d.getUTCDate() !== +m[3])) throw new AppError(`${label} is not a valid date`);
  return d;
}

/** The time zone of the branch being worked in (India when there is none). */
export const branchTimeZone = () => currentBranch()?.timeZone || 'Asia/Kolkata';

/** Today's date where the branch is (India for Mumbai, UAE for Dubai), as midnight UTC like toDate() stores dates. */
export function todayLocal() {
  return toDate(new Intl.DateTimeFormat('en-CA', { timeZone: branchTimeZone() }).format(new Date()), 'Today');
}

/** dd-mm-yyyy of a stored date, for messages. */
export const fmtDay = (d) => (d ? new Date(d).toISOString().slice(0, 10).split('-').reverse().join('-') : '');
