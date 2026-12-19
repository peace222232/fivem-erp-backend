import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { here } from './importBlController.js';
import { importSteps } from '../utils/importSteps.js';
import { bookingStepsById } from '../utils/bookingSteps.js';
import { runInBranch } from '../utils/branchModel.js';

/**
 * GET /api/import/bl/:from/:id/steps — the import step bar of one BL arriving at this branch, and the sending
 * branch's export step bar of its booking (as on that branch's Booking 360, view only).
 */
export const getImportSteps = asyncHandler(async (req, res) => {
  const progress = await importSteps(here(), req.params.from, req.params.id);
  if (!progress) throw new AppError('BL not found', 404);
  let exportSide;
  try {
    exportSide = await runInBranch(progress.from.code, () => bookingStepsById(progress.booking));
  } catch {
    exportSide = null;
  }
  res.json({ ...progress, export: exportSide || { error: `Could not read ${progress.from.name}'s booking` } });
});
