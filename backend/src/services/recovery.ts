import { eq, inArray, notInArray } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { getStore } from '../db/queries.js';
import { IN_FLIGHT } from '../domain/orderStateMachine.js';
import type { Order } from '../domain/types.js';
import { notifyOps } from './notify.js';
import { publishOrder } from './realtime.js';
import { services } from './registry.js';
import { startDispatch } from './orders.js';

/**
 * Restart recovery and the stuck-order watchdog.
 *
 * An in-flight order (store_confirmed / picked_up / on_the_way) is "stuck" when
 * nothing has changed for STUCK_FACTOR × the expected delivery time, measured
 * from `last_status_update_at`. Stuck orders are flagged `needs_review` (with a
 * reason) and ops is alerted; they are never left silently frozen.
 *
 * On startup, orders that are NOT stuck are re-attached:
 *   - no rider yet  → the rider request is re-sent
 *   - rider working → dispatch.resume() (the simulator continues the ride from
 *                     the rider's last saved position; the fleet keeps working the
 *                     job itself and keeps sending webhooks)
 */

export interface RecoveryReport {
  at: string;
  scanned: number;
  resumed: string[];
  redispatched: string[];
  flagged: string[];
}

let lastStartupReport: RecoveryReport | null = null;
export const getStartupReport = () => lastStartupReport;

/** Expected end-to-end delivery time in ms (demo mode runs DEMO_SPEED× faster). */
export function expectedDeliveryMs() {
  const ms = config.deliverySlaMinutes * 60_000;
  return config.demoMode ? ms / config.demoSpeed : ms;
}

export function stuckThresholdMs() {
  return config.stuckFactor * expectedDeliveryMs();
}

export function isStuck(order: Pick<Order, 'last_status_update_at'>, now = new Date()) {
  return now.getTime() - order.last_status_update_at.getTime() > stuckThresholdMs();
}

async function flag(order: Order, now: Date) {
  const idleMin = Math.round((now.getTime() - order.last_status_update_at.getTime()) / 60_000);
  const reason = `No progress for ${idleMin} min while ${order.status.replace(/_/g, ' ')} (limit ${Math.round(stuckThresholdMs() / 60_000)} min)`;
  const [updated] = await db
    .update(schema.orders)
    .set({ needs_review: true, review_reason: reason })
    .where(eq(schema.orders.id, order.id))
    .returning();
  publishOrder(updated);
  await notifyOps(updated, `flagged for review: ${reason}`);
}

async function inFlight() {
  return db.select().from(schema.orders).where(inArray(schema.orders.status, IN_FLIGHT));
}

/** Run once at startup, before the sweepers start. */
export async function recoverInFlightOrders(now = new Date(), log = console): Promise<RecoveryReport> {
  const orders = await inFlight();
  const report: RecoveryReport = { at: now.toISOString(), scanned: orders.length, resumed: [], redispatched: [], flagged: [] };

  // Demo riders marked busy by the previous process but not on a live order are free again.
  if (config.demoMode) {
    const busy = orders.map((o) => o.driver_id).filter((d): d is string => !!d);
    await db
      .update(schema.drivers)
      .set({ current_order_type: 'idle' })
      .where(busy.length ? notInArray(schema.drivers.id, busy) : undefined);
  }

  for (const o of orders) {
    try {
      if (o.needs_review) continue; // already with a human
      if (isStuck(o, now)) {
        await flag(o, now);
        report.flagged.push(o.code);
        continue;
      }
      if (o.status === 'store_confirmed' && !o.driver_id) {
        await startDispatch(o);
        report.redispatched.push(o.code);
        continue;
      }
      const store = await getStore(o.store_id);
      if (store) await services().dispatch.resume(o, store);
      report.resumed.push(o.code);
    } catch (e) {
      log.error(`[recovery] ${o.code} could not be recovered`, e);
      await flag(o, now).catch(() => {});
      report.flagged.push(o.code);
    }
  }

  if (report.flagged.length || report.resumed.length || report.redispatched.length) {
    log.warn(
      `[recovery] ${report.scanned} in-flight order(s) after restart: ` +
        `resumed [${report.resumed.join(', ')}], re-dispatched [${report.redispatched.join(', ')}], ` +
        `flagged for review [${report.flagged.join(', ')}]`,
    );
  }
  lastStartupReport = report;
  return report;
}

/** Periodic check: flag anything that has gone quiet, even without a restart. */
export async function watchdog(now = new Date()) {
  const flagged: string[] = [];
  for (const o of await inFlight()) {
    if (!o.needs_review && isStuck(o, now)) {
      await flag(o, now);
      flagged.push(o.code);
    }
  }
  return flagged;
}
