import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../../config.js';
import type { Driver, Order, Store } from '../../domain/types.js';
import { NoDriverAvailableError, type AssignResult, type DispatchService, type DriverInfo } from './types.js';

/**
 * ============================================================================
 *  FleetDispatchService — production dispatch against the delivery fleet's driver system
 * ============================================================================
 *
 * STATUS: the method signatures and the flow are final; the HTTP details below
 * are ASSUMPTIONS until the fleet API is confirmed. Resolve these first:
 *
 *   Q1. Endpoint + auth: is there an HTTP dispatch API? Base URL, and is it a
 *       bearer API key (assumed), mTLS, or OAuth client credentials?
 *   Q2. Request shape: what does "create a job" take? Assumed below:
 *       POST /v1/dispatch/requests { external_order_id, order_type, pickup, drop, callback_url }.
 *   Q3. Is assignment synchronous (rider returned in the response) or async
 *       (rider confirmed later by webhook)? Both are handled; which one is real?
 *   Q4. How does "no rider available" surface? Assumed: HTTP 409 with
 *       { code: 'NO_DRIVER_AVAILABLE' }.
 *   Q5. Rider location: webhook push (FLEET_LOCATION_MODE=webhook, assumed) or
 *       do we poll GET /v1/drivers/:id/location (FLEET_LOCATION_MODE=poll)?
 *       Or a shared database/Firebase path we read directly?
 *   Q6. Webhook signing: assumed HMAC-SHA256 over `${timestamp}.${rawBody}` in
 *       `x-fleet-signature`, timestamp in `x-fleet-timestamp`. What does the fleet provider
 *       actually send? Which event names?
 *   Q7. How does order_type = 'marketplace' change prioritisation against core
 *       B2B logistics jobs, and can a rider carry both at once?
 *   Q8. Vehicle class: bulky furniture needs a tempo, not a bike. Does the
 *       request take a vehicle_type, and which items require it?
 *
 * The webhook receiver is routes/driver.ts; it verifies with verifyFleetSignature()
 * below and feeds DispatchEvents exactly like the simulator does.
 */
export class FleetDispatchService implements DispatchService {
  readonly name = 'fleet';

  constructor(
    private readonly baseUrl = config.fleet.apiUrl,
    private readonly apiKey = config.fleet.apiKey,
    private readonly http: typeof fetch = fetch,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const res = await this.http(`${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as T;
    return { status: res.status, data };
  }

  async assignDriver(order: Order, store: Store): Promise<AssignResult> {
    const { status, data } = await this.call<{
      request_id?: string;
      status?: 'searching' | 'assigned';
      driver?: { id: string; name: string; phone: string; vehicle: string; lat?: number; lng?: number };
      eta_minutes?: number;
      code?: string;
      message?: string;
    }>('POST', '/v1/dispatch/requests', {
      external_order_id: order.id,
      external_order_code: order.code,
      order_type: 'marketplace',
      pickup: { lat: store.geo_lat, lng: store.geo_lng, address: store.address, name: store.name, phone: store.owner_contact },
      drop: {
        lat: order.delivery_address.geo_lat,
        lng: order.delivery_address.geo_lng,
        address: `${order.delivery_address.line1}, ${order.delivery_address.area}`,
      },
      items: order.items.map((i) => ({ name: i.name, qty: i.qty })),
      ready: !!order.ready_at,
      callback_url: `${config.fleet.publicBaseUrl}/api/driver/webhook`,
    });

    if (status === 409 || data.code === 'NO_DRIVER_AVAILABLE') throw new NoDriverAvailableError(data.message);
    if (status >= 400 || !data.request_id) throw new Error(`Fleet dispatch failed (${status}): ${data.message ?? 'no request_id'}`);

    if (data.status === 'assigned' && data.driver) {
      return { kind: 'assigned', dispatchRef: data.request_id, driver: toDriverInfo(data.driver), etaMinutes: data.eta_minutes };
    }
    return { kind: 'searching', dispatchRef: data.request_id };
  }

  async getDriverLocation(driver: Driver) {
    if (!driver.external_id) return null;
    const { status, data } = await this.call<{ lat: number; lng: number; recorded_at: string }>(
      'GET',
      `/v1/drivers/${encodeURIComponent(driver.external_id)}/location`,
    );
    if (status !== 200) return null;
    return { lat: data.lat, lng: data.lng, at: new Date(data.recorded_at) };
  }

  async orderReady(order: Order) {
    if (!order.dispatch_ref) return;
    await this.call('POST', `/v1/dispatch/requests/${encodeURIComponent(order.dispatch_ref)}/ready`);
  }

  async cancelAssignment(order: Order) {
    if (!order.dispatch_ref) return;
    await this.call('DELETE', `/v1/dispatch/requests/${encodeURIComponent(order.dispatch_ref)}`);
  }

  async resume(_order: Order, _store: Store) {
    // The fleet keeps working the job while we're down and retries webhooks, so
    // there's nothing to re-attach. TODO(Q3/Q6): if the fleet does NOT retry
    // webhooks, fetch GET /v1/dispatch/requests/:id here and replay any status
    // we missed.
  }
}

function toDriverInfo(d: { id: string; name: string; phone: string; vehicle: string; lat?: number; lng?: number }): DriverInfo {
  return { external_id: d.id, name: d.name, phone: d.phone, vehicle: d.vehicle, lat: d.lat, lng: d.lng };
}

/** Verifies an incoming fleet webhook (see Q6). Rejects stale timestamps to stop replays. */
export function verifyFleetSignature(rawBody: Buffer, timestamp: string | undefined, signature: string | undefined, secret = config.fleet.webhookSecret, now = Date.now()): boolean {
  if (!secret || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts * 1000) > 5 * 60_000) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
