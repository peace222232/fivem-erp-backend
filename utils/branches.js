/**
 * The company's branches. Each branch keeps all its business data (masters, bookings, BLs, invoices…)
 * in its own database; logins are shared and say which branches a person may enter.
 * Mumbai uses the database in MONGO_URI (all data entered before branches existed); every other branch
 * uses that name plus its dbSuffix. A new branch is a new entry here.
 */
const PLACEHOLDER = (what) => `${what} – TO BE ADDED`;

export const BRANCHES = {
  MUM: {
    code: 'MUM',
    name: 'Mumbai',
    dbSuffix: '',
    timeZone: 'Asia/Kolkata',
    country: 'India',
    countryCode: 'IN',
    currency: 'INR',
    tax: 'GST', // CGST + SGST or IGST by state, SAC codes, TDS
    yearStartMonth: 3, // invoice and receipt numbers run April–March
    roundTotal: true, // invoice total rounded to the rupee
    defaultTaxPercent: 18,
    // Ports whose arriving BLs this branch imports (Port of Discharge codes). Part 2 (Import) uses these.
    importPorts: ['INNSA'],
    importCountry: '',
    payCurrencies: ['INR', 'USD'],
    banks: [{ code: 'ICICI-CHEMBUR', label: 'ICICI BANK – CHEMBUR BRANCH – A/C 109805003079' }],
    company: null, // Mumbai's printouts keep the FIVEM India header they already have
  },
  DXB: {
    code: 'DXB',
    name: 'Dubai',
    dbSuffix: '_dubai',
    timeZone: 'Asia/Dubai',
    country: 'United Arab Emirates',
    countryCode: 'AE',
    currency: 'AED',
    tax: 'VAT', // one VAT % per line, typed on the invoice (5 or 0)
    yearStartMonth: 0, // calendar year
    roundTotal: false, // AED totals keep their fils
    defaultTaxPercent: 5,
    importPorts: [],
    importCountry: 'AE', // every UAE port
    payCurrencies: ['AED', 'USD'],
    banks: [{ code: 'DXB-BANK', label: PLACEHOLDER('DUBAI BANK ACCOUNT') }],
    company: {
      name: PLACEHOLDER('FIVEM DUBAI COMPANY NAME'),
      address: PLACEHOLDER('DUBAI ADDRESS'),
      phone: PLACEHOLDER('PHONE'),
      email: PLACEHOLDER('EMAIL'),
      trn: PLACEHOLDER('TRN'),
      bankName: PLACEHOLDER('BANK NAME'),
      accountName: PLACEHOLDER('ACCOUNT NAME'),
      accountNo: PLACEHOLDER('ACCOUNT NO'),
      iban: PLACEHOLDER('IBAN'),
      swift: PLACEHOLDER('SWIFT'),
    },
  },
};

export const BRANCH_CODES = Object.keys(BRANCHES);
export const DEFAULT_BRANCH = 'MUM';
export const EMIRATES = ['Abu Dhabi', 'Dubai', 'Sharjah', 'Ajman', 'Umm Al Quwain', 'Ras Al Khaimah', 'Fujairah'];

/** The branches a login may enter: Admin all of them, others their ticks (Mumbai for logins made before branches). */
export function userBranches(user) {
  if (!user) return [];
  if (user.role === 'Admin') return [...BRANCH_CODES];
  const own = (user.branches || []).filter((b) => BRANCHES[b]);
  return own.length ? own : [DEFAULT_BRANCH];
}

/** What the screens need to know about a branch (no database details). */
export function branchProfile(b) {
  const { dbSuffix, ...rest } = b;
  return { ...rest, emirates: b.countryCode === 'AE' ? EMIRATES : [] };
}
