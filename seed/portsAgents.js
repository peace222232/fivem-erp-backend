// Loads the starting Port Master and Agent Master (data/ports-agents.json, taken from TransVision).
// Each list is filled only while it is empty, so edits and deletions made in the ERP are never undone.
// Runs automatically when the server starts; can also be run by hand: npm run seed:ports
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Port from '../models/Port.js';
import Agent from '../models/Agent.js';
import { currentBranch, runInBranch } from '../utils/branchModel.js';

const DATA_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'ports-agents.json');

/** In the branch being worked in. withAgents: false loads only the ports (a new branch starts with no agents). */
export async function loadPortsAndAgents(log = console.log, { withAgents = true } = {}) {
  const { ports, agents } = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  const result = { ports: 0, agents: 0 };
  const branchName = currentBranch()?.name || '';

  if ((await Port.estimatedDocumentCount()) === 0) {
    await Port.insertMany(ports, { ordered: false });
    result.ports = ports.length;
  }

  if (withAgents && (await Agent.estimatedDocumentCount()) === 0) {
    const ids = new Map((await Port.find().select('code type').lean()).map((p) => [`${p.type}|${p.code}`, p._id]));
    const docs = agents.map((a) => ({
      agentCode: a.agentCode,
      agentName: a.agentName,
      ports: a.ports.map((p) => ids.get(`${p.type}|${p.code}`)).filter(Boolean),
    }));
    await Agent.insertMany(docs, { ordered: false });
    result.agents = docs.length;
  }

  if (result.ports || result.agents) {
    log(`Starting lists loaded${branchName ? ` for ${branchName}` : ''}: ${result.ports} ports/ICDs, ${result.agents} agents.`);
  }
  return result;
}

// Run directly: node seed/portsAgents.js
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { default: mongoose } = await import('mongoose');
  await import('dotenv/config');
  const { connectDB } = await import('../config/db.js');
  try {
    await connectDB();
    const r = await runInBranch('MUM', () => loadPortsAndAgents());
    if (!r.ports && !r.agents) console.log('Port and Agent lists already have data - nothing loaded.');
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
