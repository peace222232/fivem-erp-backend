import crypto from 'crypto';
import Counter from '../models/Counter.js';
import { AppError } from '../middleware/asyncHandler.js';

/**
 * A random number 1–999 that was never given before under `key` (a Counter document listing every number given).
 * Numbers of deleted documents stay listed, so none is given twice. Used for the import invoice, the import DO
 * (both under "importInvoiceNo:<prefix>", so a DO and an invoice never share a number) and import detention.
 * `what` is used in the message when all 999 are used, e.g. "import numbers for SHJNSA2612".
 */
export async function takeRandomNo(key, what) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await Counter.collection.findOne({ _id: key });
    const used = new Set(doc?.used || []);
    const free = [];
    for (let n = 1; n <= 999; n += 1) if (!used.has(n)) free.push(n);
    if (!free.length) throw new AppError(`All 999 ${what} are used this month`, 409);
    const n = free[crypto.randomInt(free.length)];
    try {
      // Takes the number only if nobody took it in the meantime.
      const r = await Counter.collection.updateOne({ _id: key, used: { $ne: n } }, { $push: { used: n } }, { upsert: true });
      if (r.modifiedCount || r.upsertedCount) return n;
    } catch (err) {
      if (err.code !== 11000) throw err; // someone took it at the same moment: try another
    }
  }
  throw new AppError('Could not give a number. Please try again.', 409);
}

export const pad3 = (n) => String(n).padStart(3, '0');
