import { stateCodeFor, VALID_STATE_CODES } from './indiaStates.js';

export const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PINCODE_REGEX = /^[1-9][0-9]{5}$/;
export const PHONE_REGEX = /^\+?[0-9][0-9\s-]{6,17}[0-9]$/;
export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const isIndia = (country) => !country || /^(india|in|ind)$/i.test(String(country).trim());

/** IMO numbers are 7 digits; the last digit is a check digit. */
export function isValidIMO(value) {
  const imo = String(value).replace(/^IMO\s*/i, '').trim();
  if (!/^\d{7}$/.test(imo)) return false;
  const digits = imo.split('').map(Number);
  const sum = digits.slice(0, 6).reduce((acc, d, i) => acc + d * (7 - i), 0);
  return sum % 10 === digits[6];
}

/**
 * Normalises and validates a Client / Consignee payload in place.
 * Indian tax / postal checks only apply when the country is India.
 * Returns a list of error messages (empty when valid).
 */
export function validateParty(data) {
  const errors = [];
  const upper = ['panNo', 'gstNo', 'serviceTaxNo'];
  for (const f of upper) if (typeof data[f] === 'string') data[f] = data[f].trim().toUpperCase();
  for (const f of ['email1', 'email2']) if (typeof data[f] === 'string') data[f] = data[f].trim().toLowerCase();

  if (!data.country) data.country = 'India';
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
  return errors;
}
