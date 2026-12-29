import { eq } from 'drizzle-orm';
import { config } from '../../config.js';
import { db, schema } from '../../db/index.js';
import type { Driver, Order, Store } from '../../domain/types.js';
import { distanceKm, rideMinutes } from '../geo.js';
import { NoDriverAvailableError, type AssignResult, type DispatchEvents, type DispatchService } from './types.js';

/**
 * DEMO_MODE ONLY. Fake riders from the seeded `drivers` table ride in a straight
 * line at DEMO_SPEED× real time. Everything they do is reported through
 * DispatchEvents, the same path the fleet's webhooks use, and positions are
 * persisted, so a restart can resume a ride from where it stopped.
 */

type Leg = 'to_store' | 'waiting' | 'to_customer';

interface Sim {
  orderId: string;
  driverId: string;
  leg: Leg;
  from: [number, number];
  to: [number, number];
  startedAt: number;
  durationMs: number;
  ready: boolean;
  timer: NodeJS.Timeout;
  busy: boolean;
}

const TICK_MS = 1000;
/** Pause before a simulated rider "accepts" the job. */
const ACCEPT_DELAY_MS = 1500;

export class SimulatedDispatchService implements DispatchService {
  readonly name = 'simulated';
  private sims = new Map<string, Sim>();
  private claimed = new Set<string>();
  private pending = new Map<string, NodeJS.Timeout>();

  constructor(private readonly events: DispatchEvents) {}

  private scaled(minutes: number) {
    return (minutes * 60_000) / config.demoSpeed;
  }

  async assignDriver(order: Order, store: Store): Promise<AssignResult> {
    const idle = (await db.select().from(schema.drivers).where(eq(schema.drivers.current_order_type, 'idle'))).filter(
      (d) => !this.claimed.has(d.id),
    );
    if (!idle.length) throw new NoDriverAvailableError('All demo riders are busy');

    idle.sort(
      (a, b) =>
        distanceKm(a.geo_lat, a.geo_lng, store.geo_lat, store.geo_lng) - distanceKm(b.geo_lat, b.geo_lng, store.geo_lat, store.geo_lng),
    );
    const driver = idle[0];
    this.claimed.add(driver.id);
    const dispatchRef = `sim-${order.id.slice(0, 8)}-${Date.now()}`;

    const toStoreMin = rideMinutes(distanceKm(driver.geo_lat, driver.geo_lng, store.geo_lat, store.geo_lng));
    const toCustomerMin = rideMinutes(
      distanceKm(store.geo_lat, store.geo_lng, order.delivery_address.geo_lat, order.delivery_address.geo_lng),
    );
    const etaMinutes = (toStoreMin + 3 + toCustomerMin) / config.demoSpeed;

    // Asynchronous acceptance, like a real rider tapping "accept".
    this.pending.set(
      order.id,
      setTimeout(async () => {
        this.pending.delete(order.id);
        try {
          await this.events.driverAssigned(order.id, dispatchRef, {
            external_id: driver.external_id ?? driver.id,
            name: driver.name,
            phone: driver.phone,
            vehicle: driver.vehicle,
            lat: driver.geo_lat,
            lng: driver.geo_lng,
          }, etaMinutes);
          this.startLeg(order.id, driver.id, 'to_store', [driver.geo_lat, driver.geo_lng], [store.geo_lat, store.geo_lng], !!order.ready_at);
        } catch (e) {
          console.error('[sim] accept failed', e);
        } finally {
          this.claimed.delete(driver.id);
        }
      }, ACCEPT_DELAY_MS),
    );
    return { kind: 'searching', dispatchRef };
  }

  async getDriverLocation(driver: Driver) {
    return { lat: driver.geo_lat, lng: driver.geo_lng, at: driver.location_updated_at ?? new Date() };
  }

  async orderReady(order: Order) {
    const sim = this.sims.get(order.id);
    if (sim) sim.ready = true;
  }

