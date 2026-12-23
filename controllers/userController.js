import User, { ROLES } from '../models/User.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery } from '../utils/listQuery.js';
import { BRANCHES, BRANCH_CODES, userBranches } from '../utils/branches.js';

// Employees (logins). Admin only. Logins are switched off, never deleted, so names on old records stay.
// Logins are shared by all branches; each has branch ticks (Mumbai, Dubai…). Admin enters every branch.
// The list shows the people who can enter the branch being worked in.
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

/** The chosen portal from the form: known codes only. Staff and Accounts work in one portal; only Admin enters them all. */
const checkBranches = (v, role) => {
  const list = [...new Set((Array.isArray(v) ? v : []).map((x) => String(x).toUpperCase()))];
  const bad = list.find((c) => !BRANCHES[c]);
  if (bad) throw new AppError(`Unknown branch ${bad}`);
  if (!list.length) throw new AppError('Choose the portal this person works in');
  if (role !== 'Admin' && list.length > 1) {
    throw new AppError('The portals are separate: a Staff or Accounts login can enter one portal only. Choose one.');
  }
  return BRANCH_CODES.filter((c) => list.includes(c));
};

/** Who can enter a branch: every Admin, and everyone else with that branch ticked (Mumbai for old logins). */
const inBranch = (code) =>
  code === 'MUM'
    ? { $or: [{ role: 'Admin' }, { branches: code }, { branches: { $exists: false } }, { branches: { $size: 0 } }] }
    : { $or: [{ role: 'Admin' }, { branches: code }] };

const view = (u) => ({
  _id: u._id,
  name: u.name,
  email: u.email,
  role: u.role,
  branches: userBranches(u),
  isActive: u.isActive,
  createdAt: u.createdAt,
  updatedAt: u.updatedAt,
});

export const listUsers = asyncHandler(async (req, res) => {
  const q = parseListQuery(req.query, SEARCH);
  const { page, limit, skip } = q;
  const here = req.branch ? inBranch(req.branch.code) : {};
  const filter = req.branch ? { $and: [q.filter, here] } : q.filter;
  const [rows, total, counts] = await Promise.all([
    User.find(filter).sort({ isActive: -1, name: 1 }).collation({ locale: 'en' }).skip(skip).limit(limit),
    User.countDocuments(filter),
    User.aggregate([{ $match: { $and: [{ isActive: true }, here] } }, { $group: { _id: '$role', n: { $sum: 1 } } }]),
  ]);
  const roleCounts = Object.fromEntries(ROLES.map((r) => [r, counts.find((c) => c._id === r)?.n || 0]));
  res.json({ data: rows.map(view), total, page, limit, pages: Math.max(Math.ceil(total / limit), 1), roleCounts });
});

export const createUser = asyncHandler(async (req, res) => {
  const b = req.body || {};
  const role = checkRole(b.role || 'Staff');
  const user = await User.create({
    name: String(b.name ?? '').trim(),
    email: cleanEmail(b.email),
    password: checkPassword(b.password),
    role,
    // A new login gets the branch being worked in unless another one is chosen.
    branches: checkBranches(b.branches === undefined ? [req.branch?.code || 'MUM'] : b.branches, role),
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
  user.isActive = isActive;
  // Logins ticked for two portals before this rule keep working until Admin chooses one of them.
  const wasAdmin = user.role === 'Admin';
  if (b.branches !== undefined || (wasAdmin && role !== 'Admin')) user.branches = checkBranches(b.branches ?? user.branches, role);
  user.role = role;
  await user.save();
  res.json(view(user));
});

export const resetUserPassword = asyncHandler(async (req, res) => {
  const user = await findOr404(req.params.id);
  user.password = checkPassword(req.body?.password);
  await user.save();
  res.json({ message: `Password changed for ${user.name}. They must log in again with the new password.` });
});
