// Money maths for export invoices. Amounts are in the branch's currency, rounded half-up to 2 decimals (INR, AED)
// or to whole rials (IRR).

/** Half-up to 2 decimals without binary surprises (8038.325 → 8038.33). */
export function round2(n) {
  const x = Number(n) || 0;
  const sign = x < 0 ? -1 : 1;
  return (sign * Math.round(Number(`${Math.abs(x).toFixed(10)}e2`))) / 100;
}

/** Half-up to the decimals of the branch's currency: 2, or 0 for rials. */
export function roundTo(n, dp = 2) {
  if (dp !== 0) return round2(n);
  const x = Number(n) || 0;
  return (x < 0 ? -1 : 1) * Math.round(Number(Math.abs(x).toFixed(6)));
}

/**
 * Works out one line. CGST and SGST are each half the GST %, worked out separately (as on the sample),
 * unless the GST Amount was typed by hand (gstManual), which is then split in two.
 * dp: the decimals of the branch's currency.
 */
export function calcLine(line, gstType, dp = 2) {
  const l = { ...line };
  const fx = l.currency === '$' ? Number(l.exRate) || 0 : 1;
  l.amount = roundTo((Number(l.rate) || 0) * (Number(l.qty) || 0) * fx, dp);
  const pct = Number(l.gstPercent) || 0;
  Object.assign(l, { cgstPercent: 0, cgstAmount: 0, sgstPercent: 0, sgstAmount: 0, igstPercent: 0, igstAmount: 0 });
  if (gstType === 'VAT') {
    // Dubai and Bandar Abbas: one VAT amount per line, not split.
    l.gstAmount = roundTo(l.gstManual ? l.gstAmount : (l.amount * pct) / 100, dp);
  } else if (gstType === 'IGST') {
    l.gstAmount = l.gstManual ? round2(l.gstAmount) : round2((l.amount * pct) / 100);
    l.igstPercent = pct;
    l.igstAmount = l.gstAmount;
  } else {
    const half = l.gstManual ? round2(l.gstAmount / 2) : round2((l.amount * pct) / 200);
    l.cgstPercent = pct / 2;
    l.sgstPercent = pct / 2;
    l.cgstAmount = half;
    l.sgstAmount = l.gstManual ? round2(l.gstAmount - half) : half;
    l.gstAmount = round2(l.cgstAmount + l.sgstAmount);
  }
  l.total = round2(l.amount + l.gstAmount);
  return l;
}

/** Invoice totals from its lines; the actual total is rounded to the rupee unless roundToWhole is false (Dubai). */
export function calcTotals(lines, paid = 0, tds = 0, { roundToWhole = true } = {}) {
  const sum = (k) => round2(lines.reduce((s, l) => s + (Number(l[k]) || 0), 0));
  const amount = sum('amount');
  const gstAmount = sum('gstAmount');
  const totalAmount = round2(amount + gstAmount);
  const actualTotal = roundToWhole ? Math.round(totalAmount) : totalAmount;
  return {
    amount,
    gstAmount,
    cgstAmount: sum('cgstAmount'),
    sgstAmount: sum('sgstAmount'),
    igstAmount: sum('igstAmount'),
    totalAmount,
    roundOff: round2(actualTotal - totalAmount),
    actualTotal,
    paymentAmount: round2(paid),
    tdsAmount: round2(tds),
    balanceAmount: round2(actualTotal - paid - tds),
  };
}

/**
 * Numbering year of a stored date (midnight UTC). Mumbai (starts April): April 2026 – March 2027 → "2627".
 * Dubai (calendar year, startMonth 0): 2026 → "2026".
 */
export function financialYear(d, startMonth = 3) {
  if (startMonth === 0) return String(d.getUTCFullYear());
  const y = d.getUTCFullYear() % 100;
  const start = d.getUTCMonth() >= 3 ? y : (y + 99) % 100;
  return `${String(start).padStart(2, '0')}${String((start + 1) % 100).padStart(2, '0')}`;
}

/** YYMM of a stored date, e.g. December 2026 → 2612. */
export const yymm = (d) => `${String(d.getUTCFullYear() % 100).padStart(2, '0')}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

/** FVM/NSA/1226/0001 → FVMNSA2612001 (prefix + branch + YYMM + running no, TransVision style). */
export function blActOf(blNo) {
  const m = /^([A-Z]+)\/([A-Z0-9]+)\/(\d{2})(\d{2})\/(\d+)$/.exec(String(blNo || ''));
  if (!m) return String(blNo || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const [, prefix, branch, mm, yy, seq] = m;
  return `${prefix}${branch}${yy}${mm}${String(Number(seq)).padStart(3, '0')}`;
}
