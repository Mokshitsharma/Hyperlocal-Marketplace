import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema, type DB } from '../db/index.js';
import { getOrder, getStore } from '../db/queries.js';
import { assertTransition, IN_FLIGHT, STATUS_TIMESTAMP, TransitionError, type Actor } from '../domain/orderStateMachine.js';
import type { DeliveryAddress, Driver, Order, OrderItem, OrderStatus } from '../domain/types.js';
import { NoDriverAvailableError, type DispatchEvents, type DriverInfo } from './dispatch/types.js';
import { distanceKm, rideMinutes } from './geo.js';
import { notifyCustomer, notifyOps, notifyStore } from './notify.js';
import { publishDriverLocation, publishOrder } from './realtime.js';
import { services } from './registry.js';

export class OrderError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

type OrderPatch = Partial<typeof schema.orders.$inferInsert>;

export function quote(subtotal: number) {
  const delivery_fee = subtotal >= config.freeDeliveryAbove ? 0 : config.deliveryFee;
  const platform_fee = config.platformFee;
  return { subtotal, delivery_fee, platform_fee, total: subtotal + delivery_fee + platform_fee };
}

const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000);

// ---------------------------------------------------------------------------
// Core helpers
// ---------------------------------------------------------------------------

/**
 * Apply a state-machine transition. The UPDATE is conditional on the status we
 * validated against, so a concurrent change (webhook vs. store click) can't be
 * applied twice or out of order.
 */
async function transition(order: Order, to: OrderStatus, actor: Actor, extra: OrderPatch = {}, x: DB = db): Promise<Order> {
  assertTransition(order, to, actor);
  const now = new Date();
  const stamp = STATUS_TIMESTAMP[to as Exclude<OrderStatus, 'placed'>];
  const [updated] = await x
    .update(schema.orders)
    .set({ status: to, [stamp]: now, last_status_update_at: now, ...extra })
    .where(and(eq(schema.orders.id, order.id), eq(schema.orders.status, order.status)))
    .returning();
  if (!updated) throw new TransitionError(`Order ${order.code} changed while we were updating it. Refresh and try again.`);
  if (x === db) publishOrder(updated);
  return updated;
}

async function patchOrder(id: string, patch: OrderPatch, x: DB = db): Promise<Order> {
  const [o] = await x.update(schema.orders).set(patch).where(eq(schema.orders.id, id)).returning();
  if (x === db) publishOrder(o);
  return o;
}

export async function nextOrderCode(x: DB = db) {
  const r = (await x.execute(sql`select nextval('order_code_seq') as n`)) as unknown as { rows: { n: string | number }[] };
  return `ML${r.rows[0].n}`;
}

/** Creates an order in `placed`. Called by the checkout service once payment is settled (or for COD). */
export async function insertOrder(
  x: DB,
  input: {
    customer_id: string;
    store_id: string;
    items: OrderItem[];
    subtotal: number;
    delivery_fee: number;
    platform_fee: number;
    total: number;
    payment_method: 'upi' | 'card' | 'cod';
    delivery_address: DeliveryAddress;
    payment_status: 'pending' | 'paid';
    payment_ref: string | null;
    amount_captured: number;
  },
): Promise<Order> {
  const now = new Date();
  const [order] = await x
    .insert(schema.orders)
    .values({
      ...input,
      code: await nextOrderCode(x),
      status: 'placed',
      eta: minutesFromNow(config.deliverySlaMinutes),
      placed_at: now,
      store_respond_by: new Date(now.getTime() + config.storeResponseSeconds * 1000),
      last_status_update_at: now,
    })
    .returning();
  return order;
}

async function releaseStock(items: OrderItem[], x: DB = db) {
  for (const i of items) {
    await x.update(schema.products).set({ stock_qty: sql`${schema.products.stock_qty} + ${i.qty}` }).where(eq(schema.products.id, i.product_id));
  }
}

async function freeDriver(driverId: string | null) {
  if (driverId) await db.update(schema.drivers).set({ current_order_type: 'idle' }).where(eq(schema.drivers.id, driverId));
}

// ---------------------------------------------------------------------------
// Customer
// ---------------------------------------------------------------------------

