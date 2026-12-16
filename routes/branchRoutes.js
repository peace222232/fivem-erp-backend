import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { BRANCHES, BRANCH_CODES, userBranches, branchProfile } from '../utils/branches.js';

const router = Router();
router.use(protect);

/** GET /api/branches — every branch, and whether this login may enter it (for the Select Branch screen). */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const mine = userBranches(req.user);
    res.json({ branches: BRANCH_CODES.map((code) => ({ code, name: BRANCHES[code].name, allowed: mine.includes(code) })) });
  })
);

/** GET /api/branches/:code — what the screens need for one branch (currency, tax, time zone, printout header). */
router.get(
  '/:code',
  asyncHandler(async (req, res) => {
    const code = String(req.params.code).toUpperCase();
    if (!BRANCHES[code]) throw new AppError('Unknown branch', 404);
    if (!userBranches(req.user).includes(code)) throw new AppError(`You do not have access to ${BRANCHES[code].name}`, 403);
    res.json(branchProfile(BRANCHES[code]));
  })
);

export default router;
