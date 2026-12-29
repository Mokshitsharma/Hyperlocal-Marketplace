import express, { Router } from 'express';
import { z } from 'zod';
import { isUuid } from '../db/queries.js';
import { verifyFleetSignature } from '../services/dispatch/fleet.js';
import { dispatchEvents, OrderError } from '../services/orders.js';

/**
 * Webhook from the delivery fleet's driver system (see services/dispatch/fleet.ts, Q6).
 * Signed with HMAC-SHA256; the raw body is needed to verify, so this router
 * parses JSON itself and must be mounted before express.json().
 *
 * Event names and payload shape are ASSUMED until the fleet provider confirms them.
 */
export const driverRouter = Router();

const driver = z.object({
  id: z.string(),
  name: z.string(),
  phone: z.string(),
  vehicle: z.string(),
  lat: z.number().optional(),
  lng: z.number().optional(),
});

const event = z.discriminatedUnion('event', [
  z.object({ event: z.literal('driver.assigned'), order_id: z.string(), request_id: z.string(), driver, eta_minutes: z.number().optional() }),
  z.object({ event: z.literal('driver.rejected'), order_id: z.string(), request_id: z.string(), reason: z.string().default('declined') }),
  z.object({ event: z.literal('driver.offline'), order_id: z.string(), reason: z.string().default('offline') }),
  z.object({ event: z.literal('driver.location'), order_id: z.string(), lat: z.number(), lng: z.number() }),
  z.object({ event: z.enum(['order.picked_up', 'order.on_the_way', 'order.delivered']), order_id: z.string() }),
]);

driverRouter.post('/webhook', express.raw({ type: '*/*', limit: '100kb' }), async (req, res) => {
  const raw = req.body as Buffer;
  if (!verifyFleetSignature(raw, req.header('x-fleet-timestamp'), req.header('x-fleet-signature'))) {
    throw new OrderError('Bad signature', 401);
  }
  const e = event.parse(JSON.parse(raw.toString('utf8')));
  if (!isUuid(e.order_id)) throw new OrderError('Unknown order', 404);

  switch (e.event) {
    case 'driver.assigned':
      await dispatchEvents.driverAssigned(e.order_id, e.request_id, {
        external_id: e.driver.id,
        name: e.driver.name,
        phone: e.driver.phone,
        vehicle: e.driver.vehicle,
        lat: e.driver.lat,
        lng: e.driver.lng,
      }, e.eta_minutes);
      break;
    case 'driver.rejected':
      await dispatchEvents.driverRejected(e.order_id, e.request_id, e.reason);
      break;
    case 'driver.offline':
      await dispatchEvents.driverOffline(e.order_id, e.reason);
      break;
    case 'driver.location':
      await dispatchEvents.location(e.order_id, e.lat, e.lng);
      break;
    default:
      await dispatchEvents.status(e.order_id, e.event.slice('order.'.length) as 'picked_up' | 'on_the_way' | 'delivered');
  }
  res.json({ ok: true });
});
