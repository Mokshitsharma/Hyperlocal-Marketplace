import { Router } from 'express';
import { and, asc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth.js';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { getDriver, isUuid } from '../db/queries.js';
import { IN_FLIGHT } from '../domain/orderStateMachine.js';
import type { Driver, Order, Store } from '../domain/types.js';
import { isNear } from '../services/dispatch/riders.js';
import { distanceKm } from '../services/geo.js';
import { dispatchEvents, OrderError, riderAccept, riderOrder, riderRelease } from '../services/orders.js';

/** The rider app. Only used with DISPATCH_MODE=riders. */
export const riderRouter = Router();
riderRouter.use(requireRole('rider'));
riderRouter.use(async (req, res, next) => {
  if (!config.riderApp) throw new OrderError('The rider app is off. Set DISPATCH_MODE=riders.', 409);
  const rider = await getDriver(req.auth!.sub);
  if (!rider?.app_access) throw new OrderError('Your rider account is not active. Contact our team.', 401);
  res.locals.rider = rider;
  next();
});

const { orders: O, stores: S, customers: C } = schema;
const km = (n: number) => Math.round(n * 10) / 10;

/** What a rider needs to judge a job. The customer's exact address and phone come only after accepting. */
const offer = (o: Order, s: Store, r: Driver) => ({
  id: o.id,
  code: o.code,
  store: { name: s.name, area: s.area },
  drop_area: o.delivery_address.area,
  items: o.items.reduce((n, i) => n + i.qty, 0),
  ready: !!o.ready_at,
  to_store_km: km(distanceKm(r.geo_lat, r.geo_lng, s.geo_lat, s.geo_lng)),
  trip_km: km(distanceKm(s.geo_lat, s.geo_lng, o.delivery_address.geo_lat, o.delivery_address.geo_lng)),
  collect_cash: o.payment_method === 'cod' ? o.total : 0,
});

/** Everything the app shows, in one call: it is polled every few seconds. */
riderRouter.get('/state', async (_req, res) => {
  const rider = res.locals.rider as Driver;
  const today = sql`date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'`;
  const [[mine], [done]] = await Promise.all([
    db
      .select({ o: O, s: S, phone: C.phone, name: C.name })
      .from(O)
      .innerJoin(S, eq(O.store_id, S.id))
      .innerJoin(C, eq(O.customer_id, C.id))
      .where(and(eq(O.driver_id, rider.id), inArray(O.status, IN_FLIGHT))),
    db
      .select({
        deliveries: sql<number>`count(*)::int`,
        cash: sql<number>`coalesce(sum(${O.total}) filter (where ${O.payment_method} = 'cod'), 0)::int`,
      })
      .from(O)
      .where(and(eq(O.driver_id, rider.id), eq(O.status, 'delivered'), gte(O.delivered_at, today))),
  ]);
  const job = mine && {
    ...offer(mine.o, mine.s, rider),
    status: mine.o.status,
    needs_review: mine.o.needs_review,
    item_list: mine.o.items.map((i) => `${i.qty} × ${i.name}`),
    pickup: { address: mine.s.address, phone: mine.s.owner_contact, lat: mine.s.geo_lat, lng: mine.s.geo_lng },
    drop: {
      name: mine.name,
      phone: mine.phone,
      address: `${mine.o.delivery_address.line1}, ${mine.o.delivery_address.area}`,
      lat: mine.o.delivery_address.geo_lat,
      lng: mine.o.delivery_address.geo_lng,
    },
  };

  let offers: ReturnType<typeof offer>[] = [];
  if (rider.is_online && !job) {
    const open = await db
      .select({ o: O, s: S })
      .from(O)
      .innerJoin(S, eq(O.store_id, S.id))
      .where(and(eq(O.status, 'store_confirmed'), isNull(O.driver_id), inArray(O.dispatch_status, ['searching', 'escalated'])))
      .orderBy(asc(O.store_confirmed_at));
    offers = open.filter((x) => isNear(rider, x.s)).map((x) => offer(x.o, x.s, rider));
  }
  res.json({ rider: { name: rider.name, vehicle: rider.vehicle, is_online: rider.is_online }, job: job ?? null, offers, today: done });
});

const place = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

riderRouter.post('/online', async (req, res) => {
  const body = z.object({ online: z.boolean(), place: place.optional() }).parse(req.body);
  const rider = res.locals.rider as Driver;
  if (!body.online && (await riderOrder(rider.id))) throw new OrderError('Finish or give back your delivery first', 409);
  await db
    .update(schema.drivers)
    .set({ is_online: body.online, ...(body.place ? { geo_lat: body.place.lat, geo_lng: body.place.lng, location_updated_at: new Date() } : {}) })
    .where(eq(schema.drivers.id, rider.id));
  res.json({ ok: true });
});

riderRouter.post('/location', async (req, res) => {
  const { lat, lng } = place.parse(req.body);
  const rider = res.locals.rider as Driver;
  const order = await riderOrder(rider.id);
  if (order) await dispatchEvents.location(order.id, lat, lng);
  else await db.update(schema.drivers).set({ geo_lat: lat, geo_lng: lng, location_updated_at: new Date() }).where(eq(schema.drivers.id, rider.id));
  res.json({ ok: true });
});

riderRouter.post('/jobs/:id/accept', async (req, res) => {
  if (!isUuid(req.params.id)) throw new OrderError('Order not found', 404);
  await riderAccept(res.locals.rider as Driver, req.params.id);
  res.json({ ok: true });
});

/** The rider's own delivery moves on. The state machine checks each step (no pickup before the shop is ready). */
riderRouter.post('/job/:step', async (req, res) => {
  const rider = res.locals.rider as Driver;
  const step = z.enum(['picked_up', 'delivered', 'give_back', 'problem']).parse(req.params.step);
  const order = await riderOrder(rider.id);
  if (!order) throw new OrderError('You have no delivery right now', 409);
  if (step === 'picked_up') {
    await dispatchEvents.status(order.id, 'picked_up');
    await dispatchEvents.status(order.id, 'on_the_way');
  } else if (step === 'delivered') {
    await dispatchEvents.status(order.id, 'delivered');
  } else if (step === 'give_back') {
    await riderRelease(order);
  } else {
    const { note } = z.object({ note: z.string().trim().min(3, 'Say what happened').max(200) }).parse(req.body);
    await dispatchEvents.riderProblem(order.id, note);
  }
  res.json({ ok: true });
});
