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
    decimals: 2, // paise
    maxRate: 1000, // highest USD → INR rate accepted (catches typing mistakes)
    maxAmount: 1e10,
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
    decimals: 2, // fils
    maxRate: 1000,
    maxAmount: 1e10,
    taxNoWord: 'TRN', // the party's tax number, kept in the party's "trn"
    regionWord: 'Emirate', // kept in the party's "emirate"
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
  BND: {
    code: 'BND',
    name: 'Bandar Abbas',
    dbSuffix: '_bandar',
    timeZone: 'Asia/Tehran',
    country: 'Iran',
    countryCode: 'IR',
    currency: 'IRR',
    tax: 'VAT', // one VAT % per line, typed on the invoice (10 or 0), as in Dubai
    yearStartMonth: 0, // calendar year
    roundTotal: true, // whole rials
    defaultTaxPercent: 10,
    decimals: 0, // rial amounts have no decimals
    maxRate: 1e7, // 1 USD is hundreds of thousands of rials or more
    maxAmount: 1e13,
    taxNoWord: 'Tax No',
    regionWord: 'Province',
    importPorts: [],
    importCountry: 'IR', // every Iranian port
    payCurrencies: ['IRR', 'USD'],
    banks: [{ code: 'BND-BANK', label: PLACEHOLDER('BANDAR ABBAS BANK ACCOUNT') }],
    company: {
      name: PLACEHOLDER('FIVEM BANDAR ABBAS COMPANY NAME'),
      address: PLACEHOLDER('BANDAR ABBAS ADDRESS'),
      phone: PLACEHOLDER('PHONE'),
      email: PLACEHOLDER('EMAIL'),
      taxNoLabel: 'Tax No', // printed before the number below (TRN when left out)
      trn: PLACEHOLDER('TAX NO'),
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
export const IRAN_PROVINCES = [
  'Alborz', 'Ardabil', 'Bushehr', 'Chaharmahal and Bakhtiari', 'East Azerbaijan', 'Fars', 'Gilan', 'Golestan', 'Hamadan',
  'Hormozgan', 'Ilam', 'Isfahan', 'Kerman', 'Kermanshah', 'Khuzestan', 'Kohgiluyeh and Boyer-Ahmad', 'Kurdistan', 'Lorestan',
  'Markazi', 'Mazandaran', 'North Khorasan', 'Qazvin', 'Qom', 'Razavi Khorasan', 'Semnan', 'Sistan and Baluchestan',
  'South Khorasan', 'Tehran', 'West Azerbaijan', 'Yazd', 'Zanjan',
];
/** The emirates (UAE) or provinces (Iran) offered on the branch's Client and Consignee forms. */
export const regionsOf = (b) => ({ AE: EMIRATES, IR: IRAN_PROVINCES })[b?.countryCode] || [];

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
  return { ...rest, regions: regionsOf(b), emirates: b.countryCode === 'AE' ? EMIRATES : [] };
}
