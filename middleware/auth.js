import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import { AppError, asyncHandler } from './asyncHandler.js';
import { BRANCHES, userBranches } from '../utils/branches.js';
import { runInBranch } from '../utils/branchModel.js';

export const protect = asyncHandler(async (req, _res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) throw new AppError('Not logged in', 401);

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    throw new AppError('Session expired, please log in again', 401);
  }

  const user = await User.findById(payload.id);
  if (!user || !user.isActive) throw new AppError('User no longer has access', 401);
  if (user.passwordChangedAt && payload.iat * 1000 < user.passwordChangedAt.getTime()) {
    throw new AppError('Your password was changed, please log in again', 401);
  }
  req.user = user;

  // The branch the screen is working in. Branch data (bookings, masters, BLs…) is only reachable inside one.
  const code = String(req.get('x-branch') || '').trim().toUpperCase();
  if (!code) return next();
  // details 'CHOOSE_BRANCH' tells the screens to go back to Select Branch.
  if (!BRANCHES[code]) throw new AppError('Unknown branch. Choose the branch again.', 400, 'CHOOSE_BRANCH');
  if (!userBranches(user).includes(code)) {
    throw new AppError(`You do not have access to ${BRANCHES[code].name}. Choose another branch.`, 403, 'CHOOSE_BRANCH');
  }
  req.branch = BRANCHES[code];
  return runInBranch(code, () => next());
});

export const authorize = (...roles) => (req, _res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return next(new AppError('You do not have permission to do this', 403));
  }
  next();
};
