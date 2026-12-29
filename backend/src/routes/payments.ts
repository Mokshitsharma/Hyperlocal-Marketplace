import express, { Router } from 'express';
import { handlePaymentWebhook } from '../services/checkout.js';
import { OrderError } from '../services/orders.js';
import { services } from '../services/registry.js';

/**
 * Razorpay webhook. In the Razorpay dashboard, point a webhook at
 * {PUBLIC_BASE_URL}/api/payments/webhook with events payment.captured,
 * payment.failed, refund.processed, refund.failed, and put its secret in
 * RAZORPAY_WEBHOOK_SECRET. Mount before express.json(): verification needs the
 * raw body.
 */
export const paymentsRouter = Router();

paymentsRouter.post('/webhook', express.raw({ type: '*/*', limit: '200kb' }), async (req, res) => {
  const raw = req.body as Buffer;
  if (!services().payments.verifyWebhook(raw, req.header('x-razorpay-signature'))) throw new OrderError('Bad signature', 401);
  await handlePaymentWebhook(JSON.parse(raw.toString('utf8')));
  res.json({ ok: true });
});
