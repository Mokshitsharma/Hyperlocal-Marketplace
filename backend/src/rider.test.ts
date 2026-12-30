import './test/env.js';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { createApp } from './app.js';
import { config } from './config.js';
import { db, schema } from './db/index.js';
import { RiderAppDispatchService } from './services/dispatch/riders.js';
import { storeAccept, storeMarkReady, sweepDispatch } from './services/orders.js';
import { freshDb, minutesAgo, placeCodOrder, reload, services, setOrder } from './test/helpers.js';

let base = '';
let server: ReturnType<ReturnType<typeof createApp>['listen']>;

before(async () => {
  config.riderApp = true;
  await freshDb();
  await services({ dispatch: new RiderAppDispatchService() });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(() => server.close());
beforeEach(freshDb);

async function call(path: string, headers: Record<string, string>, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
}

/** Logs a rider in over the API, near the shop of the test orders (Palasia). */
async function rider(phone: string, online = true) {
  const { data } = await call('/auth/otp/verify', {}, { phone, role: 'rider', code: '1234' });
  const headers = { authorization: `Bearer ${data.token}` };
  if (online) await call('/rider/online', headers, { online: true, place: { lat: 22.7244, lng: 75.8839 } });
  return {
    state: async () => (await call('/rider/state', headers)).data,
    do: (path: string, body: unknown = {}) => call(`/rider${path}`, headers, body),
  };
}
const RAVI = '9111000001';
const IMRAN = '9111000002';

async function openOrder() {
  const o = await placeCodOrder();
  await storeAccept(o.store_id, o.id);
  return o;
}
const ops = (path: string, body?: unknown, method?: string) => call(`/ops${path}`, { 'x-ops-key': 'ops-test-key' }, body, method);

test('a rider delivers an order from offer to cash', async () => {
  const ravi = await rider(RAVI);
  const o = await openOrder();

  const offer = (await ravi.state()).offers[0];
  assert.equal(offer.id, o.id);
  assert.equal(offer.collect_cash, o.total);
  assert.ok(!JSON.stringify(offer).includes('9876543210') && !JSON.stringify(offer).includes('Shalimar'), 'no private details before accepting');

  assert.equal((await ravi.do(`/jobs/${o.id}/accept`)).status, 200);
  const { job, offers } = await ravi.state();
  assert.equal(job.drop.phone, '9876543210');
  assert.equal(offers.length, 0);
  assert.equal((await ravi.do('/job/picked_up')).status, 409); // the shop has not packed it

  await storeMarkReady(o.store_id, o.id);
  assert.equal((await ravi.do('/job/picked_up')).status, 200);
  assert.equal((await reload(o.id)).status, 'on_the_way');
  await ravi.do('/location', { lat: 22.74, lng: 75.89 });
  assert.equal((await ravi.do('/job/delivered')).status, 200);

  const done = await reload(o.id);
  assert.equal(done.status, 'delivered');
  assert.equal(done.amount_captured, o.total);
  const after = await ravi.state();
  assert.deepEqual([after.job, after.today.deliveries, after.today.cash], [null, 1, o.total]);
  const [row] = await db.select().from(schema.drivers).where(eq(schema.drivers.phone, RAVI));
  assert.deepEqual([row.geo_lat, row.current_order_type], [22.74, 'idle']);
});

test('two riders accept at the same moment: exactly one gets the job', async () => {
  const [ravi, imran] = [await rider(RAVI), await rider(IMRAN)];
  const o = await openOrder();
  const results = await Promise.all([ravi.do(`/jobs/${o.id}/accept`), imran.do(`/jobs/${o.id}/accept`)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const loser = results[0].status === 409 ? ravi : imran;
  const second = await openOrder();
  assert.equal((await loser.do(`/jobs/${second.id}/accept`)).status, 200, 'the slower rider is still free');
});

test('one rider cannot hold two jobs, and cannot go offline with one', async () => {
  const ravi = await rider(RAVI);
  const [a, b] = [await openOrder(), await openOrder()];
  await ravi.do(`/jobs/${a.id}/accept`);
  assert.equal((await ravi.do(`/jobs/${b.id}/accept`)).status, 409);
  assert.equal((await ravi.do('/online', { online: false })).status, 409);
});

test('a job can be given back before pickup, not after', async () => {
  const [ravi, imran] = [await rider(RAVI), await rider(IMRAN)];
  const o = await openOrder();
  await ravi.do(`/jobs/${o.id}/accept`);
  assert.equal((await ravi.do('/job/give_back')).status, 200);
  assert.equal((await imran.do(`/jobs/${o.id}/accept`)).status, 200);
  await storeMarkReady(o.store_id, o.id);
  await imran.do('/job/picked_up');
  assert.equal((await imran.do('/job/give_back')).status, 409);
  await imran.do('/job/problem', { note: 'Customer does not answer' });
  const flagged = await reload(o.id);
  assert.deepEqual([flagged.needs_review, flagged.review_reason, flagged.status], [true, 'Rider: Customer does not answer', 'on_the_way']);
});

test('nobody online: the search retries, then escalates, and a rider who comes online still sees the job', async () => {
  const o = await openOrder();
  await setOrder(o.id, { dispatch_deadline: minutesAgo(1) });
  await sweepDispatch();
  assert.equal((await reload(o.id)).dispatch_status, 'escalated');
  const ravi = await rider(RAVI);
  assert.equal((await ravi.do(`/jobs/${o.id}/accept`)).status, 200);
  await sweepDispatch();
  assert.equal((await reload(o.id)).dispatch_status, 'assigned');
});

test('riders far away see nothing', async () => {
  const ravi = await rider(RAVI);
  await ravi.do('/location', { lat: 22.55, lng: 75.7 });
  await openOrder();
  assert.deepEqual((await ravi.state()).offers, []);
});

test('ops adds a rider who can log in, and blocks one at once', async () => {
  const body = { name: 'New Rider', phone: '9222000001', vehicle: 'Bike', area: 'Palasia' };
  assert.equal((await call('/auth/otp/send', {}, { phone: body.phone, role: 'rider' })).status, 404);
  const { data } = await ops('/riders', body);
  assert.equal((await ops('/riders', body)).status, 409);
  const added = await rider(body.phone);
  assert.equal((await added.state()).rider.name, 'New Rider');
  await ops(`/riders/${data.id}`, { app_access: false }, 'PATCH');
  assert.equal((await added.do('/online', { online: true })).status, 401);
});

test('ops adds a shop: hidden until verified, and hidden again when suspended', async () => {
  const names = async () => (await call('/stores', {})).data.map((s: { name: string }) => s.name);
  const { data } = await ops('/stores', { name: 'Test Shop', address: '1, Test Road', area: 'Palasia', category: 'home', owner_contact: '9222000002' });
  assert.ok(!(await names()).includes('Test Shop'));
  await ops(`/stores/${data.id}`, { verified_status: 'verified' }, 'PATCH');
  assert.ok((await names()).includes('Test Shop'));
  await ops(`/stores/${data.id}`, { verified_status: 'suspended' }, 'PATCH');
  assert.ok(!(await names()).includes('Test Shop'));
  assert.equal((await ops('/stores/not-an-id', { verified_status: 'verified' }, 'PATCH')).status, 404);
  assert.equal((await call('/ops/stores', {})).status, 401);
  await openOrder();
  assert.deepEqual([(await ops('/summary')).data.orders, (await ops('/summary')).data.running], [1, 1]);
});

test('a customer token does not open the rider app', async () => {
  const { data } = await call('/auth/otp/verify', {}, { phone: '9876543210', role: 'customer', code: '1234' });
  assert.equal((await call('/rider/state', { authorization: `Bearer ${data.token}` })).status, 401);
});
