import mongoose from 'mongoose';
import Agent from '../models/Agent.js';
import Port from '../models/Port.js';
import { asyncHandler, AppError } from '../middleware/asyncHandler.js';
import { parseListQuery, pick } from '../utils/listQuery.js';

const EDITABLE = ['agentCode', 'agentName', 'ports'];
const PORT_FIELDS = 'code name type';
const COLLATION = { locale: 'en', numericOrdering: true };
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const findOr404 = async (id) => {
  const agent = await Agent.findById(id);
  if (!agent) throw new AppError('Agent not found', 404);
  return agent;
};

/** Turns the posted ports into a clean list of existing Port ids (no repeats). */
async function cleanPorts(ports) {
  if (ports === undefined) return undefined;
  if (!Array.isArray(ports)) throw new AppError('Ports must be a list');
  const ids = [...new Set(ports.map(String))];
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new AppError('One of the ports is not valid');
  const found = await Port.countDocuments({ _id: { $in: ids } });
  if (found !== ids.length) throw new AppError('One of the ports no longer exists. Refresh and try again.');
  return ids;
}

async function checkUnique(code, excludeId) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return;
  const taken = await Agent.findOne({ agentCode: c, ...(excludeId ? { _id: { $ne: excludeId } } : {}) })
    .select('agentName')
    .lean();
  if (taken) throw new AppError(`Agent Code ${c} already exists (${taken.agentName})`, 409);
}

/**
 * GET /api/agents?search=&page=&limit=&port=<portId>
 * Search also matches the code or name of a port the agent covers.
 * port=<id> returns only that port's agents (used by bookings).
 */
export const listAgents = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parseListQuery(req.query, []);
  const search = String(req.query.search || '').trim();
  const and = [];

  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    const portIds = await Port.find({ $or: [{ code: rx }, { name: rx }] }).distinct('_id');
    and.push({ $or: [{ agentCode: rx }, { agentName: rx }, { ports: { $in: portIds } }] });
  }
  if (req.query.port) {
    if (!mongoose.isValidObjectId(req.query.port)) throw new AppError('Invalid port');
    and.push({ ports: req.query.port });
  }

  const filter = and.length ? { $and: and } : {};
  const [data, total] = await Promise.all([
    Agent.find(filter).sort({ agentName: 1 }).collation(COLLATION).skip(skip).limit(limit).populate('ports', PORT_FIELDS),
    Agent.countDocuments(filter),
  ]);
  res.json({ data, total, page, limit, pages: Math.max(Math.ceil(total / limit), 1) });
});

export const getAgent = asyncHandler(async (req, res) => {
  const agent = await findOr404(req.params.id);
  res.json(await agent.populate('ports', PORT_FIELDS));
});

export const createAgent = asyncHandler(async (req, res) => {
  const data = pick(req.body, EDITABLE);
  data.ports = (await cleanPorts(data.ports)) || [];
  await checkUnique(data.agentCode);
  const agent = await Agent.create({ ...data, createdBy: req.user._id, updatedBy: req.user._id });
  res.status(201).json(await agent.populate('ports', PORT_FIELDS));
});

export const updateAgent = asyncHandler(async (req, res) => {
  const agent = await findOr404(req.params.id);
  const changes = pick(req.body, EDITABLE);
  if ('ports' in changes) changes.ports = await cleanPorts(changes.ports);
  if ('agentCode' in changes) await checkUnique(changes.agentCode, agent._id);
  agent.set(changes);
  agent.updatedBy = req.user._id;
  await agent.save();
  res.json(await agent.populate('ports', PORT_FIELDS));
});

export const deleteAgent = asyncHandler(async (req, res) => {
  const agent = await findOr404(req.params.id);
  await agent.deleteOne();
  res.json({ message: `${agent.agentCode} – ${agent.agentName} deleted` });
});