export async function customerCancel(customerId: string, orderId: string) {
  const o = await getOrder(orderId);
  if (!o || o.customer_id !== customerId) throw new OrderError('Order not found', 404);
  const reason = o.dispatch_status === 'escalated' ? 'Cancelled by you: no rider was available' : 'Cancelled by you';
  return cancel(o, 'customer', reason);
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

async function storeOrder(storeId: string, orderId: string) {
  const o = await getOrder(orderId);
  if (!o || o.store_id !== storeId) throw new OrderError('Order not found', 404);
  return o;
}

export async function storeAccept(storeId: string, orderId: string) {
  const o = await storeOrder(storeId, orderId);
  if (o.status === 'placed' && o.store_respond_by < new Date()) {
    await cancel(o, 'system', 'Store did not respond in time');
    throw new OrderError('The response window has closed and the order was cancelled');
  }
  const confirmed = await transition(o, 'store_confirmed', 'store');
  return startDispatch(confirmed);
}

export async function storeReject(storeId: string, orderId: string, reason?: string) {
  return cancel(await storeOrder(storeId, orderId), 'store', reason || 'Store could not fulfil this order');
}

export async function storeMarkReady(storeId: string, orderId: string) {
  const o = await storeOrder(storeId, orderId);
  if (o.status !== 'store_confirmed') throw new OrderError('Only confirmed orders can be marked ready');
  if (o.ready_at) return o;
  const updated = await patchOrder(o.id, { ready_at: new Date() });
  if (updated.driver_id) await safely('orderReady', () => services().dispatch.orderReady(updated));
  return updated;
}

// ---------------------------------------------------------------------------
// Dispatch: request → retry → escalate
// ---------------------------------------------------------------------------

/** Ask the fleet for a rider. Never throws: failures are retried by sweepDispatch(). */
export async function startDispatch(order: Order): Promise<Order> {
  const attempts = order.dispatch_attempts + 1;
  const status = order.dispatch_status === 'escalated' ? 'escalated' : 'searching';
  try {
    const store = (await getStore(order.store_id))!;
    const result = await services().dispatch.assignDriver(order, store);
    const pending = await patchSearch(order.id, {
      dispatch_status: status,
      dispatch_attempts: attempts,
      dispatch_ref: result.dispatchRef,
      dispatch_deadline: new Date(Date.now() + config.dispatchWindowSeconds * 1000),
    });
    if (result.kind === 'assigned') {
      await dispatchEvents.driverAssigned(order.id, result.dispatchRef, result.driver, result.etaMinutes);
      return (await getOrder(order.id))!;
    }
    return pending;
  } catch (e) {
    const noDriver = e instanceof NoDriverAvailableError;
    if (!noDriver) console.error(`[dispatch] request for ${order.code} failed`, e);
    // Try again soon; the sweeper decides between retry and escalation.
    const retryIn = Math.min(60, config.dispatchWindowSeconds);
    const updated = await patchSearch(order.id, {
      dispatch_status: status,
      dispatch_attempts: attempts,
      dispatch_ref: null,
      dispatch_deadline: new Date(Date.now() + retryIn * 1000),
    });
    if (attempts >= config.dispatchMaxAttempts && updated.dispatch_status === 'searching') return escalate(updated);
    return updated;
  }
}

/** Updates the search for a rider, unless one accepted in the meantime. */
async function patchSearch(id: string, patch: OrderPatch): Promise<Order> {
  const [o] = await db.update(schema.orders).set(patch).where(and(eq(schema.orders.id, id), isNull(schema.orders.driver_id))).returning();
  if (!o) return (await getOrder(id))!;
  publishOrder(o);
  return o;
}

async function escalate(order: Order): Promise<Order> {
  const o = await patchOrder(order.id, { dispatch_status: 'escalated' });
  const msg = 'We haven’t found a rider yet. We’re still looking, and you can cancel for a full refund.';
  await notifyCustomer(o, 'dispatch_escalated', msg);
  await notifyStore(o, 'dispatch_escalated', `No rider found for ${o.code} after ${o.dispatch_attempts} tries. Our ops team is on it.`);
  await notifyOps(o, `no rider after ${o.dispatch_attempts} attempts; customer offered cancellation`);
  return o;
}

/** Retries rider requests whose window lapsed; escalates after DISPATCH_MAX_ATTEMPTS. */
export async function sweepDispatch() {
  const due = await db
    .select()
    .from(schema.orders)
    .where(
      and(
        eq(schema.orders.status, 'store_confirmed'),
        isNull(schema.orders.driver_id),
        inArray(schema.orders.dispatch_status, ['searching', 'escalated']),
        lt(schema.orders.dispatch_deadline, new Date()),
      ),
    );
  for (const o of due) {
    try {
      if (o.dispatch_ref) await safely('cancelAssignment', () => services().dispatch.cancelAssignment(o));
      if (o.dispatch_status === 'searching' && o.dispatch_attempts >= config.dispatchMaxAttempts) await escalate(o);
      await startDispatch((await getOrder(o.id))!);
    } catch (e) {
      console.error(`[dispatch] sweep failed for ${o.code}`, e);
    }
  }
}

async function upsertDriver(d: DriverInfo) {
  const [row] = await db
    .insert(schema.drivers)
    .values({
      external_id: d.external_id,
      name: d.name,
      phone: d.phone,
      vehicle: d.vehicle,
      geo_lat: d.lat ?? 0,
      geo_lng: d.lng ?? 0,
      location_updated_at: d.lat !== undefined ? new Date() : null,
      current_order_type: 'marketplace',
    })
    .onConflictDoUpdate({
      target: schema.drivers.external_id,
      set: {
        name: d.name,
        phone: d.phone,
        vehicle: d.vehicle,
        current_order_type: 'marketplace',
        ...(d.lat !== undefined && d.lng !== undefined ? { geo_lat: d.lat, geo_lng: d.lng, location_updated_at: new Date() } : {}),
      },
    })
    .returning();
  return row;
}

// ---- our own riders (rider app) ----

/** The delivery this rider is working on, if any. */
export async function riderOrder(driverId: string): Promise<Order | undefined> {
  const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.driver_id, driverId), inArray(schema.orders.status, IN_FLIGHT)));
  return o;
}

