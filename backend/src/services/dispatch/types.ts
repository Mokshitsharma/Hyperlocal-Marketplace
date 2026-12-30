import type { Driver, Order, Store } from '../../domain/types.js';

/** A rider as described by the dispatch provider. */
export interface DriverInfo {
  external_id: string;
  name: string;
  phone: string;
  vehicle: string;
  lat?: number;
  lng?: number;
}

export type AssignResult =
  /** Rider accepted synchronously. */
  | { kind: 'assigned'; dispatchRef: string; driver: DriverInfo; etaMinutes?: number }
  /** Request accepted; the rider will be confirmed later via DispatchEvents.driverAssigned. */
  | { kind: 'searching'; dispatchRef: string };

/** The fleet has nobody to send right now. The order service retries, then escalates. */
export class NoDriverAvailableError extends Error {
  constructor(message = 'No rider available') {
    super(message);
    this.name = 'NoDriverAvailableError';
  }
}

/**
 * The seam to a rider fleet. Three implementations:
 *   - RiderAppDispatchService (DISPATCH_MODE=riders: our own riders with the rider app)
 *   - FleetDispatchService    (production: the delivery fleet's driver system over HTTP + webhooks)
 *   - SimulatedDispatchService (DEMO_MODE only: fake riders moving on a straight line)
 *
 * Every rider-side event, from either implementation, flows back through
 * DispatchEvents, so the order-handling code path is the same in demo and live.
 */
export interface DispatchService {
  readonly name: string;

  /**
   * Ask the fleet for a rider for a marketplace order. Called only after the
   * store confirms. Must send order_type = 'marketplace' so the fleet can prioritise
   * it against core logistics jobs. Throws NoDriverAvailableError when nobody
   * can take it.
   */
  assignDriver(order: Order, store: Store): Promise<AssignResult>;

  /** Latest known position of a rider (used when locations are polled, not pushed). */
  getDriverLocation(driver: Driver): Promise<{ lat: number; lng: number; at: Date } | null>;

  /** The store has packed the order; the rider may collect it. */
  orderReady(order: Order): Promise<void>;

  /** Withdraw the rider request (order cancelled, or re-requesting after a timeout). */
  cancelAssignment(order: Order): Promise<void>;

  /** Re-attach to an in-flight order after a server restart. */
  resume(order: Order, store: Store): Promise<void>;
}

/** Callbacks from the fleet into the order service. */
export interface DispatchEvents {
  driverAssigned(orderId: string, dispatchRef: string, driver: DriverInfo, etaMinutes?: number): Promise<void>;
  /** The offered rider declined, or the provider gave up on this request. */
  driverRejected(orderId: string, dispatchRef: string, reason: string): Promise<void>;
  /** The assigned rider dropped off the network / went off shift. */
  driverOffline(orderId: string, reason: string): Promise<void>;
  status(orderId: string, status: 'picked_up' | 'on_the_way' | 'delivered'): Promise<void>;
  location(orderId: string, lat: number, lng: number): Promise<void>;
}
