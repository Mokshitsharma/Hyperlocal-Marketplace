import { Router } from 'express';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth.js';
import { db, schema } from '../db/index.js';
import { getDriver, getOrder, getStore, isUuid } from '../db/queries.js';
import { AREAS } from '../domain/catalog.js';
import { abandonCheckout, confirmCheckout, createCheckout } from '../services/checkout.js';
import { customerCancel, OrderError, quote } from '../services/orders.js';

export const customerRouter = Router();
customerRouter.use(requireRole('customer'));

const id = (s: string) => {
  if (!isUuid(s)) throw new OrderError('Not found', 404);
  return s;
};

async function profile(customerId: string) {
  const [c] = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
  if (!c) throw new OrderError('Log in to continue', 401);
  const saved_addresses = await db.select().from(schema.addresses).where(eq(schema.addresses.customer_id, customerId));
  return { ...c, saved_addresses };
}

customerRouter.get('/me', async (req, res) => res.json(await profile(req.auth!.sub)));

customerRouter.patch('/me', async (req, res) => {
  const { name } = z.object({ name: z.string().trim().min(1).max(60) }).parse(req.body);
  await db.update(schema.customers).set({ name }).where(eq(schema.customers.id, req.auth!.sub));
  res.json(await profile(req.auth!.sub));
});

customerRouter.post('/me/addresses', async (req, res) => {
  const body = z
    .object({ label: z.string().trim().min(1).max(20), line1: z.string().trim().min(3).max(120), area: z.string() })
    .parse(req.body);
  const area = AREAS.find((a) => a.name === body.area);
  if (!area) throw new OrderError('Pick an area from the list');
  // Small jitter so addresses in the same area don't sit on one map point.
  const jitter = () => (Math.random() - 0.5) * 0.006;
  await db.insert(schema.addresses).values({
    customer_id: req.auth!.sub,
    label: body.label,
    line1: body.line1,
    area: area.name,
    geo_lat: area.lat + jitter(),
    geo_lng: area.lng + jitter(),
  });
  res.json(await profile(req.auth!.sub));
});

customerRouter.delete('/me/addresses/:id', async (req, res) => {
  await db
    .delete(schema.addresses)
    .where(and(eq(schema.addresses.id, id(req.params.id)), eq(schema.addresses.customer_id, req.auth!.sub)));
  res.json(await profile(req.auth!.sub));
});

customerRouter.post('/orders/quote', (req, res) => {
  const { subtotal } = z.object({ subtotal: z.number().int().nonnegative() }).parse(req.body);
  res.json(quote(subtotal));
});

// ---- checkout: COD returns { kind: 'order' }; UPI/card return { kind: 'payment' } to pay first ----

const checkoutBody = z.object({
  store_id: z.string().uuid(),
  items: z.array(z.object({ product_id: z.string().uuid(), qty: z.number().int().min(1).max(20) })).min(1).max(30),
  address_id: z.string().uuid(),
  payment_method: z.enum(['upi', 'card', 'cod']),
});

customerRouter.post('/checkout', async (req, res) => {
  res.status(201).json(await createCheckout(req.auth!.sub, checkoutBody.parse(req.body)));
});

customerRouter.post('/checkout/:id/confirm', async (req, res) => {
  const body = z
    .object({
      razorpay_payment_id: z.string().optional(),
      razorpay_order_id: z.string().optional(),
      razorpay_signature: z.string().optional(),
    })
    .parse(req.body ?? {});
  const order = await confirmCheckout(req.auth!.sub, id(req.params.id), {
    payment_id: body.razorpay_payment_id,
    gateway_order_id: body.razorpay_order_id,
    signature: body.razorpay_signature,
  });
  res.json({ order });
});

customerRouter.post('/checkout/:id/abandon', async (req, res) => {
  res.json(await abandonCheckout(req.auth!.sub, id(req.params.id)));
});

// ---- orders ----

customerRouter.get('/orders', async (req, res) => {
  const rows = await db
    .select({ order: schema.orders, store_name: schema.stores.name })
    .from(schema.orders)
    .innerJoin(schema.stores, eq(schema.stores.id, schema.orders.store_id))
    .where(eq(schema.orders.customer_id, req.auth!.sub))
    .orderBy(desc(schema.orders.placed_at));
  res.json(rows.map((r) => ({ ...r.order, store_name: r.store_name })));
});

customerRouter.get('/orders/:id', async (req, res) => {
  const order = await getOrder(id(req.params.id));
  if (!order || order.customer_id !== req.auth!.sub) throw new OrderError('Order not found', 404);
  res.json({
    order,
    store: await getStore(order.store_id),
    driver: order.driver_id ? await getDriver(order.driver_id) : null,
  });
});

customerRouter.post('/orders/:id/cancel', async (req, res) => {
  res.json(await customerCancel(req.auth!.sub, id(req.params.id)));
});