/** First rider wins. Both updates are conditional, so two riders cannot get one job and one rider cannot get two. */
export async function riderAccept(rider: Driver, orderId: string): Promise<Order> {
  if (!rider.is_online) throw new OrderError('Go online to accept jobs', 409);
  const accepted = await db.transaction(async (tx) => {
    const [free] = await tx
      .update(schema.drivers)
      .set({ current_order_type: 'marketplace' })
      .where(and(eq(schema.drivers.id, rider.id), eq(schema.drivers.current_order_type, 'idle')))
      .returning();
    if (!free) throw new OrderError('Finish your current delivery first', 409);
    const [o] = await tx
      .update(schema.orders)
      .set({ driver_id: rider.id, dispatch_status: 'assigned' })
      .where(
        and(
          eq(schema.orders.id, orderId),
          eq(schema.orders.status, 'store_confirmed'),
          isNull(schema.orders.driver_id),
          inArray(schema.orders.dispatch_status, ['searching', 'escalated']),
        ),
      )
      .returning();
    if (!o) throw new OrderError('Another rider was faster, or the order was cancelled', 409); // also frees this rider again
    return o;
  });
  const store = (await getStore(accepted.store_id))!;
  const a = accepted.delivery_address;
  const minutes =
    rideMinutes(distanceKm(rider.geo_lat, rider.geo_lng, store.geo_lat, store.geo_lng)) +
    3 +
    rideMinutes(distanceKm(store.geo_lat, store.geo_lng, a.geo_lat, a.geo_lng));
  return patchOrder(accepted.id, { eta: minutesFromNow(minutes) });
}

/** The rider gives a job back before pickup, and the search starts again. */
export async function riderRelease(order: Order): Promise<Order> {
  const [open] = await db
    .update(schema.orders)
    .set({ driver_id: null, dispatch_ref: null, dispatch_status: 'searching' })
    .where(and(eq(schema.orders.id, order.id), eq(schema.orders.status, 'store_confirmed'), eq(schema.orders.driver_id, order.driver_id!)))
    .returning();
  if (!open) throw new OrderError('You already have the goods. Use “Report a problem”.', 409);
  await freeDriver(order.driver_id);
  return startDispatch(open);
}

