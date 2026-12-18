import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { here } from './importBlController.js';
import { importSteps } from '../utils/importSteps.js';

/** GET /api/import/bl/:from/:id/steps — the import step bar of one BL arriving at this branch. */
export const getImportSteps = asyncHandler(async (req, res) => {
  const progress = await importSteps(here(), req.params.from, req.params.id);
  if (!progress) throw new AppError('BL not found', 404);
  res.json(progress);
});
