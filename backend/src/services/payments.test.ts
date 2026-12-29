import '../test/env.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { checkoutInput, FakeDispatch, fakeFetch, freshDb, reload, services, stock } from '../test/helpers.js';
import { abandonCheckout, confirmCheckout, createCheckout, handlePaymentWebhook, sweepExpiredCheckouts } from './checkout.js';
import { dispatchEvents, storeAccept, storeMarkReady, storeReject } from './orders.js';
import { DemoPaymentGateway, RazorpayGateway, verifyCheckoutSignature } from './payments.js';

const SECRET = 'rzp_test_secret';
const sign = (orderId: string, payId: string) => createHmac('sha256', SECRET).update(`${orderId}|${payId}`).digest('hex');

/** Razorpay fake: one order, one payment, refunds that start as pending. */
function razorpay(opts: { paymentStatus?: 'authorized' | 'captured' | 'failed'; amountPaise?: number; refundFails?: boolean } = {}) {
  let orderAmount = 0;
  const fake = fakeFetch({
    'POST /v1/orders': (body) => {
      orderAmount = (body as { amount: number }).amount;
      return { json: { id: 'order_R1', amount: orderAmount } };
    },
    'GET /v1/payments/pay_P1': () => ({
      json: { id: 'pay_P1', order_id: 'order_R1', amount: opts.amountPaise ?? orderAmount, currency: 'INR', status: opts.paymentStatus ?? 'authorized' },
    }),
    'POST /v1/payments/pay_P1/capture': () => ({ json: { id: 'pay_P1', order_id: 'order_R1', amount: orderAmount, currency: 'INR', status: 'captured' } }),
    'POST /v1/payments/pay_P1/refund': () =>
      opts.refundFails ? { status: 400, json: { error: { description: 'Refund window closed' } } } : { json: { id: 'rfnd_F1', status: 'pending' } },
  });
  return { gateway: new RazorpayGateway('rzp_test_key', SECRET, 'rzp_webhook_secret', fake.fetch), calls: fake.calls };
}

beforeEach(async () => {
  await freshDb();
});

test('COD creates the order immediately and marks it paid on delivery', async () => {
  const dispatch = new FakeDispatch();
  await services({ dispatch });
  const { customerId, input, product } = await checkoutInput('Brass diya set', 2, 'cod');
  const before = await stock(product.id);

  const r = await createCheckout(customerId, input);
  assert.equal(r.kind, 'order');
  const order = r.kind === 'order' ? r.order : null!;
  assert.equal(order.status, 'placed');
  assert.equal(order.payment_status, 'pending');
  assert.match(order.code, /^ML1\d{3}$/);
  assert.equal(await stock(product.id), before - 2);

  await storeAccept(order.store_id, order.id);
  await storeMarkReady(order.store_id, order.id);
  for (const s of ['picked_up', 'on_the_way', 'delivered'] as const) await dispatchEvents.status(order.id, s);

  const done = await reload(order.id);
  assert.equal(done.status, 'delivered');
  assert.equal(done.payment_status, 'paid');
  assert.equal(done.amount_captured, done.total);
});

test('UPI: no order exists until the payment is verified and captured', async () => {
  const rz = razorpay();
  await services({ payments: rz.gateway, dispatch: new FakeDispatch() });
  const { customerId, input, product } = await checkoutInput('Jute floor rug', 1, 'upi');

  const r = await createCheckout(customerId, input);
  assert.equal(r.kind, 'payment');
  const co = r.kind === 'payment' ? r : null!;
  assert.equal(co.payment.provider, 'razorpay');
  assert.equal(rz.calls[0].body && (rz.calls[0].body as { amount: number }).amount, co.amount * 100, 'amount sent in paise');
  assert.equal((await db.select().from(schema.orders)).length, 0, 'store sees nothing yet');

  const order = await confirmCheckout(customerId, co.checkout_id, {
    payment_id: 'pay_P1',
    gateway_order_id: 'order_R1',
    signature: sign('order_R1', 'pay_P1'),
  });
  assert.equal(order.status, 'placed');
  assert.equal(order.payment_status, 'paid');
  assert.equal(order.payment_ref, 'pay_P1');
  assert.equal(order.amount_captured, order.total);
  assert.ok(rz.calls.some((c) => c.url.endsWith('/payments/pay_P1/capture')), 'authorised payment was captured');
  assert.equal(await stock(product.id), 6, 'stock stays reserved (7 → 6)');

  // Confirming twice (double tap / webhook race) returns the same order.
  const again = await confirmCheckout(customerId, co.checkout_id, { payment_id: 'pay_P1', signature: sign('order_R1', 'pay_P1') });
  assert.equal(again.id, order.id);
  assert.equal((await db.select().from(schema.orders)).length, 1);
});

