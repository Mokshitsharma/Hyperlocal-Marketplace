import { and, eq, lt, sql } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema, type DB } from '../db/index.js';
import { getOrder, getStore } from '../db/queries.js';
import type { Order, OrderItem } from '../domain/types.js';
import { insertOrder, OrderError, quote } from './orders.js';
import { PaymentError, type ClientPayment } from './payments.js';
import { publishOrder } from './realtime.js';
import { services } from './registry.js';

/**
 * Checkout → payment → order.
 *
 *   createCheckout   reserves stock and opens a gateway order (UPI/card), or
 *                    creates the order straight away (COD)
 *   confirmCheckout  the app reports a successful payment; we verify + capture
 *                    it server-side and only then create the order in `placed`
 *   webhook          payment.captured does the same if the app never came back
 *   abandon/expire   release the reserved stock
 *
 * Stores never see unpaid orders, and the order state machine is untouched.
 */

type Checkout = typeof schema.checkouts.$inferSelect;

export interface CheckoutInput {
  store_id: string;
  items: { product_id: string; qty: number }[];
  address_id: string;
  payment_method: 'upi' | 'card' | 'cod';
}

export type CheckoutResult =
  | { kind: 'order'; order: Order }
  | { kind: 'payment'; checkout_id: string; amount: number; payment: ClientPayment };

async function reserve(x: DB, storeId: string, lines: CheckoutInput['items']): Promise<OrderItem[]> {
  const items: OrderItem[] = [];
  for (const { product_id, qty } of lines) {
    // Atomic check-and-decrement: no oversell even with concurrent checkouts.
    const [p] = await x
      .update(schema.products)
      .set({ stock_qty: sql`${schema.products.stock_qty} - ${qty}` })
      .where(
        and(
          eq(schema.products.id, product_id),
          eq(schema.products.store_id, storeId),
          eq(schema.products.is_active, true),
          sql`${schema.products.stock_qty} >= ${qty}`,
        ),
      )
      .returning();
    if (!p) {
      const [current] = await x.select().from(schema.products).where(eq(schema.products.id, product_id));
      if (!current || current.store_id !== storeId || !current.is_active) throw new OrderError('An item in your cart is no longer available');
      throw new OrderError(`Only ${current.stock_qty} left of ${current.name}`);
    }
    items.push({ product_id: p.id, name: p.name, qty, price: p.price });
  }
  return items;
}

async function release(items: OrderItem[], x: DB = db) {
  for (const i of items) {
    await x.update(schema.products).set({ stock_qty: sql`${schema.products.stock_qty} + ${i.qty}` }).where(eq(schema.products.id, i.product_id));
  }
}

export async function createCheckout(customerId: string, input: CheckoutInput): Promise<CheckoutResult> {
  const store = await getStore(input.store_id);
  if (!store || store.verified_status !== 'verified') throw new OrderError('This store is not available');
  if (!store.is_open) throw new OrderError(`${store.name} is closed right now`);

  const [addr] = await db
    .select()
    .from(schema.addresses)
    .where(and(eq(schema.addresses.id, input.address_id), eq(schema.addresses.customer_id, customerId)));
  if (!addr) throw new OrderError('Choose a delivery address');
  const { customer_id: _c, ...delivery_address } = addr;

  const { checkout, order } = await db.transaction(async (t) => {
    const tx = t as unknown as DB;
    const items = await reserve(tx, store.id, input.items);
    const totals = quote(items.reduce((s, i) => s + i.price * i.qty, 0));
    const base = { customer_id: customerId, store_id: store.id, items, ...totals, payment_method: input.payment_method, delivery_address };

    if (input.payment_method === 'cod') {
      const order = await insertOrder(tx, { ...base, payment_status: 'pending', payment_ref: null, amount_captured: 0 });
      const [checkout] = await tx
        .insert(schema.checkouts)
        .values({ ...base, status: 'completed', order_id: order.id, expires_at: new Date() })
        .returning();
      return { checkout, order };
    }
    const [checkout] = await tx
      .insert(schema.checkouts)
      .values({ ...base, status: 'awaiting_payment', expires_at: new Date(Date.now() + config.checkoutTtlMinutes * 60_000) })
      .returning();
    return { checkout, order: null };
  });

  if (order) {
    publishOrder(order);
    return { kind: 'order', order };
  }

  try {
    const payment = await services().payments.createPaymentOrder({
      checkoutId: checkout.id,
      amount: checkout.total,
      receipt: `chk_${checkout.id.slice(0, 30)}`,
    });
    await db.update(schema.checkouts).set({ gateway_order_id: payment.gateway_order_id }).where(eq(schema.checkouts.id, checkout.id));
    return { kind: 'payment', checkout_id: checkout.id, amount: checkout.total, payment };
  } catch (e) {
    await closeCheckout(checkout, 'failed', `Could not start payment: ${(e as Error).message}`);
    throw new OrderError('We couldn’t start the payment. Nothing was charged. Try again.', 502);
  }
}