/** Everything the fleet tells us, from fleet webhooks or the simulator. */
export const dispatchEvents: DispatchEvents & { riderProblem(orderId: string, note: string): Promise<void> } = {
  /** The rider still has the goods and the order, but needs a human. */
  async riderProblem(orderId, note) {
    const flagged = await patchOrder(orderId, { needs_review: true, review_reason: `Rider: ${note}` });
    await notifyOps(flagged, `the rider reports a problem: ${note}`);
  },

  async driverAssigned(orderId, dispatchRef, info, etaMinutes) {
    const o = await getOrder(orderId);
    if (!o) return;
    if (o.status !== 'store_confirmed' || (o.driver_id && o.dispatch_ref !== dispatchRef)) {
      // Order moved on (cancelled, or another rider already has it): release this one.
      await safely('cancelAssignment', () => services().dispatch.cancelAssignment({ ...o, dispatch_ref: dispatchRef }));
      return;
    }
    const driver = await upsertDriver(info);
    const updated = await patchOrder(o.id, {
      driver_id: driver.id,
      dispatch_status: 'assigned',
      dispatch_ref: dispatchRef,
      eta: etaMinutes !== undefined ? minutesFromNow(etaMinutes) : o.eta,
    });
    if (updated.ready_at) await safely('orderReady', () => services().dispatch.orderReady(updated));
  },

  async driverRejected(orderId, dispatchRef, reason) {
    const o = await getOrder(orderId);
    if (!o || o.status !== 'store_confirmed' || o.dispatch_ref !== dispatchRef) return;
    console.warn(`[dispatch] ${o.code}: rider request declined (${reason})`);
    await freeDriver(o.driver_id);
    const cleared = await patchOrder(o.id, { driver_id: null, dispatch_ref: null, dispatch_status: o.dispatch_status === 'escalated' ? 'escalated' : 'searching' });
    if (cleared.dispatch_attempts >= config.dispatchMaxAttempts && cleared.dispatch_status !== 'escalated') {
      await startDispatch(await escalate(cleared));
    } else {
      await startDispatch(cleared);
    }
  },

  async driverOffline(orderId, reason) {
    const o = await getOrder(orderId);
    if (!o) return;
    await freeDriver(o.driver_id);
    if (o.status === 'store_confirmed') {
      // Rider hasn't collected the goods yet: just find another one.
      const cleared = await patchOrder(o.id, { driver_id: null, dispatch_ref: null, dispatch_status: 'searching' });
      await startDispatch(cleared);
    } else if (o.status === 'picked_up' || o.status === 'on_the_way') {
      // The goods are with the rider; a human has to sort this out.
      const flagged = await patchOrder(o.id, { needs_review: true, review_reason: `Rider went offline mid-delivery: ${reason}` });
      await notifyOps(flagged, `rider offline with the goods (${reason})`);
      await notifyCustomer(flagged, 'rider_offline', 'We’ve lost contact with your rider. Our team is on it and will call you.');
    }
  },

  async status(orderId, status) {
    const o = await getOrder(orderId);
    if (!o || o.status === status) return; // duplicate webhook
    const extra: OrderPatch = {};
    if (status === 'delivered') {
      extra.eta = new Date();
      if (o.payment_method === 'cod' && o.payment_status === 'pending') {
        extra.payment_status = 'paid';
        extra.amount_captured = o.total;
      }
    }
    const updated = await transition(o, status, 'driver', extra);
    if (status === 'delivered') {
      await freeDriver(updated.driver_id);
      if (extra.amount_captured) {
        await db.insert(schema.paymentEvents).values({ order_id: o.id, provider: 'cod', kind: 'captured', amount: o.total });
      }
    }
  },

  async location(orderId, lat, lng) {
    const o = await getOrder(orderId);
    if (!o) return;
    if (o.driver_id) {
      await db.update(schema.drivers).set({ geo_lat: lat, geo_lng: lng, location_updated_at: new Date() }).where(eq(schema.drivers.id, o.driver_id));
    }
    publishDriverLocation(o, lat, lng);
  },
};

/** FLEET_LOCATION_MODE=poll: fetch rider positions for in-flight orders. */
export async function pollDriverLocations() {
  const rows = await db
    .select({ order: schema.orders, driver: schema.drivers })
    .from(schema.orders)
    .innerJoin(schema.drivers, eq(schema.orders.driver_id, schema.drivers.id))
    .where(inArray(schema.orders.status, ['store_confirmed', 'picked_up', 'on_the_way']));
  for (const { order, driver } of rows) {
    const loc = await safely('getDriverLocation', () => services().dispatch.getDriverLocation(driver));
    if (loc) await dispatchEvents.location(order.id, loc.lat, loc.lng);
  }
}

