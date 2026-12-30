import { and, eq } from 'drizzle-orm';
import { config } from '../../config.js';
import { db, schema } from '../../db/index.js';
import type { Driver, Order, Store } from '../../domain/types.js';
import { distanceKm } from '../geo.js';
import { NoDriverAvailableError, type AssignResult, type DispatchService } from './types.js';

/**
 * DISPATCH_MODE=riders: our own riders, working in the rider app (/rider in the customer app).
 *
 * A confirmed order becomes an open job. Every online rider nearby sees it, and the first one to
 * accept gets it (services/orders.ts, riderAccept). Nobody nearby means NoDriverAvailableError, so
 * retries and escalation work exactly as they do with an outside fleet.
 */
export class RiderAppDispatchService implements DispatchService {
  readonly name = 'riders';

  async assignDriver(order: Order, store: Store): Promise<AssignResult> {
    const online = await db.select().from(schema.drivers).where(and(eq(schema.drivers.app_access, true), eq(schema.drivers.is_online, true)));
    if (!online.some((r) => r.current_order_type === 'idle' && isNear(r, store))) throw new NoDriverAvailableError('No rider is online near this shop');
    return { kind: 'searching', dispatchRef: `rider-${order.id}-${order.dispatch_attempts + 1}` };
  }

  // The rider app reads and writes our own database, so there is nobody outside to inform.
  async getDriverLocation(driver: Driver) {
    return driver.location_updated_at ? { lat: driver.geo_lat, lng: driver.geo_lng, at: driver.location_updated_at } : null;
  }
  async orderReady() {}
  async cancelAssignment() {}
  async resume() {}
}

export const isNear = (rider: Pick<Driver, 'geo_lat' | 'geo_lng'>, store: Pick<Store, 'geo_lat' | 'geo_lng'>) =>
  distanceKm(rider.geo_lat, rider.geo_lng, store.geo_lat, store.geo_lng) <= config.riderRadiusKm;