/** Mark a still-open checkout closed and give its stock back. Idempotent. */
async function closeCheckout(c: Checkout, status: 'failed' | 'expired' | 'abandoned', reason: string) {
  await db.transaction(async (t) => {
    const tx = t as unknown as DB;
    const [closed] = await tx
      .update(schema.checkouts)
      .set({ status, failure_reason: reason })
      .where(and(eq(schema.checkouts.id, c.id), eq(schema.checkouts.status, 'awaiting_payment')))
      .returning();
    if (closed) await release(closed.items, tx);
  });
}

/**
 * Turn a paid checkout into an order. Shared by the app's confirm call and the
 * payment.captured webhook; whichever arrives second gets the same order back.
 */
async function completePaid(c: Checkout, paymentId: string, amountCaptured: number): Promise<Order> {
  const result = await db.transaction(async (t) => {
    const tx = t as unknown as DB;
    const [claimed] = await tx
      .update(schema.checkouts)
      .set({ status: 'completed' })
      .where(and(eq(schema.checkouts.id, c.id), eq(schema.checkouts.status, 'awaiting_payment')))
      .returning();
    if (!claimed) return null;
    const order = await insertOrder(tx, {
      customer_id: c.customer_id,
      store_id: c.store_id,
      items: c.items,
      subtotal: c.subtotal,
      delivery_fee: c.delivery_fee,
      platform_fee: c.platform_fee,
      total: c.total,
      payment_method: c.payment_method,
      delivery_address: c.delivery_address,
      payment_status: 'paid',
      payment_ref: paymentId,
      amount_captured: amountCaptured,
    });
    await tx.update(schema.checkouts).set({ order_id: order.id }).where(eq(schema.checkouts.id, c.id));
    await tx.insert(schema.paymentEvents).values({
      order_id: order.id,
      checkout_id: c.id,
      provider: services().payments.provider,
      kind: 'captured',
      provider_ref: paymentId,
      amount: amountCaptured,
    });
    return order;
  });
  if (result) {
    publishOrder(result);
    return result;
  }

  // Someone else settled or closed this checkout first.
  const [now] = await db.select().from(schema.checkouts).where(eq(schema.checkouts.id, c.id));
  if (now.status === 'completed' && now.order_id) return (await getOrder(now.order_id))!;

  // The checkout expired or was abandoned before the money arrived: the stock
  // is gone, so give the money back rather than creating an order.
  await refundOrphan(c, paymentId, amountCaptured);
  throw new OrderError('Your payment arrived after the checkout expired, so we’ve refunded it. Please place the order again.', 409);
}

async function refundOrphan(c: Checkout, paymentId: string, amount: number) {
  try {
    const r = await services().payments.refund({ paymentId, amount, reason: 'Checkout expired before payment completed' });
    await db.insert(schema.paymentEvents).values({ checkout_id: c.id, provider: services().payments.provider, kind: 'refund_requested', provider_ref: r.refundId, amount });
  } catch (e) {
    console.error(`[payments] ORPHAN PAYMENT ${paymentId} for checkout ${c.id} could not be refunded`, e);
  }
}

async function ownCheckout(customerId: string, checkoutId: string) {
  const [c] = await db.select().from(schema.checkouts).where(eq(schema.checkouts.id, checkoutId));
  if (!c || c.customer_id !== customerId) throw new OrderError('Checkout not found', 404);
  return c;
}

