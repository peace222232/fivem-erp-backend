import { isValidIMO } from './validators.js';

/** Most rows one Excel file may contain. */
export const MAX_IMPORT_ROWS = 5000;

const clean = (v) => (v === undefined || v === null ? '' : String(v).trim());

/**
 * Checks each uploaded row on its own. Values are kept exactly as given: only spaces at
 * the ends are removed, and code/name are upper-cased (the Vessel model does the same).
 * A row that fails gets status 'error'; the others are left without a status for now.
 */
export function prepareRows(input) {
  return input.map((r, i) => {
    const row = Number.isInteger(r?.row) && r.row > 0 ? r.row : i + 2;
    const vesselCode = clean(r?.vesselCode).toUpperCase();
    const vesselName = clean(r?.vesselName).toUpperCase();
    const imoCode = clean(r?.imoCode);

    const problems = [];
    if (!vesselCode) problems.push('Vessel Code is missing');
    if (!vesselName) problems.push('Vessel Name is missing');
    if (imoCode && !isValidIMO(imoCode)) problems.push('IMO Code is not a valid IMO number');

    return {
      row,
      vesselCode,
      vesselName,
      imoCode,
      status: problems.length ? 'error' : null,
      reason: problems.join('; '),
    };
  });
}

/**
 * Handles a Vessel Code that appears more than once in the same file:
 * - every copy identical: the first one is kept, the rest are marked 'duplicate';
 * - copies with different name or IMO: all of them are marked 'conflict' and skipped,
 *   because there is no way to know which one is right.
 */
export function markDuplicates(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (!r.vesselCode) continue;
    if (!groups.has(r.vesselCode)) groups.set(r.vesselCode, []);
    groups.get(r.vesselCode).push(r);
  }

  for (const [code, group] of groups) {
    if (group.length < 2) continue;
    const rowList = group.map((g) => g.row).join(', ');
    const versions = new Set(group.map((g) => `${g.vesselName}\u0000${g.imoCode}`));

    if (versions.size > 1) {
      const msg = `Vessel Code ${code} appears in rows ${rowList} with different details`;
      for (const g of group) {
        g.status = 'conflict';
        g.reason = [g.reason, msg].filter(Boolean).join('; ');
      }
    } else {
      for (const g of group.slice(1)) {
        if (!g.status) {
          g.status = 'duplicate';
          g.reason = `Same as row ${group[0].row}`;
        }
      }
    }
  }
}

/** Counts rows per status for the summary line. */
export function summarise(rows) {
  const count = (s) => rows.filter((r) => r.status === s).length;
  const ready = count('ready');
  return {
    total: rows.length,
    ready,
    error: count('error'),
    conflict: count('conflict'),
    duplicate: count('duplicate'),
    exists: count('exists'),
    skipped: rows.length - ready,
  };
}
