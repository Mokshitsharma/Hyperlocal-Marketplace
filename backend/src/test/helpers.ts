import { and, eq } from 'drizzle-orm';
import { connect, db, migrate, schema } from '../db/index.js';
import type { Driver, Order, Store } from '../domain/types.js';
import { seed } from '../seed.js';
import { createCheckout, type CheckoutInput } from '../services/checkout.js';
import { NoDriverAvailableError, type AssignResult, type DispatchService, type DriverInfo } from '../services/dispatch/types.js';
import { dispatchEvents } from '../services/orders.js';
import type { OtpService } from '../services/otp.js';
import type { PaymentGateway } from '../services/payments.js';
import { initServices } from '../services/registry.js';

let connected = false;

/** One in-memory Postgres per test file; each test starts from freshly seeded data. */
export async function freshDb() {
  if (!connected) {
    await connect('pglite:memory');
    await migrate('pglite:memory');
    connected = true;
  }
  await seed();
}

export async function services(overrides: { dispatch?: DispatchService; payments?: PaymentGateway; otp?: OtpService } = {}) {
  return initServices(dispatchEvents, overrides);
}

export const RIDER: DriverInfo = { external_id: 'mv-77', name: 'Test Rider', phone: '9111000099', vehicle: 'Bike', lat: 22.72, lng: 75.86 };

/** Scriptable stand-in for the fleet dispatch API. */
export class FakeDispatch implements DispatchService {
  readonly name = 'fake';
  mode: 'assign' | 'search' | 'none' = 'assign';
  requests: string[] = [];
  cancelled: string[] = [];
  resumed: string[] = [];
  ready: string[] = [];
  private n = 0;

  async assignDriver(order: Order, _store: Store): Promise<AssignResult> {
    this.requests.push(order.id);
    const dispatchRef = `req-${++this.n}`;
    if (this.mode === 'none') throw new NoDriverAvailableError();
    if (this.mode === 'search') return { kind: 'searching', dispatchRef };
    return { kind: 'assigned', dispatchRef, driver: RIDER, etaMinutes: 20 };
  }
  async getDriverLocation(d: Driver) {
    return { lat: d.geo_lat, lng: d.geo_lng, at: new Date() };
  }
  async orderReady(o: Order) {
    this.ready.push(o.id);
  }
  async cancelAssignment(o: Order) {
    this.cancelled.push(o.id);
  }
  async resume(o: Order) {
    this.resumed.push(o.id);
  }
}

export async function demoCustomer() {
  const [c] = await db.select().from(schema.customers).where(eq(schema.customers.phone, '9876543210'));
  const [a] = await db.select().from(schema.addresses).where(eq(schema.addresses.customer_id, c.id));
  return { customerId: c.id, addressId: a.id };
}

export async function productNamed(name: string) {
  const [p] = await db.select().from(schema.products).where(eq(schema.products.name, name));
  return p;
}

export async function stock(productId: string) {
  const [p] = await db.select({ q: schema.products.stock_qty }).from(schema.products).where(eq(schema.products.id, productId));
  return p.q;
}

export async function checkoutInput(productName: string, qty: number, payment_method: CheckoutInput['payment_method']) {
  const p = await productNamed(productName);
  const { customerId, addressId } = await demoCustomer();
  return { customerId, input: { store_id: p.store_id, items: [{ product_id: p.id, qty }], address_id: addressId, payment_method }, product: p };
}

/** Places a COD order (no payment step) and returns it. */
export async function placeCodOrder(productName = 'Brass diya set', qty = 1) {
  const { customerId, input } = await checkoutInput(productName, qty, 'cod');
  const r = await createCheckout(customerId, input);
  if (r.kind !== 'order') throw new Error('expected an order');
  return r.order;
}

export async function reload(id: string) {
  const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, id));
  return o;
}

export async function setOrder(id: string, patch: Partial<typeof schema.orders.$inferInsert>) {
  await db.update(schema.orders).set(patch).where(and(eq(schema.orders.id, id)));
  return reload(id);
}

export const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Records outgoing HTTP calls and replies from a routing table. */
export function fakeFetch(routes: Record<string, (body: unknown, url: string) => { status?: number; json: unknown }>) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const key = Object.keys(routes).find((k) => {
      const [m, pattern] = k.split(' ');
      return m === method && url.includes(pattern);
    });
    if (!key) return new Response(JSON.stringify({ error: { description: `no fake for ${method} ${url}` } }), { status: 500 });
    const r = routes[key](body, url);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: fn, calls };
}
