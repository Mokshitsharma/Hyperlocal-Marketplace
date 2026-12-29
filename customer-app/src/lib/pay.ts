import { api, type CheckoutResult, type Order } from './api';

interface RazorpaySuccess {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

interface RazorpayInstance {
  open(): void;
  on(event: 'payment.failed', cb: (r: { error: { description?: string } }) => void): void;
}

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => RazorpayInstance;
  }
}

function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Couldn’t load the payment page. Check your connection and try again.'));
    document.head.appendChild(s);
  });
}

export class PaymentCancelled extends Error {}

/**
 * Takes a checkout that needs payment through to a placed order.
 * Resolves with the order; rejects with PaymentCancelled if the customer closes
 * the sheet (their reserved stock is released), or an Error if payment fails.
 */
export async function payForCheckout(
  result: Extract<CheckoutResult, { kind: 'payment' }>,
  prefill: { name?: string; contact?: string },
  onAttemptFailed: (message: string) => void,
): Promise<Order> {
  const confirm = (body: Partial<RazorpaySuccess>) =>
    api<{ order: Order }>(`/checkout/${result.checkout_id}/confirm`, { body }).then((r) => r.order);

  if (result.payment.provider === 'demo') return confirm({});

  const p = result.payment;
  await loadRazorpay();
  return new Promise<Order>((resolve, reject) => {
    const rzp = new window.Razorpay!({
      key: p.key_id,
      order_id: p.gateway_order_id,
      amount: p.amount_paise,
      currency: p.currency,
      name: 'Local Marketplace',
      description: 'Order from a local shop',
      prefill: { name: prefill.name, contact: prefill.contact ? `+91${prefill.contact}` : undefined },
      theme: { color: '#1E2656' },
      handler: (r: RazorpaySuccess) => confirm(r).then(resolve, reject),
      modal: {
        // Closing the sheet without paying: give the stock back.
        ondismiss: () => {
          void api(`/checkout/${result.checkout_id}/abandon`, { method: 'POST' }).catch(() => {});
          reject(new PaymentCancelled('Payment cancelled. Nothing was charged.'));
        },
      },
    });
    // A failed attempt keeps the sheet open so the customer can retry another method.
    rzp.on('payment.failed', (r) => onAttemptFailed(r.error.description ?? 'Payment failed. Try another method.'));
    rzp.open();
  });
}
