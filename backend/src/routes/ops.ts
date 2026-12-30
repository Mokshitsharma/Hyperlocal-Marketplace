import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { AREAS, CATEGORIES } from '../domain/catalog.js';
import { isUuid } from '../db/queries.js';
import { listOrdersNeedingReview, OrderError, opsResolve } from '../services/orders.js';

/**
 * Ops API, used by the ops panel (store dashboard, /ops). Auth: `x-ops-key: $OPS_API_KEY`.
 *   GET  /api/ops/summary                today's numbers
 *   GET|POST /api/ops/stores, PATCH /api/ops/stores/:id   shops: add, verify, suspend, commission
 *   GET|POST /api/ops/riders, PATCH /api/ops/riders/:id   riders: add, block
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

// ---- numbers, shops and riders ----

const { stores: S, drivers: D, orders: O } = schema;
const phone = z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number');
const area = z.enum(AREAS.map((a) => a.name) as [string, ...string[]]);
const at = (name: string) => AREAS.find((a) => a.name === name)!;

opsRouter.get('/summary', async (_req, res) => {
  const today = sql`${O.placed_at} >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'`;
  const [row] = await db
    .select({
      orders: sql<number>`(count(*) filter (where ${today}))::int`,
      delivered: sql<number>`(count(*) filter (where ${today} and ${O.status} = 'delivered'))::int`,
      cancelled: sql<number>`(count(*) filter (where ${today} and ${O.status} = 'cancelled'))::int`,
      sales: sql<number>`coalesce(sum(${O.total}) filter (where ${today} and ${O.status} = 'delivered'), 0)::int`,
      running: sql<number>`(count(*) filter (where ${O.status} not in ('delivered', 'cancelled')))::int`,
    })
    .from(O);
  res.json({ ...row, areas: AREAS.map((a) => a.name), categories: CATEGORIES });
});

opsRouter.get('/stores', async (_req, res) => res.json(await db.select().from(S).orderBy(asc(S.name))));

opsRouter.post('/stores', async (req, res) => {
  const b = z
    .object({
      name: z.string().trim().min(2).max(80),
      address: z.string().trim().min(5).max(160),
      area,
      category: z.enum(CATEGORIES.map((c) => c.id) as [string, ...string[]]),
      owner_contact: phone,
    })
    .parse(req.body);
  const [store] = await db.insert(S).values({ ...b, geo_lat: at(b.area).lat, geo_lng: at(b.area).lng }).onConflictDoNothing().returning();
  if (!store) throw new OrderError('A shop with this number exists already', 409);
  res.status(201).json(store); // "pending": hidden from customers until it is verified
});

opsRouter.patch('/stores/:id', async (req, res) => {
  const patch = z
    .object({ verified_status: z.enum(['verified', 'suspended']), commission_rate: z.number().min(0).max(0.5) })
    .partial()
    .refine((p) => Object.keys(p).length, 'Nothing to change')
    .parse(req.body);
  const [store] = isUuid(req.params.id) ? await db.update(S).set(patch).where(eq(S.id, req.params.id)).returning() : [];
  if (!store) throw new OrderError('Shop not found', 404);
  res.json(store);
});

opsRouter.get('/riders', async (_req, res) => res.json(await db.select().from(D).orderBy(asc(D.name))));

opsRouter.post('/riders', async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(60), phone, vehicle: z.string().trim().min(2).max(60), area }).parse(req.body);
  const { area: home, ...rider } = b;
  // The phone number is the key, so nobody is added twice
  const [row] = await db
    .insert(D)
    .values({ ...rider, external_id: `app-${b.phone}`, geo_lat: at(home).lat, geo_lng: at(home).lng, app_access: true })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new OrderError('A rider with this number exists already', 409);
  res.status(201).json(row);
});

opsRouter.patch('/riders/:id', async (req, res) => {
  const { app_access } = z.object({ app_access: z.boolean() }).parse(req.body);
  const [row] = isUuid(req.params.id)
    ? await db.update(D).set({ app_access, ...(app_access ? {} : { is_online: false }) }).where(eq(D.id, req.params.id)).returning()
    : [];
  if (!row) throw new OrderError('Rider not found', 404);
  res.json(row);
});
