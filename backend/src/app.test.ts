import './test/env.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { createApp } from './app.js';
import { signToken } from './auth.js';
import { FakeDispatch, freshDb, placeCodOrder, reload, services, setOrder } from './test/helpers.js';
import { dispatchEvents, storeAccept, storeMarkReady } from './services/orders.js';

let base = '';
let server: ReturnType<ReturnType<typeof createApp>['listen']>;

before(async () => {
  await freshDb();
  await services({ dispatch: new FakeDispatch() });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(() => server.close());
beforeEach(async () => {
  await freshDb();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('health reports database and integration modes', async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.status, 200);
  const h = await r.json();
  assert.equal(h.db, 'up');
  assert.equal(h.integrations.dispatch, 'fake');
  assert.equal(h.orders_needing_review, 0);
});

test('config tells the login screens whether the demo OTP applies', async () => {
  const c = await (await fetch(`${base}/config`)).json();
  assert.equal(c.auth_demo_mode, true);
  assert.equal(c.otp_length, 4);
});

test('demo OTP login end to end', async () => {
  const bad = await post('/auth/otp/verify', { phone: '9876543210', role: 'customer', code: '0000' });
  assert.equal(bad.status, 401);
  const ok = await post('/auth/otp/verify', { phone: '9876543210', role: 'customer', code: '1234' });
  assert.equal(ok.status, 200);
  assert.ok((await ok.json()).token);
});

test('driver webhook rejects unsigned calls and applies signed ones', async () => {
  const o = await placeCodOrder();
  await storeAccept(o.store_id, o.id);
  await storeMarkReady(o.store_id, o.id);

  const body = JSON.stringify({ event: 'order.picked_up', order_id: o.id });
  assert.equal((await post('/driver/webhook', body)).status, 401);

  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', 'fleet-test-secret').update(`${ts}.${body}`).digest('hex');
  const r = await post('/driver/webhook', body, { 'x-fleet-timestamp': ts, 'x-fleet-signature': sig });
  assert.equal(r.status, 200);
  assert.equal((await reload(o.id)).status, 'picked_up');
});

test('payments webhook requires the Razorpay signature', async () => {
  const r = await post('/payments/webhook', { event: 'payment.captured', payload: {} }, { 'x-razorpay-signature': 'nope' });
  assert.equal(r.status, 401);
});

test('ops API: lists flagged orders and resolves them', async () => {
  const o = await placeCodOrder();
  await setOrder(o.id, { needs_review: true, review_reason: 'test' });
  assert.equal((await fetch(`${base}/ops/orders/review`)).status, 401);

  const list = await (await fetch(`${base}/ops/orders/review`, { headers: { 'x-ops-key': 'ops-test-key' } })).json();
  assert.deepEqual(list.map((x: { id: string }) => x.id), [o.id]);

  const r = await post(`/ops/orders/${o.id}/resolve`, { action: 'cancel', note: 'customer unreachable' }, { 'x-ops-key': 'ops-test-key' });
  assert.equal(r.status, 200);
  const after = await reload(o.id);
  assert.equal(after.status, 'cancelled');
  assert.equal(after.needs_review, false);
});

test('store earnings count only delivered orders with captured money', async () => {
  const delivered = await placeCodOrder('Brass diya set', 2);
  await storeAccept(delivered.store_id, delivered.id);
  await storeMarkReady(delivered.store_id, delivered.id);
  for (const s of ['picked_up', 'on_the_way', 'delivered'] as const) await dispatchEvents.status(delivered.id, s);

  // Delivered but (somehow) never captured: must not be paid out.
  const uncaptured = await placeCodOrder('Jute floor rug', 1);
  await setOrder(uncaptured.id, { status: 'delivered', delivered_at: new Date(), payment_status: 'pending', amount_captured: 0 });

  const token = signToken({ sub: delivered.store_id, role: 'store' });
  const e = await (await fetch(`${base}/store/earnings`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(e.totals.orders, 1);
  assert.equal(e.totals.gross, delivered.subtotal);
  assert.equal(e.totals.net, delivered.subtotal - Math.round(delivered.subtotal * 0.1));
});

test('non-UUID ids are a 404, not a database error', async () => {
  const token = signToken({ sub: '00000000-0000-0000-0000-000000000000', role: 'customer' });
  const r = await fetch(`${base}/orders/not-a-uuid`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(r.status, 404);
});