test('a forged signature is rejected and no order is created', async () => {
  const rz = razorpay();
  await services({ payments: rz.gateway });
  const { customerId, input } = await checkoutInput('Jute floor rug', 1, 'card');
  const r = await createCheckout(customerId, input);
  const id = r.kind === 'payment' ? r.checkout_id : '';

  await assert.rejects(confirmCheckout(customerId, id, { payment_id: 'pay_P1', signature: 'deadbeef' }), /didn’t go through/);
  assert.equal((await db.select().from(schema.orders)).length, 0);
  const [c] = await db.select().from(schema.checkouts).where(eq(schema.checkouts.id, id));
  assert.equal(c.status, 'awaiting_payment', 'customer can retry in the same sheet');
});

test('a failed payment never becomes an order; closing the sheet releases stock', async () => {
  const rz = razorpay({ paymentStatus: 'failed' });
  await services({ payments: rz.gateway });
  const { customerId, input, product } = await checkoutInput('Ceramic table lamp', 2, 'upi');
  const before = await stock(product.id);
  const r = await createCheckout(customerId, input);
  const id = r.kind === 'payment' ? r.checkout_id : '';
  assert.equal(await stock(product.id), before - 2);

  await assert.rejects(confirmCheckout(customerId, id, { payment_id: 'pay_P1', signature: sign('order_R1', 'pay_P1') }), /didn’t go through/);
  await abandonCheckout(customerId, id);
  assert.equal(await stock(product.id), before);
  assert.equal((await db.select().from(schema.orders)).length, 0);
});

test('an amount mismatch is refused', async () => {
  const rz = razorpay({ amountPaise: 100 });
  await services({ payments: rz.gateway });
  const { customerId, input } = await checkoutInput('Jute floor rug', 1, 'upi');
  const r = await createCheckout(customerId, input);
  const id = r.kind === 'payment' ? r.checkout_id : '';
  await assert.rejects(confirmCheckout(customerId, id, { payment_id: 'pay_P1', signature: sign('order_R1', 'pay_P1') }), /amount/);
});

test('store rejection refunds through Razorpay; refund.processed webhook settles it; stock restored', async () => {
  const rz = razorpay();
  await services({ payments: rz.gateway, dispatch: new FakeDispatch() });
  const { customerId, input, product } = await checkoutInput('Maheshwari cushion covers', 3, 'upi');
  const before = await stock(product.id);
  const r = await createCheckout(customerId, input);
  const order = await confirmCheckout(customerId, r.kind === 'payment' ? r.checkout_id : '', {
    payment_id: 'pay_P1',
    signature: sign('order_R1', 'pay_P1'),
  });

  const rejected = await storeReject(order.store_id, order.id, 'Out of stock');
  assert.equal(rejected.status, 'cancelled');
  assert.equal(rejected.payment_status, 'refund_pending');
  assert.equal(rejected.refund_ref, 'rfnd_F1');
  const refundCall = rz.calls.find((c) => c.url.endsWith('/payments/pay_P1/refund'))!;
  assert.equal((refundCall.body as { amount: number }).amount, order.total * 100, 'full refund in paise');
  assert.equal(await stock(product.id), before, 'stock restored');

  await handlePaymentWebhook({
    event: 'refund.processed',
    payload: { refund: { entity: { id: 'rfnd_F1', payment_id: 'pay_P1', amount: order.total * 100, status: 'processed' } } },
  });
  assert.equal((await reload(order.id)).payment_status, 'refunded');
});

