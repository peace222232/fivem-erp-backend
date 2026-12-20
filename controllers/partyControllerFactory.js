import bcrypt from 'bcryptjs';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { nextCode } from '../models/Counter.js';
import { validateParty } from '../utils/validators.js';
import { currentBranch } from '../utils/branchModel.js';
import { EMIRATES, regionsOf } from '../utils/branches.js';
import { parseListQuery, paginate, pick } from '../utils/listQuery.js';

const COMMON_FIELDS = [
  'contactPerson', 'mobileNo', 'panNo', 'address', 'address1', 'address2',
  'city', 'pincode', 'state', 'stateCode', 'country', 'email1', 'email2', 'gstNo', 'mail', 'trn', 'emirate', 'poBox',
];

/**
 * Builds CRUD handlers for a party-type master (Client, Consignee).
 * Codes are generated on the server and never accepted from the request.
 * The portal password can only be set by an Admin (on create or via reset).
 */
export function makePartyController({ Model, codeField, nameField, prefix, label, extraFields = [] }) {
  const editable = [nameField, ...COMMON_FIELDS, ...extraFields];
  const searchFields = [codeField, nameField, 'contactPerson', 'city', 'email1', 'mobileNo', 'gstNo', 'trn'];

  const findOr404 = async (id, select) => {
    const doc = await Model.findById(id).select(select || '');
    if (!doc) throw new AppError(`${label} not found`, 404);
    return doc;
  };

  const checkPartyErrors = (data) => {
    const branch = currentBranch();
    const errors = validateParty(data, {
      defaultCountry: branch?.country || 'India',
      countryCode: branch?.countryCode || 'IN',
      regions: branch?.countryCode === 'IR' ? regionsOf(branch) : EMIRATES,
    });
    if (errors.length) throw new AppError(errors.join(', '), 400, errors);
  };

  const list = asyncHandler(async (req, res) => {
    const q = parseListQuery(req.query, searchFields);
    res.json(await paginate(Model, q, { [codeField]: 1 }));
  });

  const getOne = asyncHandler(async (req, res) => {
    res.json(await findOr404(req.params.id));
  });

  const create = asyncHandler(async (req, res) => {
    const data = pick(req.body, editable);
    if (!data[nameField]?.trim()) throw new AppError(`${label} Name is required`);
    checkPartyErrors(data);

    const code = await nextCode(codeField, prefix);
    const doc = new Model({
      ...data,
      [codeField]: code,
      portalUserId: code,
      createdBy: req.user._id,
      updatedBy: req.user._id,
    });

    const password = req.body.portalPassword;
    if (password && req.user.role === 'Admin') {
      if (String(password).length < 6) throw new AppError('Portal password must be at least 6 characters');
      doc.portalPassword = await bcrypt.hash(String(password), 12);
      doc.portalPasswordSet = true;
    }

    await doc.save();
    res.status(201).json(doc);
  });

  const update = asyncHandler(async (req, res) => {
    const doc = await findOr404(req.params.id);
    const changes = pick(req.body, editable);
    if (nameField in changes && !String(changes[nameField]).trim()) {
      throw new AppError(`${label} Name is required`);
    }

    const merged = { ...pick(doc.toObject(), editable), ...changes };
    checkPartyErrors(merged);

    doc.set(pick(merged, editable));
    doc.updatedBy = req.user._id;
    await doc.save();
    res.json(doc);
  });

  const remove = asyncHandler(async (req, res) => {
    const doc = await findOr404(req.params.id);
    await doc.deleteOne();
    res.json({ message: `${label} ${doc[codeField]} deleted` });
  });

  const resetPassword = asyncHandler(async (req, res) => {
    const password = String(req.body.password || '');
    if (password.length < 6) throw new AppError('Password must be at least 6 characters');
    const doc = await findOr404(req.params.id, '+portalPassword');
    doc.portalPassword = await bcrypt.hash(password, 12);
    doc.portalPasswordSet = true;
    doc.updatedBy = req.user._id;
    await doc.save();
    res.json({ message: `Portal password updated for ${doc[codeField]}` });
  });

  return { list, getOne, create, update, remove, resetPassword };
}