// ---------------------------------------------------------------------------
// Cancellation and refunds
// ---------------------------------------------------------------------------

async function cancel(o: Order, actor: Actor, reason: string): Promise<Order> {
  const cancelled = await db.transaction(async (tx) => {
    const next = await transition(o, 'cancelled', actor, { cancel_reason: reason }, tx as unknown as DB);
    await releaseStock(o.items, tx as unknown as DB);
    return next;
  });
  publishOrder(cancelled);

  if (o.dispatch_ref || o.driver_id) await safely('cancelAssignment', () => services().dispatch.cancelAssignment(o));
  await freeDriver(o.driver_id);
  if (o.payment_status === 'paid' && o.payment_ref) return refundOrder(cancelled);
  return cancelled;
}

/**
 * Full refund of what was captured. The same path serves the demo and Razorpay
 * gateways. A failed refund never blocks the cancellation; it flags the order
 * for ops instead.
 */
export async function refundOrder(o: Order): Promise<Order> {
  const amount = o.amount_captured || o.total;
  try {
    const r = await services().payments.refund({ paymentId: o.payment_ref!, amount, reason: o.cancel_reason ?? 'Order cancelled' });
    await db.insert(schema.paymentEvents).values({
      order_id: o.id,
      provider: services().payments.provider,
      kind: r.status === 'processed' ? 'refunded' : 'refund_requested',
      provider_ref: r.refundId,
      amount,
    });
    return patchOrder(o.id, { payment_status: r.status === 'processed' ? 'refunded' : 'refund_pending', refund_ref: r.refundId });
  } catch (e) {
    console.error(`[payments] refund for ${o.code} failed`, e);
    const flagged = await patchOrder(o.id, { needs_review: true, review_reason: `Refund of ₹${amount} failed: ${(e as Error).message}` });
    await notifyOps(flagged, `refund of ₹${amount} failed — refund manually`);
    return flagged;
  }
}

/** Auto-cancel orders whose store response window has passed. */
export async function sweepExpiredOrders() {
  const rows = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.status, 'placed'), lt(schema.orders.store_respond_by, new Date())));
  for (const o of rows) {
    try {
      await cancel(o, 'system', 'Store did not respond in time');
    } catch (e) {
      if (!(e instanceof TransitionError)) console.error('[sweep] failed to cancel', o.code, e);
    }
  }
}

// ---------------------------------------------------------------------------
// Ops (manual resolution of flagged orders)
// ---------------------------------------------------------------------------

export async function listOrdersNeedingReview() {
  return db
    .select()
    .from(schema.orders)
    .where(or(eq(schema.orders.needs_review, true), and(eq(schema.orders.dispatch_status, 'escalated'), eq(schema.orders.status, 'store_confirmed'))));
}

export async function opsResolve(orderId: string, action: 'cancel' | 'mark_delivered' | 'redispatch' | 'clear_flag', note = '') {
  const o = await getOrder(orderId);
  if (!o) throw new OrderError('Order not found', 404);
  switch (action) {
    case 'cancel':
      return patchOrder((await cancel(o, 'ops', note || 'Cancelled by support')).id, { needs_review: false });
    case 'mark_delivered': {
      const extra: OrderPatch = { needs_review: false };
      if (o.payment_method === 'cod' && o.payment_status === 'pending') Object.assign(extra, { payment_status: 'paid', amount_captured: o.total });
      const d = await transition(o, 'delivered', 'ops', extra);
      await freeDriver(o.driver_id);
      return d;
    }
    case 'redispatch':
      if (o.status !== 'store_confirmed') throw new OrderError('Only orders waiting for pickup can be re-dispatched');
      await freeDriver(o.driver_id);
      return startDispatch(await patchOrder(o.id, { driver_id: null, dispatch_ref: null, needs_review: false }));
    case 'clear_flag':
      return patchOrder(o.id, { needs_review: false, review_reason: null, last_status_update_at: new Date() });
  }
}

export async function countNeedingReview() {
  const r = await db.select({ n: sql<number>`count(*)::int` }).from(schema.orders).where(eq(schema.orders.needs_review, true));
  return r[0].n;
}

/** Run an integration call; log and swallow failures so they never break order flow. */
async function safely<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    console.error(`[dispatch] ${what} failed`, e);
    return null;
  }
}
