import '../test/env.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { FakeDispatch, fakeFetch, freshDb, placeCodOrder, reload, RIDER, services, setOrder, sleep } from '../test/helpers.js';
import { config } from '../config.js';
import { FleetDispatchService, verifyFleetSignature } from './dispatch/fleet.js';
import { SimulatedDispatchService } from './dispatch/simulated.js';
import { NoDriverAvailableError } from './dispatch/types.js';
import { customerCancel, dispatchEvents, storeAccept, storeMarkReady, sweepDispatch } from './orders.js';

let dispatch: FakeDispatch;

beforeEach(async () => {
  await freshDb();
  dispatch = new FakeDispatch();
  await services({ dispatch });
});

/** Pretend the retry window has passed. */
const expireWindow = (id: string) => setOrder(id, { dispatch_deadline: new Date(Date.now() - 1000) });

test('no rider is requested until the store accepts', async () => {
  const o = await placeCodOrder();
  assert.equal(dispatch.requests.length, 0);
  const accepted = await storeAccept(o.store_id, o.id);
  assert.deepEqual(dispatch.requests, [o.id]);
  assert.equal(accepted.dispatch_status, 'assigned');
  assert.ok(accepted.driver_id);
  const [rider] = await db.select().from(schema.drivers).where(eq(schema.drivers.external_id, RIDER.external_id));
  assert.equal(rider.current_order_type, 'marketplace', 'order_type flag set on the rider');
});

test('async assignment: searching until the driver.assigned event arrives, then orderReady is forwarded', async () => {
  dispatch.mode = 'search';
  const o = await placeCodOrder();
  await storeMarkReady(o.store_id, o.id).catch(() => {}); // not confirmed yet: ignored
  const searching = await storeAccept(o.store_id, o.id);
  assert.equal(searching.dispatch_status, 'searching');
  assert.equal(searching.driver_id, null);

  await storeMarkReady(o.store_id, o.id);
  await dispatchEvents.driverAssigned(o.id, searching.dispatch_ref!, RIDER, 12);
  const assigned = await reload(o.id);
  assert.equal(assigned.dispatch_status, 'assigned');
  assert.ok(assigned.driver_id);
  assert.deepEqual(dispatch.ready, [o.id], 'store was already ready, so the rider is told immediately');
});

