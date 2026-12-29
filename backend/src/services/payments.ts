import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

// Amounts cross this boundary in RUPEES; Razorpay wants PAISE.
const paise = (rupees: number) => Math.round(rupees * 100);

export class PaymentError extends Error {
  constructor(message: string, public readonly retryable = false) {
    super(message);
    this.name = 'PaymentError';
  }
}

/** What the customer app needs to open the payment sheet. */
export type ClientPayment =
  | { provider: 'razorpay'; key_id: string; gateway_order_id: string; amount_paise: number; currency: 'INR' }
  | { provider: 'demo'; gateway_order_id: string };

export interface PaymentGateway {
  readonly provider: 'razorpay' | 'demo';
  /** Create the gateway-side order the customer will pay against. */
  createPaymentOrder(input: { checkoutId: string; amount: number; receipt: string }): Promise<ClientPayment>;
  /**
   * Verify the payment the client reports for `gatewayOrderId`, capture it if it
   * is only authorised, and return what was actually captured (rupees).
   * Throws PaymentError when the payment is not valid for this order.
   */
  verifyAndCapture(input: { gatewayOrderId: string; paymentId: string; signature: string; amount: number }): Promise<{ paymentId: string; amountCaptured: number }>;
  /** Refund (full or partial). `status` is 'processed' when the money has moved. */
  refund(input: { paymentId: string; amount: number; reason: string }): Promise<{ refundId: string; status: 'pending' | 'processed' }>;
  /** Checks a webhook's signature header against the raw request body. */
  verifyWebhook(rawBody: Buffer, signature: string | undefined): boolean;
}

// ---------------------------------------------------------------------------

/** PAYMENTS_DEMO_MODE: every payment succeeds, nothing is charged. */
export class DemoPaymentGateway implements PaymentGateway {
  readonly provider = 'demo' as const;

  async createPaymentOrder() {
    return { provider: 'demo' as const, gateway_order_id: `demo_order_${randomBytes(6).toString('hex')}` };
  }
  async verifyAndCapture({ amount }: { amount: number }) {
    return { paymentId: `demo_pay_${randomBytes(6).toString('hex')}`, amountCaptured: amount };
  }
  async refund({ paymentId, amount }: { paymentId: string; amount: number }) {
    console.log(`[payments] demo refund ₹${amount} for ${paymentId}`);
    return { refundId: `demo_rfnd_${randomBytes(6).toString('hex')}`, status: 'processed' as const };
  }
  verifyWebhook() {
    return false; // demo mode never receives gateway webhooks
  }
}

// ---------------------------------------------------------------------------

interface RazorpayPayment {
  id: string;
  order_id: string;
  amount: number; // paise
  currency: string;
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';
  error_description?: string;
}

/**
 * Razorpay Orders API + Standard Checkout.
 *   1. createPaymentOrder → POST /v1/orders (amount in paise)
 *   2. Customer pays in Razorpay Checkout; the app posts back
 *      razorpay_payment_id / razorpay_order_id / razorpay_signature
 *   3. verifyAndCapture checks HMAC_SHA256(order_id|payment_id, key_secret),
 *      re-fetches the payment server-side, and captures it if only authorised
 *   4. Webhooks (payment.captured, refund.processed, …) are verified with
 *      HMAC_SHA256(rawBody, webhook_secret)
 */
export class RazorpayGateway implements PaymentGateway {
  readonly provider = 'razorpay' as const;

  constructor(
    private readonly keyId = config.razorpay.keyId,
    private readonly keySecret = config.razorpay.keySecret,
    private readonly webhookSecret = config.razorpay.webhookSecret,
    private readonly http: typeof fetch = fetch,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.http(`https://api.razorpay.com/v1${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: { description?: string } };
    if (!res.ok) {
      throw new PaymentError(data.error?.description ?? `Razorpay ${method} ${path} failed (${res.status})`, res.status >= 500);
    }
    return data;
  }

  async createPaymentOrder({ checkoutId, amount, receipt }: { checkoutId: string; amount: number; receipt: string }): Promise<ClientPayment> {
    const order = await this.call<{ id: string; amount: number }>('POST', '/orders', {
      amount: paise(amount),
      currency: 'INR',
      receipt,
      notes: { checkout_id: checkoutId },
    });
    return { provider: 'razorpay', key_id: this.keyId, gateway_order_id: order.id, amount_paise: order.amount, currency: 'INR' };
  }

  async verifyAndCapture({ gatewayOrderId, paymentId, signature, amount }: { gatewayOrderId: string; paymentId: string; signature: string; amount: number }) {
    if (!verifyCheckoutSignature(gatewayOrderId, paymentId, signature, this.keySecret)) {
      throw new PaymentError('Payment signature did not verify');
    }
    let payment = await this.call<RazorpayPayment>('GET', `/payments/${encodeURIComponent(paymentId)}`);
    if (payment.order_id !== gatewayOrderId) throw new PaymentError('Payment belongs to a different order');
    if (payment.amount !== paise(amount)) throw new PaymentError('Payment amount does not match the order');
    if (payment.status === 'authorized') {
      payment = await this.call<RazorpayPayment>('POST', `/payments/${encodeURIComponent(paymentId)}/capture`, {
        amount: payment.amount,
        currency: payment.currency,
      });
    }
    if (payment.status !== 'captured') {
      throw new PaymentError(payment.error_description ?? `Payment is ${payment.status}, not captured`);
    }
    return { paymentId: payment.id, amountCaptured: payment.amount / 100 };
  }

  async refund({ paymentId, amount, reason }: { paymentId: string; amount: number; reason: string }) {
    const r = await this.call<{ id: string; status: 'pending' | 'processed' | 'failed' }>(
      'POST',
      `/payments/${encodeURIComponent(paymentId)}/refund`,
      { amount: paise(amount), notes: { reason: reason.slice(0, 250) } },
    );
    if (r.status === 'failed') throw new PaymentError('Razorpay reported the refund as failed');
    return { refundId: r.id, status: r.status };
  }

  verifyWebhook(rawBody: Buffer, signature: string | undefined) {
    if (!this.webhookSecret || !signature) return false;
    return safeEqualHex(createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex'), signature);
  }
}

export function verifyCheckoutSignature(gatewayOrderId: string, paymentId: string, signature: string, keySecret: string) {
  const expected = createHmac('sha256', keySecret).update(`${gatewayOrderId}|${paymentId}`).digest('hex');
  return safeEqualHex(expected, signature);
}

function safeEqualHex(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function paymentMethods() {
  return [
    { id: 'upi' as const, label: 'UPI', hint: 'GPay, PhonePe, Paytm' },
    { id: 'card' as const, label: 'Card', hint: 'Debit or credit' },
    { id: 'cod' as const, label: 'Cash on delivery', hint: 'Pay the rider' },
  ];
}
