import { stateCodeFor, VALID_STATE_CODES } from './indiaStates.js';

export const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PINCODE_REGEX = /^[1-9][0-9]{5}$/;
export const PHONE_REGEX = /^\+?[0-9][0-9\s-]{6,17}[0-9]$/;
export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const TRN_REGEX = /^\d{15}$/;
export const isUae = (country) => /^(united arab emirates|uae|ae|u\.a\.e\.?)$/i.test(String(country || '').trim());
export const isIran = (country) => /^(iran|ir|irn|i\.?r\.? ?iran|islamic republic of iran|iran,? islamic republic of)$/i.test(String(country || '').trim());
export const IRAN_TAX_NO_REGEX = /^[A-Z0-9-]{5,20}$/;
export const isIndia = (country) => !country || /^(india|in|ind)$/i.test(String(country).trim());

/** IMO numbers are 7 digits; the last digit is a check digit. */
export function isValidIMO(value) {
  const imo = String(value).replace(/^IMO\s*/i, '').trim();
  if (!/^\d{7}$/.test(imo)) return false;
  const digits = imo.split('').map(Number);
  const sum = digits.slice(0, 6).reduce((acc, d, i) => acc + d * (7 - i), 0);
  return sum % 10 === digits[6];
}

// ISO 6346 container number: 3-letter owner code, category U/J/Z, 6-digit serial, check digit.
export const CONTAINER_NO_RE = /^[A-Z]{3}[UJZ]\d{7}$/;
const ISO_LETTER = 'A10B12C13D14E15F16G17H18I19J20K21L23M24N25O26P27Q28R29S30T31U32V34W35X36Y37Z38'
  .match(/[A-Z]\d+/g)
  .reduce((m, p) => ({ ...m, [p[0]]: Number(p.slice(1)) }), {});

/** The check digit (last digit) that a container number such as CBHU578184? must end with. */
export function containerCheckDigit(no) {
  const sum = no
    .slice(0, 10)
    .split('')
    .reduce((acc, ch, i) => acc + (ISO_LETTER[ch] ?? Number(ch)) * 2 ** i, 0);
  return (sum % 11) % 10;
}

/** Empty string when valid, otherwise the reason. */
export function containerNoProblem(value) {
  const no = String(value || '').trim().toUpperCase();
  if (!no) return 'Container No is required';
  if (!CONTAINER_NO_RE.test(no)) return 'Container No must be 4 letters (ending in U, J or Z) and 7 digits, e.g. CBHU5781844';
  const check = containerCheckDigit(no);
  if (check !== Number(no[10])) return `Container No ${no} fails the check digit: the last digit should be ${check}. Please check for a typing mistake.`;
  return '';
}

/**
 * Normalises and validates a Client / Consignee payload in place.
 * Indian tax / postal checks only apply when the country is India.
 * trn and emirate hold the UAE's TRN and emirate, or Iran's tax number and province (countryCode 'IR').
 * Returns a list of error messages (empty when valid).
 */
export function validateParty(data, { defaultCountry = 'India', countryCode = '', regions = [] } = {}) {
  const errors = [];
  const upper = ['panNo', 'gstNo', 'serviceTaxNo'];
  for (const f of upper) if (typeof data[f] === 'string') data[f] = data[f].trim().toUpperCase();
  for (const f of ['email1', 'email2']) if (typeof data[f] === 'string') data[f] = data[f].trim().toLowerCase();

  for (const f of ['trn', 'poBox']) if (typeof data[f] === 'string') data[f] = data[f].replace(/\s+/g, '').toUpperCase();
  if (!data.country) data.country = defaultCountry;
  const india = isIndia(data.country);

  for (const f of ['email1', 'email2']) {
    if (data[f] && !EMAIL_REGEX.test(data[f])) errors.push(`${f === 'email1' ? 'Email ID 1' : 'Email ID 2'} is not a valid email`);
  }
  for (const f of ['mobileNo', 'contactNo']) {
    if (data[f] && !PHONE_REGEX.test(data[f])) errors.push(`${f === 'mobileNo' ? 'Mobile No' : 'Contact No'} is not a valid phone number`);
  }

  if (india) {
    if (data.state && !data.stateCode) data.stateCode = stateCodeFor(data.state);
    if (data.stateCode && !VALID_STATE_CODES.has(data.stateCode)) errors.push('State Code is not a valid GST state code');
    if (data.pincode && !PINCODE_REGEX.test(data.pincode)) errors.push('Pincode must be 6 digits');
    if (data.panNo && !PAN_REGEX.test(data.panNo)) errors.push('PAN No must look like ABCDE1234F');
    if (data.gstNo) {
      if (!GSTIN_REGEX.test(data.gstNo)) {
        errors.push('GST No must be a valid 15-character GSTIN');
      } else {
        if (data.stateCode && data.gstNo.slice(0, 2) !== data.stateCode) {
          errors.push(`GST No starts with ${data.gstNo.slice(0, 2)} but State Code is ${data.stateCode}`);
        }
        if (data.panNo && data.gstNo.slice(2, 12) !== data.panNo) {
          errors.push('GST No does not contain the PAN No (characters 3-12)');
        }
      }
    }
  }
  const iran = countryCode === 'IR';
  if (data.trn && iran && !IRAN_TAX_NO_REGEX.test(data.trn)) errors.push('Tax No must be 5 to 20 letters, digits or dashes');
  if (data.trn && !iran && !TRN_REGEX.test(data.trn)) errors.push('TRN must be 15 digits');
  if (data.emirate && (iran ? isIran : isUae)(data.country) && regions.length && !regions.includes(data.emirate)) {
    errors.push(`${iran ? 'Province' : 'Emirate'} must be one of: ${regions.join(', ')}`);
  }
  return errors;
}
