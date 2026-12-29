import { Router } from 'express';
import { and, asc, desc, eq, ilike, ne, or, sql, type SQL } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { getProduct, getStore, isUuid } from '../db/queries.js';
import { AREAS, CATEGORIES } from '../domain/catalog.js';
import { OrderError } from '../services/orders.js';
import { paymentMethods } from '../services/payments.js';
import { services } from '../services/registry.js';

export const catalogRouter = Router();

const { products: P, stores: S } = schema;

catalogRouter.get('/config', (_req, res) => {
  const { otp, payments } = services();
  res.json({
    categories: CATEGORIES,
    areas: AREAS,
    payment_methods: paymentMethods(),
    payment_provider: payments.provider,
    delivery_fee: config.deliveryFee,
    free_delivery_above: config.freeDeliveryAbove,
    platform_fee: config.platformFee,
    sla_minutes: config.deliverySlaMinutes,
    otp_length: otp.length,
    // Login screens show "the OTP is 1234" only while this is true.
    auth_demo_mode: otp.demo,
  });
});

catalogRouter.get('/stores', async (_req, res) => {
  res.json(await db.select().from(S).where(eq(S.verified_status, 'verified')).orderBy(asc(S.name)));
});

catalogRouter.get('/stores/:id', async (req, res) => {
  const store = isUuid(req.params.id) ? await getStore(req.params.id) : undefined;
  if (!store || store.verified_status !== 'verified') throw new OrderError('Store not found', 404);
  const products = await db.select().from(P).where(and(eq(P.store_id, store.id), eq(P.is_active, true))).orderBy(asc(P.name));
  res.json({ store, products });
});

/** GET /products?q=&category= — search-as-you-type friendly. */
catalogRouter.get('/products', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const category = String(req.query.category ?? '');
  const where: SQL[] = [eq(P.is_active, true), eq(S.verified_status, 'verified')];
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(or(ilike(P.name, like), ilike(P.description, like), ilike(S.name, like))!);
  }
  if (category) where.push(eq(P.category, category));
  const rows = await db
    .select({ product: P, store_name: S.name, store_area: S.area, store_open: S.is_open })
    .from(P)
    .innerJoin(S, eq(S.id, P.store_id))
    .where(and(...where))
    .orderBy(sql`(${P.stock_qty} = 0)`, desc(P.created_at))
    .limit(100);
  res.json(rows.map((r) => ({ ...r.product, store_name: r.store_name, store_area: r.store_area, store_open: r.store_open })));
});

catalogRouter.get('/products/:id', async (req, res) => {
  const product = isUuid(req.params.id) ? await getProduct(req.params.id) : undefined;
  if (!product || !product.is_active) throw new OrderError('This item is no longer listed', 404);
  const store = (await getStore(product.store_id))!;
  const more = await db
    .select()
    .from(P)
    .where(and(eq(P.store_id, store.id), ne(P.id, product.id), eq(P.is_active, true)))
    .limit(6);
  res.json({ product, store, more_from_store: more });
});
