import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { isUuid } from '../db/queries.js';
import { listOrdersNeedingReview, OrderError, opsResolve } from '../services/orders.js';

/**
 * Minimal ops API until there's an admin panel. Auth: `x-ops-key: $OPS_API_KEY`.
 *   GET  /api/ops/orders/review          orders flagged needs_review or with rider search escalated
 *   POST /api/ops/orders/:id/resolve     { action: cancel | mark_delivered | redispatch | clear_flag, note? }
 */
export const opsRouter = Router();

opsRouter.use((req, _res, next) => {
  const key = req.header('x-ops-key') ?? '';
  const ok = !!config.opsApiKey && key.length === config.opsApiKey.length && timingSafeEqual(Buffer.from(key), Buffer.from(config.opsApiKey));
  if (!ok) throw new OrderError(config.opsApiKey ? 'Bad ops key' : 'Set OPS_API_KEY to use the ops API', 401);
  next();
});

opsRouter.get('/orders/review', async (_req, res) => res.json(await listOrdersNeedingReview()));

opsRouter.post('/orders/:id/resolve', async (req, res) => {
  if (!isUuid(req.params.id)) throw new OrderError('Order not found', 404);
  const { action, note } = z
    .object({ action: z.enum(['cancel', 'mark_delivered', 'redispatch', 'clear_flag']), note: z.string().max(200).optional() })
    .parse(req.body);
  res.json(await opsResolve(req.params.id, action, note));
});
