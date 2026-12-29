import { config } from '../config.js';
import type { Order } from '../domain/types.js';
import { publishNotice, type Notice } from './realtime.js';

// Where people hear about problems. Store and customer get an in-app notice over
// the socket. Ops gets a log line plus an optional chat webhook (OPS_WEBHOOK_URL,
// Slack/Discord-style `{ text }`).
// TODO(push): add FCM push so customers hear about escalations with the app closed.

export async function notifyStore(order: Order, kind: Notice['kind'], message: string) {
  publishNotice(`store:${order.store_id}`, { order_id: order.id, kind, message });
}

export async function notifyCustomer(order: Order, kind: Notice['kind'], message: string) {
  publishNotice(`customer:${order.customer_id}`, { order_id: order.id, kind, message });
  publishNotice(`order:${order.id}`, { order_id: order.id, kind, message });
}

export async function notifyOps(order: Pick<Order, 'id' | 'code'>, message: string) {
  console.warn(`[ops] ${order.code}: ${message}`);
  const url = process.env.OPS_WEBHOOK_URL;
  if (!url) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `Local Marketplace ${config.isProduction ? '' : '(non-prod) '}${order.code}: ${message}` }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (e) {
    console.error('[ops] webhook failed', e);
  }
}
