import Vessel from '../models/Vessel.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery, paginate, pick } from '../utils/listQuery.js';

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
