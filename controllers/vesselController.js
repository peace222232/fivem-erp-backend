import Vessel from '../models/Vessel.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery, paginate, pick } from '../utils/listQuery.js';
import { MAX_IMPORT_ROWS, prepareRows, markDuplicates, summarise } from '../utils/vesselImport.js';

const EDITABLE = ['vesselCode', 'vesselName', 'imoCode'];
const SEARCH = ['vesselCode', 'vesselName', 'imoCode'];

const findOr404 = async (id) => {
  const doc = await Vessel.findById(id);
  if (!doc) throw new AppError('Vessel not found', 404);
  return doc;
};

export const listVessels = asyncHandler(async (req, res) => {
  res.json(await paginate(Vessel, parseListQuery(req.query, SEARCH), { vesselName: 1 }));
});

export const getVessel = asyncHandler(async (req, res) => {
  res.json(await findOr404(req.params.id));
});

export const createVessel = asyncHandler(async (req, res) => {
  const vessel = await Vessel.create({
    ...pick(req.body, EDITABLE),
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });
  res.status(201).json(vessel);
});

export const updateVessel = asyncHandler(async (req, res) => {
  const vessel = await findOr404(req.params.id);
  vessel.set(pick(req.body, EDITABLE));
  vessel.updatedBy = req.user._id;
  await vessel.save();
  res.json(vessel);
});

export const deleteVessel = asyncHandler(async (req, res) => {
  const vessel = await findOr404(req.params.id);
  await vessel.deleteOne();
  res.json({ message: `Vessel ${vessel.vesselName} deleted` });
});

/** All vessels (code, name, IMO) for the Export to Excel button. */
export const exportVessels = asyncHandler(async (_req, res) => {
  const data = await Vessel.find({})
    .select('vesselCode vesselName imoCode -_id')
    .sort({ vesselName: 1 })
    .collation({ locale: 'en', numericOrdering: true })
    .lean();
  res.json({ data, total: data.length });
});

/**
 * Bulk import from an Excel sheet (Admin only). Body: { rows: [{ row, vesselCode, vesselName, imoCode }], dryRun }.
 * Every rule is checked here, so the result is the same whether or not the preview was used.
 * With dryRun: true nothing is saved and the per-row result is returned for the preview.
 */
export const importVessels = asyncHandler(async (req, res) => {
  const { rows, dryRun = false } = req.body || {};
  if (!Array.isArray(rows) || rows.length === 0) throw new AppError('The file has no vessel rows to import', 400);
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new AppError(`The file has ${rows.length} rows. The limit is ${MAX_IMPORT_ROWS} per file; please split it.`, 400);
  }

  const prepared = prepareRows(rows);
  markDuplicates(prepared);

  // Codes that are already in Vessel Master are skipped; the existing record is kept.
  const candidates = prepared.filter((r) => !r.status);
  const existing = await Vessel.find({ vesselCode: { $in: candidates.map((r) => r.vesselCode) } })
    .select('vesselCode vesselName')
    .lean();
  const existingByCode = new Map(existing.map((v) => [v.vesselCode, v.vesselName]));
  for (const r of candidates) {
    if (existingByCode.has(r.vesselCode)) {
      r.status = 'exists';
      r.reason = `Already in Vessel Master (${existingByCode.get(r.vesselCode)})`;
    } else {
      r.status = 'ready';
    }
  }

  const ready = prepared.filter((r) => r.status === 'ready');
  if (!dryRun && ready.length) {
    const docs = ready.map((r) => ({
      vesselCode: r.vesselCode,
      vesselName: r.vesselName,
      imoCode: r.imoCode,
      createdBy: req.user._id,
      updatedBy: req.user._id,
    }));
    try {
      await Vessel.insertMany(docs, { ordered: false });
    } catch (err) {
      // Someone added the same code between the check and the save: report it, keep the rest.
      const writeErrors = err.writeErrors || [];
      if (!writeErrors.length || writeErrors.some((w) => (w.code ?? w.err?.code) !== 11000)) throw err;
      for (const w of writeErrors) {
        const r = ready[w.index ?? w.err?.index];
        if (r) {
          r.status = 'exists';
          r.reason = 'Already in Vessel Master';
        }
      }
    }
  }

  const summary = summarise(prepared);
  res.status(dryRun ? 200 : 201).json({ dryRun: Boolean(dryRun), summary, rows: prepared });
});
