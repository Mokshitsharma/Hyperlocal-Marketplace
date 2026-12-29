import { Router } from 'express';
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth.js';
import { db, schema } from '../db/index.js';
import { getDriver, getProduct, getStore, isUuid } from '../db/queries.js';
import { CATEGORIES } from '../domain/catalog.js';
import { OrderError, storeAccept, storeMarkReady, storeReject } from '../services/orders.js';

export const storeRouter = Router();
storeRouter.use(requireRole('store'));

const { products: P, orders: O } = schema;

storeRouter.get('/me', async (req, res) => res.json(await getStore(req.auth!.sub)));

storeRouter.patch('/me', async (req, res) => {
  const { is_open } = z.object({ is_open: z.boolean() }).parse(req.body);
  await db.update(schema.stores).set({ is_open }).where(eq(schema.stores.id, req.auth!.sub));
  res.json(await getStore(req.auth!.sub));
});

// ---- products ----

const productBody = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).default(''),
  image_urls: z.array(z.string().url()).max(5).default([]),
  price: z.number().int().positive(),
  mrp: z.number().int().positive().nullable().default(null),
  unit: z.string().trim().min(1).max(20).default('1 pc'),
  stock_qty: z.number().int().min(0),
  category: z.enum(CATEGORIES.map((c) => c.id) as [string, ...string[]]),
  is_active: z.boolean().default(true),
});

async function ownProduct(storeId: string, id: string) {
  const p = isUuid(id) ? await getProduct(id) : undefined;
  if (!p || p.store_id !== storeId) throw new OrderError('Product not found', 404);
  return p;
}

storeRouter.get('/products', async (req, res) => {
  res.json(await db.select().from(P).where(eq(P.store_id, req.auth!.sub)).orderBy(desc(P.created_at)));
});

storeRouter.post('/products', async (req, res) => {
  const [p] = await db.insert(P).values({ ...productBody.parse(req.body), store_id: req.auth!.sub }).returning();
  res.status(201).json(p);
});

storeRouter.patch('/products/:id', async (req, res) => {
  await ownProduct(req.auth!.sub, req.params.id);
  const patch = Object.fromEntries(Object.entries(productBody.partial().parse(req.body)).filter(([, v]) => v !== undefined));
  if (!Object.keys(patch).length) return res.json(await getProduct(req.params.id));
  const [p] = await db.update(P).set(patch).where(eq(P.id, req.params.id)).returning();
  res.json(p);
});

storeRouter.delete('/products/:id', async (req, res) => {
  await ownProduct(req.auth!.sub, req.params.id);
  // Soft delete: past orders still reference the product.
  await db.update(P).set({ is_active: false }).where(eq(P.id, req.params.id));
  res.json({ ok: true });
});

// ---- orders ----

storeRouter.get('/orders', async (req, res) => {
  const active = req.query.scope !== 'past';
  const statuses = active ? (['placed', 'store_confirmed'] as const) : (['picked_up', 'on_the_way', 'delivered', 'cancelled'] as const);
  const rows = await db
    .select()
    .from(O)
    .where(and(eq(O.store_id, req.auth!.sub), inArray(O.status, [...statuses])))
    .orderBy(desc(O.placed_at))
    .limit(100);
  res.json(await Promise.all(rows.map(async (o) => ({ ...o, driver: o.driver_id ? await getDriver(o.driver_id) : null }))));
});

const orderId = (s: string) => {
  if (!isUuid(s)) throw new OrderError('Order not found', 404);
  return s;
};

storeRouter.post('/orders/:id/accept', async (req, res) => res.json(await storeAccept(req.auth!.sub, orderId(req.params.id))));

storeRouter.post('/orders/:id/reject', async (req, res) => {
  const { reason } = z.object({ reason: z.string().max(120).optional() }).parse(req.body ?? {});
  res.json(await storeReject(req.auth!.sub, orderId(req.params.id), reason));
});

storeRouter.post('/orders/:id/ready', async (req, res) => res.json(await storeMarkReady(req.auth!.sub, orderId(req.params.id))));

// ---- earnings ----

/**
 * Payouts count only delivered orders whose money was actually captured
 * (UPI/card captured at checkout, COD collected by the rider on delivery).
 * Refunded or uncaptured orders never reach a payout.
 */
storeRouter.get('/earnings', async (req, res) => {
  const store = (await getStore(req.auth!.sub))!;
  const day = sql<string>`to_char(${O.delivered_at} at time zone 'Asia/Kolkata', 'YYYY-MM-DD')`;
  const rows = await db
    .select({ day, orders: sql<number>`count(*)::int`, gross: sql<number>`sum(${O.subtotal})::int` })
    .from(O)
    .where(and(eq(O.store_id, store.id), eq(O.status, 'delivered'), eq(O.payment_status, 'paid'), gt(O.amount_captured, 0)))
    .groupBy(day)
    .orderBy(desc(day))
    .limit(30);
  const days = rows.map((r) => {
    const commission = Math.round(r.gross * store.commission_rate);
    return { ...r, commission, net: r.gross - commission };
  });
  const sum = (k: 'orders' | 'gross' | 'commission' | 'net') => days.reduce((s, d) => s + d[k], 0);
  res.json({
    commission_rate: store.commission_rate,
    totals: { orders: sum('orders'), gross: sum('gross'), commission: sum('commission'), net: sum('net') },
    days,
    payout_note: 'Payouts settle every Monday to the bank account on file.',
  });
});
