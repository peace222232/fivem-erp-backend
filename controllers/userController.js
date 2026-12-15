import User, { ROLES } from '../models/User.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery } from '../utils/listQuery.js';

// Employees (logins). Admin only. Logins are switched off, never deleted, so names on old records stay.
const SEARCH = ['name', 'email', 'role'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const findOr404 = async (id) => {
  const user = await User.findById(id);
  if (!user) throw new AppError('Employee not found', 404);
  return user;
};

const cleanEmail = (v) => {
  const email = String(v ?? '').trim().toLowerCase();
  if (!email) throw new AppError('Email is required');
  if (!EMAIL_RE.test(email) || email.length > 120) throw new AppError('Email is not valid');
  return email;
};

const checkPassword = (v) => {
  const password = String(v ?? '');
  if (password.length < 6) throw new AppError('Password must be at least 6 characters');
  if (password.length > 72) throw new AppError('Password must be at most 72 characters');
  return password;
};

const checkRole = (v) => {
  if (!ROLES.includes(v)) throw new AppError(`Role must be ${ROLES.join(', ')}`);
  return v;
};

const view = (u) => ({
  _id: u._id,
  name: u.name,
  email: u.email,
  role: u.role,
  isActive: u.isActive,
  createdAt: u.createdAt,
  updatedAt: u.updatedAt,
});

export const listUsers = asyncHandler(async (req, res) => {
  const { filter, page, limit, skip } = parseListQuery(req.query, SEARCH);
  const [rows, total, counts] = await Promise.all([
    User.find(filter).sort({ isActive: -1, name: 1 }).collation({ locale: 'en' }).skip(skip).limit(limit),
    User.countDocuments(filter),
    User.aggregate([{ $match: { isActive: true } }, { $group: { _id: '$role', n: { $sum: 1 } } }]),
  ]);
  const roleCounts = Object.fromEntries(ROLES.map((r) => [r, counts.find((c) => c._id === r)?.n || 0]));
  res.json({ data: rows.map(view), total, page, limit, pages: Math.max(Math.ceil(total / limit), 1), roleCounts });
});

export const createUser = asyncHandler(async (req, res) => {
  const b = req.body || {};
  const user = await User.create({
    name: String(b.name ?? '').trim(),
    email: cleanEmail(b.email),
    password: checkPassword(b.password),
    role: checkRole(b.role || 'Staff'),
    isActive: true,
  });
  res.status(201).json(view(user));
});

export const updateUser = asyncHandler(async (req, res) => {
  const user = await findOr404(req.params.id);
  const b = req.body || {};
  const isSelf = user._id.equals(req.user._id);

  const role = b.role === undefined ? user.role : checkRole(b.role);
  const isActive = b.isActive === undefined ? user.isActive : Boolean(b.isActive);

  if (isSelf && role !== user.role) throw new AppError('You cannot change your own role');
  if (isSelf && !isActive) throw new AppError('You cannot switch off your own login');

  // Keep at least one working Admin login.
  if (user.role === 'Admin' && user.isActive && (role !== 'Admin' || !isActive)) {
    const others = await User.countDocuments({ _id: { $ne: user._id }, role: 'Admin', isActive: true });
    if (!others) throw new AppError('This is the only active Admin. Make another Admin first.');
  }

  if (b.name !== undefined) user.name = String(b.name).trim();
  if (b.email !== undefined) user.email = cleanEmail(b.email);
  user.role = role;
  user.isActive = isActive;
  await user.save();
  res.json(view(user));
});

export const resetUserPassword = asyncHandler(async (req, res) => {
  const user = await findOr404(req.params.id);
  user.password = checkPassword(req.body?.password);
  await user.save();
  res.json({ message: `Password changed for ${user.name}. They must log in again with the new password.` });
});
