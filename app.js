import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';

import authRoutes from './routes/authRoutes.js';
import clientRoutes from './routes/clientRoutes.js';
import consigneeRoutes from './routes/consigneeRoutes.js';
import vesselRoutes from './routes/vesselRoutes.js';
import salesPricingRoutes from './routes/salesPricingRoutes.js';
import portRoutes from './routes/portRoutes.js';
import agentRoutes from './routes/agentRoutes.js';
import bookingRoutes from './routes/bookingRoutes.js';
import carrierRoutes from './routes/carrierRoutes.js';
import depotRoutes from './routes/depotRoutes.js';
import containerRoutes from './routes/containerRoutes.js';
import depotOutRoutes from './routes/depotOutRoutes.js';
import dashboardRoutes from './routes/dashboardRoutes.js';
import searchRoutes from './routes/searchRoutes.js';
import blRoutes from './routes/blRoutes.js';
import portInRoutes from './routes/portInRoutes.js';
import vesselSailingRoutes from './routes/vesselSailingRoutes.js';
import transhipmentRoutes from './routes/transhipmentRoutes.js';
import switchBlRoutes from './routes/switchBlRoutes.js';
import switchInvoiceRoutes from './routes/switchInvoiceRoutes.js';
import reportRoutes from './routes/reportRoutes.js';
import userRoutes from './routes/userRoutes.js';
import incomeChargeRoutes from './routes/incomeChargeRoutes.js';
import exchangeRateRoutes from './routes/exchangeRateRoutes.js';
import exportInvoiceRoutes from './routes/exportInvoiceRoutes.js';
import backupRoutes from './routes/backupRoutes.js';
import branchRoutes from './routes/branchRoutes.js';
import importRoutes from './routes/importRoutes.js';
import importInvoiceRoutes from './routes/importInvoiceRoutes.js';
import importDetentionRoutes from './routes/importDetentionRoutes.js';
import { isRestoring } from './utils/backup.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';

export function createApp() {
  const app = express();

  // Render sits behind a proxy; needed for correct client IPs in rate limiting.
  app.set('trust proxy', 1);

  const allowed = (process.env.CLIENT_URL || 'http://localhost:5173')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);

  app.use(helmet());
  app.use(
    cors({
      origin(origin, cb) {
        if (!origin || allowed.includes(origin)) return cb(null, true);
        cb(new Error(`Origin ${origin} is not allowed by CORS`));
      },
    })
  );
  app.use(express.json({ limit: '1mb' }));
  if (process.env.NODE_ENV !== 'test') app.use(morgan(process.env.NODE_ENV === 'production' ? 'tiny' : 'dev'));

  app.get('/api/health', (_req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

  // While a restore replaces the tables, nothing else may change them.
  app.use((req, res, next) => {
    if (isRestoring() && req.method !== 'GET' && !req.path.startsWith('/api/backups')) {
      return res.status(503).json({ message: 'A backup is being restored. Please wait a minute and try again.' });
    }
    next();
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/clients', clientRoutes);
  app.use('/api/consignees', consigneeRoutes);
  app.use('/api/vessels', vesselRoutes);
  app.use('/api/sales-pricing', salesPricingRoutes);
  app.use('/api/ports', portRoutes);
  app.use('/api/agents', agentRoutes);
  app.use('/api/bookings', bookingRoutes);
  app.use('/api/carriers', carrierRoutes);
  app.use('/api/depots', depotRoutes);
  app.use('/api/containers', containerRoutes);
  app.use('/api/depot-out', depotOutRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/search', searchRoutes);
  app.use('/api/bl', blRoutes);
  app.use('/api/port-in', portInRoutes);
  app.use('/api/vessel-sailing', vesselSailingRoutes);
  app.use('/api/transhipment', transhipmentRoutes);
  app.use('/api/switch-bl', switchBlRoutes);
  app.use('/api/switch-invoices', switchInvoiceRoutes);
  app.use('/api/reports', reportRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/income-charges', incomeChargeRoutes);
  app.use('/api/exchange-rates', exchangeRateRoutes);
  app.use('/api/export-invoices', exportInvoiceRoutes);
  app.use('/api/backups', backupRoutes);
  app.use('/api/branches', branchRoutes);
  app.use('/api/import', importRoutes);
  app.use('/api/import-invoices', importInvoiceRoutes);
  app.use('/api/import-detentions', importDetentionRoutes);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