test('no rider available: retries, then escalates to customer + store, and the customer may cancel', async () => {
  dispatch.mode = 'none';
  const o = await placeCodOrder();
  const first = await storeAccept(o.store_id, o.id);
  assert.equal(first.dispatch_status, 'searching');
  assert.equal(first.dispatch_attempts, 1);

  await expireWindow(o.id);
  await sweepDispatch();
  const second = await reload(o.id);
  assert.equal(second.dispatch_attempts, 2);
  assert.equal(second.dispatch_status, 'escalated', `escalates after DISPATCH_MAX_ATTEMPTS=2`);

  // Keeps trying in the background after escalation.
  await expireWindow(o.id);
  await sweepDispatch();
  assert.equal((await reload(o.id)).dispatch_attempts, 3);

  const cancelled = await customerCancel(o.customer_id, o.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.match(cancelled.cancel_reason ?? '', /no rider/);
});

test('customer cannot cancel a confirmed order while a rider is still being found normally', async () => {
  dispatch.mode = 'search';
  const o = await placeCodOrder();
  await storeAccept(o.store_id, o.id);
  await assert.rejects(customerCancel(o.customer_id, o.id), /already confirmed/);
});

test('rider declines: the request is re-sent', async () => {
  dispatch.mode = 'search';
  const o = await placeCodOrder();
  const s = await storeAccept(o.store_id, o.id);
  await dispatchEvents.driverRejected(o.id, s.dispatch_ref!, 'rider busy');
  assert.equal(dispatch.requests.length, 2);
  assert.equal((await reload(o.id)).dispatch_status, 'searching');
});

test('stale events for an old request are ignored', async () => {
  dispatch.mode = 'search';
  const o = await placeCodOrder();
  await storeAccept(o.store_id, o.id);
  await dispatchEvents.driverRejected(o.id, 'some-old-request', 'nope');
  assert.equal(dispatch.requests.length, 1);
});

test('rider offline before pickup: re-dispatched; after pickup: flagged for ops', async () => {
  const a = await placeCodOrder();
  await storeAccept(a.store_id, a.id);
  await dispatchEvents.driverOffline(a.id, 'app closed');
  const aAfter = await reload(a.id);
  assert.equal(dispatch.requests.length, 2, 'asked for a new rider');
  assert.equal(aAfter.needs_review, false);

  const b = await placeCodOrder('Jute floor rug');
  await storeAccept(b.store_id, b.id);
  await storeMarkReady(b.store_id, b.id);
  await dispatchEvents.status(b.id, 'picked_up');
  await dispatchEvents.driverOffline(b.id, 'phone died');
  const bAfter = await reload(b.id);
  assert.equal(bAfter.status, 'picked_up');
  assert.equal(bAfter.needs_review, true);
  assert.match(bAfter.review_reason ?? '', /offline mid-delivery/);
});

test('duplicate status webhooks are harmless', async () => {
  const o = await placeCodOrder();
  await storeAccept(o.store_id, o.id);
  await storeMarkReady(o.store_id, o.id);
  await dispatchEvents.status(o.id, 'picked_up');
  await dispatchEvents.status(o.id, 'picked_up');
  assert.equal((await reload(o.id)).status, 'picked_up');
});

test('cancelling an order withdraws the rider request', async () => {
  dispatch.mode = 'search';
  const o = await placeCodOrder();
  await storeAccept(o.store_id, o.id);
  const { storeReject } = await import('./orders.js');
  await storeReject(o.store_id, o.id);
  assert.deepEqual(dispatch.cancelled, [o.id]);
});

// ---- Fleet HTTP client (against a fake fleet API) ----

test('FleetDispatchService sends order_type=marketplace and maps 409 to NoDriverAvailable', async () => {
  const o = await placeCodOrder();
  const [store] = await db.select().from(schema.stores).where(eq(schema.stores.id, o.store_id));

  const ok = fakeFetch({ 'POST /v1/dispatch/requests': () => ({ status: 201, json: { request_id: 'mv-req-1', status: 'searching' } }) });
  const svc = new FleetDispatchService('https://fleet.test', 'key', ok.fetch);
  const r = await svc.assignDriver(o, store);
  assert.deepEqual(r, { kind: 'searching', dispatchRef: 'mv-req-1' });
  const sent = ok.calls[0].body as { order_type: string; external_order_id: string; pickup: { lat: number } };
  assert.equal(sent.order_type, 'marketplace');
  assert.equal(sent.external_order_id, o.id);
  assert.equal(sent.pickup.lat, store.geo_lat);

  const busy = fakeFetch({ 'POST /v1/dispatch/requests': () => ({ status: 409, json: { code: 'NO_DRIVER_AVAILABLE' } }) });
  await assert.rejects(new FleetDispatchService('https://fleet.test', 'key', busy.fetch).assignDriver(o, store), NoDriverAvailableError);
});

test('Fleet webhook signatures: valid, tampered, and replayed', () => {
  const body = Buffer.from('{"event":"order.delivered","order_id":"x"}');
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', 'fleet-test-secret').update(`${ts}.`).update(body).digest('hex');
  assert.ok(verifyFleetSignature(body, ts, sig));
  assert.ok(!verifyFleetSignature(Buffer.from('{"event":"order.delivered","order_id":"y"}'), ts, sig));
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  const oldSig = createHmac('sha256', 'fleet-test-secret').update(`${old}.`).update(body).digest('hex');
  assert.ok(!verifyFleetSignature(body, old, oldSig), 'replay older than 5 minutes');
});

test('simulator: store marks ready before the rider accepts, and the delivery still completes', async () => {
  config.demoSpeed = 3000;
  const sim = new SimulatedDispatchService(dispatchEvents);
  await services({ dispatch: sim });
  try {
    const o = await placeCodOrder();
    await storeAccept(o.store_id, o.id);
    await storeMarkReady(o.store_id, o.id); // before the 1.5 s simulated acceptance
    for (let i = 0; i < 30 && (await reload(o.id)).status !== 'delivered'; i++) await sleep(300);
    const done = await reload(o.id);
    assert.equal(done.status, 'delivered');
    const [rider] = await db.select().from(schema.drivers).where(eq(schema.drivers.id, done.driver_id!));
    assert.equal(rider.current_order_type, 'idle', 'rider released after delivery');
  } finally {
    sim.shutdown();
    config.demoSpeed = 6;
  }
});
