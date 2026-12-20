import mongoose from 'mongoose';

const str = { type: String, trim: true, default: '' };

// Fields shared by Client and Consignee masters (see the reference screens).
export const partyFields = {
  contactPerson: str,
  mobileNo: str,
  panNo: { ...str, uppercase: true },
  address: str,
  address1: str,
  address2: str,
  city: str,
  pincode: str,
  state: str,
  stateCode: str,
  country: { type: String, trim: true, default: 'India' }, // set to the branch's country when left blank
  email1: { ...str, lowercase: true },
  email2: { ...str, lowercase: true },
  gstNo: { ...str, uppercase: true },
  mail: { type: Boolean, default: true },
  // Dubai (UAE) parties: VAT Tax Registration Number, emirate and P.O. Box in place of GSTIN, state and PIN.
  // Bandar Abbas (Iran) keeps its tax number in trn and the province in emirate.
  trn: str,
  emirate: str,
  poBox: str,

  // Customer portal login. User ID is the party / consignee code.
  portalUserId: { type: String, trim: true },
  portalPassword: { type: String, select: false },
  portalPasswordSet: { type: Boolean, default: false },

  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
};

export const partySchemaOptions = {
  timestamps: true,
  toJSON: {
    transform(_doc, ret) {
      delete ret.portalPassword;
      delete ret.__v;
      return ret;
    },
  },
};