  async cancelAssignment(order: Order) {
    const p = this.pending.get(order.id);
    if (p) clearTimeout(p);
    this.pending.delete(order.id);
    const sim = this.sims.get(order.id);
    if (sim) this.stop(sim);
  }

  /** Continue a ride after a restart, from the rider's last persisted position. */
  async resume(order: Order, store: Store) {
    if (!order.driver_id || this.sims.has(order.id)) return;
    const [driver] = await db.select().from(schema.drivers).where(eq(schema.drivers.id, order.driver_id));
    if (!driver) return;
    const here: [number, number] = [driver.geo_lat, driver.geo_lng];
    const drop: [number, number] = [order.delivery_address.geo_lat, order.delivery_address.geo_lng];

    if (order.status === 'store_confirmed') {
      this.startLeg(order.id, driver.id, 'to_store', here, [store.geo_lat, store.geo_lng], !!order.ready_at);
    } else if (order.status === 'picked_up' || order.status === 'on_the_way') {
      if (order.status === 'picked_up') await this.events.status(order.id, 'on_the_way');
      this.startLeg(order.id, driver.id, 'to_customer', here, drop, true);
    }
  }

  private startLeg(orderId: string, driverId: string, leg: Leg, from: [number, number], to: [number, number], ready: boolean) {
    const existing = this.sims.get(orderId);
    if (existing) clearInterval(existing.timer);
    const sim: Sim = {
      orderId,
      driverId,
      leg,
      from,
      to,
      startedAt: Date.now(),
      durationMs: this.scaled(rideMinutes(distanceKm(from[0], from[1], to[0], to[1]))),
      ready,
      busy: false,
      timer: setInterval(() => void this.tick(sim), TICK_MS),
    };
    this.sims.set(orderId, sim);
  }

  private async tick(sim: Sim) {
    if (sim.busy) return;
    sim.busy = true;
    try {
      const t = Math.min(1, (Date.now() - sim.startedAt) / sim.durationMs);
      if (sim.leg !== 'waiting') {
        const lat = sim.from[0] + (sim.to[0] - sim.from[0]) * t;
        const lng = sim.from[1] + (sim.to[1] - sim.from[1]) * t;
        await this.events.location(sim.orderId, lat, lng);
      }
      if (t < 1 && sim.leg !== 'waiting') return;

      if (sim.leg === 'to_store') sim.leg = 'waiting';
      if (sim.leg === 'waiting' && !sim.ready) {
        // Source of truth is the order row, so a "ready" that raced the rider's
        // acceptance is never lost.
        const [row] = await db.select({ ready_at: schema.orders.ready_at }).from(schema.orders).where(eq(schema.orders.id, sim.orderId));
        sim.ready = !!row?.ready_at;
      }
      if (sim.leg === 'waiting' && sim.ready) {
        await this.events.status(sim.orderId, 'picked_up');
        await this.events.status(sim.orderId, 'on_the_way');
        const [order] = await db.select().from(schema.orders).where(eq(schema.orders.id, sim.orderId));
        if (!order) return this.stop(sim);
        clearInterval(sim.timer);
        this.startLeg(sim.orderId, sim.driverId, 'to_customer', sim.to, [order.delivery_address.geo_lat, order.delivery_address.geo_lng], true);
      } else if (sim.leg === 'to_customer') {
        this.stop(sim);
        await this.events.status(sim.orderId, 'delivered');
      }
    } catch (e) {
      console.error('[sim] step failed', e);
      this.stop(sim);
    } finally {
      sim.busy = false;
    }
  }

  private stop(sim: Sim) {
    clearInterval(sim.timer);
    if (this.sims.get(sim.orderId) === sim) this.sims.delete(sim.orderId);
  }

  /** Test helper: stop every timer. */
  shutdown() {
    for (const s of this.sims.values()) clearInterval(s.timer);
    for (const p of this.pending.values()) clearTimeout(p);
    this.sims.clear();
    this.pending.clear();
  }
}
