import '../test/env.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { config } from '../config.js';
import { FakeDispatch, freshDb, minutesAgo, placeCodOrder, reload, services, setOrder, sleep } from '../test/helpers.js';
import { SimulatedDispatchService } from './dispatch/simulated.js';
import { dispatchEvents, storeAccept, storeMarkReady } from './orders.js';
import { recoverInFlightOrders, stuckThresholdMs, watchdog } from './recovery.js';

const quietLog = { warn() {}, error() {}, log() {} } as unknown as Console;
const thresholdMin = () => stuckThresholdMs() / 60_000;

let dispatch: FakeDispatch;
beforeEach(async () => {
  await freshDb();
  dispatch = new FakeDispatch();
  await services({ dispatch });
});

/** An order sitting in `status` with its last change `minutes` ago. */
async function inFlight(status: 'store_confirmed' | 'picked_up' | 'on_the_way', minutes: number, withDriver = true) {
  const o = await placeCodOrder();
  if (withDriver) {
    await storeAccept(o.store_id, o.id);
    await storeMarkReady(o.store_id, o.id);
    if (status !== 'store_confirmed') await dispatchEvents.status(o.id, 'picked_up');
    if (status === 'on_the_way') await dispatchEvents.status(o.id, 'on_the_way');
  } else {
    await setOrder(o.id, { status: 'store_confirmed', store_confirmed_at: new Date(), dispatch_status: 'searching' });
  }
  return setOrder(o.id, { last_status_update_at: minutesAgo(minutes) });
}

test('recent in-flight orders are resumed, not flagged', async () => {
  const a = await inFlight('on_the_way', 1);
  const b = await inFlight('picked_up', 1);
  const report = await recoverInFlightOrders(new Date(), quietLog);
  assert.deepEqual(report.resumed.sort(), [a.code, b.code].sort());
  assert.deepEqual(report.flagged, []);
  assert.deepEqual(dispatch.resumed.sort(), [a.id, b.id].sort());
});

test('orders stuck past STUCK_FACTOR × expected delivery time are flagged for review', async () => {
  const stuck = await inFlight('on_the_way', thresholdMin() + 5);
  const fine = await inFlight('picked_up', 1);
  const report = await recoverInFlightOrders(new Date(), quietLog);

  assert.deepEqual(report.flagged, [stuck.code]);
  assert.deepEqual(report.resumed, [fine.code]);
  const s = await reload(stuck.id);
  assert.equal(s.needs_review, true);
  assert.equal(s.status, 'on_the_way', 'status is left for a human to decide');
  assert.match(s.review_reason ?? '', /No progress for \d+ min/);
  assert.ok(!dispatch.resumed.includes(stuck.id), 'stuck orders are not silently resumed');
});

test('confirmed orders that never got a rider are re-dispatched', async () => {
  const o = await inFlight('store_confirmed', 1, false);
  const report = await recoverInFlightOrders(new Date(), quietLog);
  assert.deepEqual(report.redispatched, [o.code]);
  assert.deepEqual(dispatch.requests, [o.id]);
  assert.ok((await reload(o.id)).driver_id);
});

test('the watchdog flags orders that go quiet without a restart', async () => {
  const o = await inFlight('picked_up', thresholdMin() + 1);
  assert.deepEqual(await watchdog(), [o.code]);
  assert.deepEqual(await watchdog(), [], 'flags once');
});

test('status changes bump last_status_update_at', async () => {
  const o = await inFlight('picked_up', 50);
  await dispatchEvents.status(o.id, 'on_the_way');
  const after = await reload(o.id);
  assert.ok(Date.now() - after.last_status_update_at.getTime() < 5_000);
});

test('simulated rider resumes a ride after restart and finishes the delivery', async () => {
  // Fast simulator for this test only.
  config.demoSpeed = 3000;
  const sim = new SimulatedDispatchService(dispatchEvents);
  await services({ dispatch: sim });
  try {
    const o = await placeCodOrder();
    // Simulate the state a crashed process left behind: on the way, rider assigned, no sim running.
    const accepted = await storeAccept(o.store_id, o.id);
    await sleep(1800); // rider "accepts"
    sim.shutdown(); // process dies
    await storeMarkReady(o.store_id, o.id);
    await setOrder(o.id, { status: 'on_the_way', picked_up_at: new Date(), on_the_way_at: new Date(), last_status_update_at: new Date() });
    assert.ok((await reload(o.id)).driver_id, `rider assigned before crash (${accepted.code})`);

    const fresh = new SimulatedDispatchService(dispatchEvents); // new process
    await services({ dispatch: fresh });
    const report = await recoverInFlightOrders(new Date(), quietLog);
    assert.deepEqual(report.resumed, [o.code]);

    for (let i = 0; i < 20 && (await reload(o.id)).status !== 'delivered'; i++) await sleep(500);
    assert.equal((await reload(o.id)).status, 'delivered');
    fresh.shutdown();
  } finally {
    sim.shutdown();
    config.demoSpeed = 6;
  }
});