test('demo gateway goes through the same refund path', async () => {
  await services({ payments: new DemoPaymentGateway(), dispatch: new FakeDispatch() });
  const { customerId, input } = await checkoutInput('Brass diya set', 1, 'upi');
  const r = await createCheckout(customerId, input);
  const order = await confirmCheckout(customerId, r.kind === 'payment' ? r.checkout_id : '', {});
  const rejected = await storeReject(order.store_id, order.id);
  assert.equal(rejected.payment_status, 'refunded');
  const ledger = await db.select().from(schema.paymentEvents).where(eq(schema.paymentEvents.order_id, order.id));
  assert.deepEqual(ledger.map((l) => l.kind).sort(), ['captured', 'refunded']);
});

test('a failed refund does not block the cancellation; ops is flagged', async () => {
  const rz = razorpay({ refundFails: true });
  await services({ payments: rz.gateway, dispatch: new FakeDispatch() });
  const { customerId, input } = await checkoutInput('Brass diya set', 1, 'upi');
  const r = await createCheckout(customerId, input);
  const order = await confirmCheckout(customerId, r.kind === 'payment' ? r.checkout_id : '', {
    payment_id: 'pay_P1',
    signature: sign('order_R1', 'pay_P1'),
  });

  const cancelled = await storeReject(order.store_id, order.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.payment_status, 'paid', 'money not yet returned');
  assert.equal(cancelled.needs_review, true);
  assert.match(cancelled.review_reason ?? '', /Refund .* failed/);
});

test('payment.captured webhook creates the order if the app never confirmed', async () => {
  const rz = razorpay();
  await services({ payments: rz.gateway });
  const { customerId, input } = await checkoutInput('Jute floor rug', 1, 'upi');
  const r = await createCheckout(customerId, input);
  const amount = r.kind === 'payment' ? r.amount : 0;

  const hook = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_P1', order_id: 'order_R1', amount: amount * 100, status: 'captured' } } } };
  await handlePaymentWebhook(hook);
  await handlePaymentWebhook(hook); // Razorpay retries: still one order
  const orders = await db.select().from(schema.orders);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].payment_status, 'paid');
});

test('payment landing after the checkout expired is refunded, not turned into an order', async () => {
  const rz = razorpay({ paymentStatus: 'captured' });
  await services({ payments: rz.gateway });
  const { customerId, input, product } = await checkoutInput('Jute floor rug', 1, 'upi');
  const before = await stock(product.id);
  const r = await createCheckout(customerId, input);
  const id = r.kind === 'payment' ? r.checkout_id : '';
  await db.update(schema.checkouts).set({ expires_at: new Date(Date.now() - 1000) }).where(eq(schema.checkouts.id, id));
  await sweepExpiredCheckouts();
  assert.equal(await stock(product.id), before, 'expired checkout released its stock');

  await assert.rejects(confirmCheckout(customerId, id, { payment_id: 'pay_P1', signature: sign('order_R1', 'pay_P1') }), /refunded/);
  assert.ok(rz.calls.some((c) => c.url.endsWith('/payments/pay_P1/refund')));
  assert.equal((await db.select().from(schema.orders)).length, 0);
});

test('checkout signature helper matches Razorpay’s scheme', () => {
  assert.ok(verifyCheckoutSignature('order_A', 'pay_B', sign('order_A', 'pay_B'), SECRET));
  assert.ok(!verifyCheckoutSignature('order_A', 'pay_C', sign('order_A', 'pay_B'), SECRET));
});

test('webhook signature verification', () => {
  const gw = new RazorpayGateway('k', 's', 'rzp_webhook_secret');
  const body = Buffer.from('{"event":"payment.captured"}');
  const good = createHmac('sha256', 'rzp_webhook_secret').update(body).digest('hex');
  assert.ok(gw.verifyWebhook(body, good));
  assert.ok(!gw.verifyWebhook(body, good.replace(/.$/, '0')));
  assert.ok(!gw.verifyWebhook(body, undefined));
});
