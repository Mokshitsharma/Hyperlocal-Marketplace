import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { ZodError } from 'zod';
import { config } from './config.js';
import { ping } from './db/index.js';
import { TransitionError } from './domain/orderStateMachine.js';
import { authRouter } from './routes/auth.js';
import { catalogRouter } from './routes/catalog.js';
import { customerRouter } from './routes/customer.js';
import { driverRouter } from './routes/driver.js';
import { opsRouter } from './routes/ops.js';
import { paymentsRouter } from './routes/payments.js';
import { riderRouter } from './routes/rider.js';
import { storeRouter } from './routes/store.js';
import { countNeedingReview, OrderError } from './services/orders.js';
import { OtpError } from './services/otp.js';
import { getStartupReport } from './services/recovery.js';
import { services } from './services/registry.js';

const startedAt = Date.now();

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(cors({ origin: config.corsOrigins }));

  // Webhooks verify signatures over the raw body: mount before express.json().
  app.use('/api/driver', driverRouter);
  app.use('/api/payments', paymentsRouter);

  app.use(express.json({ limit: '100kb' }));

  /** Liveness + readiness. 503 when the database is unreachable. */
  app.get('/api/health', async (_req, res) => {
    const dbUp = await ping();
    const body = {
      ok: dbUp,
      db: dbUp ? 'up' : 'down',
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      integrations: {
        dispatch: services().dispatch.name,
        payments: services().payments.provider,
        otp: services().otp.demo ? 'demo' : 'sms',
      },
      orders_needing_review: dbUp ? await countNeedingReview() : null,
      startup_recovery: getStartupReport(),
    };
    res.status(dbUp ? 200 : 503).json(body);
  });

  app.use('/api/auth', authRouter);
  app.use('/api', catalogRouter);
  app.use('/api/store', storeRouter);
  app.use('/api/ops', opsRouter);
  app.use('/api/rider', riderRouter);
  app.use('/api', customerRouter); // /api/me, /api/checkout, /api/orders — mounted last: its auth guard covers everything it sees

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) return res.status(400).json({ error: err.issues[0]?.message ?? 'Invalid request' });
    if (err instanceof OrderError || err instanceof OtpError) return res.status(err.status).json({ error: err.message });
    if (err instanceof TransitionError) return res.status(409).json({ error: err.message });
    if (err instanceof SyntaxError) return res.status(400).json({ error: 'Malformed JSON' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on our side. Try again.' });
  });

  return app;
}
