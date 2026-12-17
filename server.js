import 'dotenv/config';
import { connectDB } from './config/db.js';
import { createApp } from './app.js';
import { loadPortsAndAgents } from './seed/portsAgents.js';
import { initBranches } from './utils/branchModel.js';
import { moveBranchMastersToShared } from './utils/sharedMasters.js';
import { prepareContainers } from './utils/containerTrips.js';
import User from './models/User.js';

if (!process.env.JWT_SECRET) {
  console.error('JWT_SECRET is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

const PORT = process.env.PORT || 5000;

connectDB()
  .then(async () => {
    // Each branch has its own database; this opens them and builds their indexes.
    await initBranches();
    // Logins made before branches existed belong to Mumbai.
    await User.updateMany({ branches: { $exists: false } }, { $set: { branches: ['MUM'] } });
    // First start only: fill the empty shared Port / Agent masters. A failure here must not stop the API.
    await loadPortsAndAgents().catch((err) => console.error('Could not load starting ports/agents:', err.message));
    // Port, Agent and Vessel Master are one list for every branch: move any branch's own old lists into it.
    await moveBranchMastersToShared().catch((err) => console.error('Could not share Port/Agent/Vessel Master:', err.message));
    // Containers: one live record per container number across branches (past trips kept for old BLs).
    await prepareContainers().catch((err) => console.error('Could not prepare containers:', err.message));
    createApp().listen(PORT, () => console.log(`FIVEM SHIPPING API running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