export async function confirmCheckout(
  customerId: string,
  checkoutId: string,
  input: { payment_id?: string; gateway_order_id?: string; signature?: string },
): Promise<Order> {
  const c = await ownCheckout(customerId, checkoutId);
  if (c.status === 'completed' && c.order_id) return (await getOrder(c.order_id))!;
  if (!c.gateway_order_id) throw new OrderError('This checkout has no payment to confirm');
  if (input.gateway_order_id && input.gateway_order_id !== c.gateway_order_id) throw new OrderError('Payment is for a different checkout');

  try {
    const { paymentId, amountCaptured } = await services().payments.verifyAndCapture({
      gatewayOrderId: c.gateway_order_id,
      paymentId: input.payment_id ?? '',
      signature: input.signature ?? '',
      amount: c.total,
    });
    return completePaid(c, paymentId, amountCaptured);
  } catch (e) {
    if (e instanceof PaymentError) {
      // Don't release stock yet: Razorpay lets the customer retry inside the
      // same sheet, and a late webhook may still capture. Expiry cleans up.
      await db.insert(schema.paymentEvents).values({ checkout_id: c.id, provider: services().payments.provider, kind: 'failed', provider_ref: input.payment_id ?? null, amount: c.total });
      throw new OrderError(`Payment didn’t go through: ${e.message}. You haven’t been charged for an order.`, 402);
    }
    throw e;
  }
}

/** The customer closed the payment sheet. */
export async function abandonCheckout(customerId: string, checkoutId: string) {
  const c = await ownCheckout(customerId, checkoutId);
  await closeCheckout(c, 'abandoned', 'Customer closed the payment sheet');
  return { ok: true };
}

export async function sweepExpiredCheckouts() {
  const rows = await db
    .select()
    .from(schema.checkouts)
    .where(and(eq(schema.checkouts.status, 'awaiting_payment'), lt(schema.checkouts.expires_at, new Date())));
  for (const c of rows) await closeCheckout(c, 'expired', 'Payment not completed in time');
}

// ---- gateway webhooks (Razorpay) ----

interface RazorpayWebhook {
  event: string;
  payload: {
    payment?: { entity: { id: string; order_id: string; amount: number; status: string; error_description?: string } };
    refund?: { entity: { id: string; payment_id: string; amount: number; status: string } };
  };
}

export async function handlePaymentWebhook(body: RazorpayWebhook) {
  const pay = body.payload.payment?.entity;
  const refund = body.payload.refund?.entity;

  switch (body.event) {
    case 'payment.captured': {
      if (!pay) return;
      const [c] = await db.select().from(schema.checkouts).where(eq(schema.checkouts.gateway_order_id, pay.order_id));
      if (!c) return;
      if (pay.amount !== Math.round(c.total * 100)) {
        console.error(`[payments] captured amount ${pay.amount} ≠ checkout total for ${c.id}`);
        return;
      }
      try {
        await completePaid(c, pay.id, pay.amount / 100);
      } catch (e) {
        if (!(e instanceof OrderError)) throw e; // orphan already refunded
      }
      return;
    }
    case 'payment.failed': {
      if (!pay) return;
      const [c] = await db.select().from(schema.checkouts).where(eq(schema.checkouts.gateway_order_id, pay.order_id));
      if (c) await db.insert(schema.paymentEvents).values({ checkout_id: c.id, provider: 'razorpay', kind: 'failed', provider_ref: pay.id, amount: pay.amount / 100 });
      return;
    }
    case 'refund.processed': {
      if (!refund) return;
      const [o] = await db
        .update(schema.orders)
        .set({ payment_status: 'refunded' })
        .where(and(eq(schema.orders.refund_ref, refund.id), eq(schema.orders.payment_status, 'refund_pending')))
        .returning();
      if (o) {
        await db.insert(schema.paymentEvents).values({ order_id: o.id, provider: 'razorpay', kind: 'refunded', provider_ref: refund.id, amount: refund.amount / 100 });
        publishOrder(o);
      }
      return;
    }
    case 'refund.failed': {
      if (!refund) return;
      const [o] = await db
        .update(schema.orders)
        .set({ needs_review: true, review_reason: `Razorpay refund ${refund.id} failed` })
        .where(eq(schema.orders.refund_ref, refund.id))
        .returning();
      if (o) console.warn(`[ops] ${o.code}: refund ${refund.id} failed — refund manually`);
      return;
    }
  }
}

// Exported for tests.
export const _internal = { completePaid, closeCheckout };
