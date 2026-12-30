import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSequence,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { DeliveryAddress, OrderItem } from '../domain/types.js';

// Money columns are whole rupees (integer). Razorpay amounts are converted to
// paise at the gateway boundary (services/payments.ts).

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const stores = pgTable('stores', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  address: text('address').notNull(),
  area: text('area').notNull(),
  geo_lat: doublePrecision('geo_lat').notNull(),
  geo_lng: doublePrecision('geo_lng').notNull(),
  category: text('category').notNull(),
  verified_status: text('verified_status', { enum: ['pending', 'verified', 'suspended'] }).notNull().default('pending'),
  owner_contact: text('owner_contact').notNull().unique(),
  bank_details: text('bank_details'),
  commission_rate: doublePrecision('commission_rate').notNull().default(0.1),
  is_open: boolean('is_open').notNull().default(true),
});

export const products = pgTable(
  'products',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    store_id: uuid('store_id').notNull().references(() => stores.id),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    image_urls: text('image_urls').array().notNull().default(sql`'{}'::text[]`),
    price: integer('price').notNull(),
    mrp: integer('mrp'),
    unit: text('unit').notNull().default('1 pc'),
    stock_qty: integer('stock_qty').notNull().default(0),
    category: text('category').notNull(),
    is_active: boolean('is_active').notNull().default(true),
    created_at: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('products_store_idx').on(t.store_id), check('products_stock_nonneg', sql`${t.stock_qty} >= 0`)],
);

export const customers = pgTable('customers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().default(''),
  phone: text('phone').notNull().unique(),
});

export const addresses = pgTable(
  'addresses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customer_id: uuid('customer_id').notNull().references(() => customers.id),
    label: text('label').notNull(),
    line1: text('line1').notNull(),
    area: text('area').notNull(),
    geo_lat: doublePrecision('geo_lat').notNull(),
    geo_lng: doublePrecision('geo_lng').notNull(),
  },
  (t) => [index('addresses_customer_idx').on(t.customer_id)],
);

/** Riders. Rows are mirrored from the delivery fleet (external_id) or seeded for demo mode. */
export const drivers = pgTable('drivers', {
  id: uuid('id').primaryKey().defaultRandom(),
  external_id: text('external_id').unique(),
  name: text('name').notNull(),
  phone: text('phone').notNull(),
  vehicle: text('vehicle').notNull(),
  geo_lat: doublePrecision('geo_lat').notNull(),
  geo_lng: doublePrecision('geo_lng').notNull(),
  location_updated_at: ts('location_updated_at'),
  current_order_type: text('current_order_type', { enum: ['logistics', 'marketplace', 'idle'] }).notNull().default('idle'),
  /** May log in to the rider app (DISPATCH_MODE=riders). */
  app_access: boolean('app_access').notNull().default(false),
  is_online: boolean('is_online').notNull().default(false),
});

export const ORDER_STATUS_VALUES = ['placed', 'store_confirmed', 'picked_up', 'on_the_way', 'delivered', 'cancelled'] as const;
export const DISPATCH_STATUS_VALUES = ['not_started', 'searching', 'assigned', 'escalated'] as const;
export const PAYMENT_STATUS_VALUES = ['pending', 'paid', 'refund_pending', 'refunded'] as const;

/** Human-facing order codes (ML1001, ML1002, …) without COUNT(*) races. */
export const orderCodeSeq = pgSequence('order_code_seq', { startWith: 1001 });

const inList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull().unique(),
    customer_id: uuid('customer_id').notNull().references(() => customers.id),
    store_id: uuid('store_id').notNull().references(() => stores.id),
    items: jsonb('items').$type<OrderItem[]>().notNull(),
    subtotal: integer('subtotal').notNull(),
    delivery_fee: integer('delivery_fee').notNull(),
    platform_fee: integer('platform_fee').notNull(),
    total: integer('total').notNull(),
    status: text('status', { enum: ORDER_STATUS_VALUES }).notNull(),

    payment_method: text('payment_method', { enum: ['upi', 'card', 'cod'] }).notNull(),
    payment_status: text('payment_status', { enum: PAYMENT_STATUS_VALUES }).notNull(),
    /** Gateway payment id (Razorpay pay_…) once captured. */
    payment_ref: text('payment_ref'),
    /** Rupees actually captured; payouts are computed from this, not from `total`. */
    amount_captured: integer('amount_captured').notNull().default(0),
    refund_ref: text('refund_ref'),

    driver_id: uuid('driver_id').references(() => drivers.id),
    dispatch_status: text('dispatch_status', { enum: DISPATCH_STATUS_VALUES }).notNull().default('not_started'),
    dispatch_attempts: integer('dispatch_attempts').notNull().default(0),
    /** The fleet's id for the current rider request. */
    dispatch_ref: text('dispatch_ref'),
    dispatch_deadline: ts('dispatch_deadline'),

    delivery_address: jsonb('delivery_address').$type<DeliveryAddress>().notNull(),
    eta: ts('eta'),
    placed_at: ts('placed_at').notNull(),
    store_respond_by: ts('store_respond_by').notNull(),
    store_confirmed_at: ts('store_confirmed_at'),
    ready_at: ts('ready_at'),
    picked_up_at: ts('picked_up_at'),
    on_the_way_at: ts('on_the_way_at'),
    delivered_at: ts('delivered_at'),
    cancelled_at: ts('cancelled_at'),
    cancel_reason: text('cancel_reason'),
    /** Bumped on every status change; drives restart recovery and the stuck-order watchdog. */
    last_status_update_at: ts('last_status_update_at').notNull(),

    /** Set when an order needs a human (stuck, rider offline mid-delivery, …). */
    needs_review: boolean('needs_review').notNull().default(false),
    review_reason: text('review_reason'),
  },
  (t) => [
    index('orders_customer_idx').on(t.customer_id),
    index('orders_store_idx').on(t.store_id),
    index('orders_status_idx').on(t.status),
    check('orders_status_valid', sql`${t.status} in (${inList(ORDER_STATUS_VALUES)})`),
    check('orders_payment_status_valid', sql`${t.payment_status} in (${inList(PAYMENT_STATUS_VALUES)})`),
    check('orders_dispatch_status_valid', sql`${t.dispatch_status} in (${inList(DISPATCH_STATUS_VALUES)})`),
  ],
);

/**
 * A checkout holds reserved stock while the customer pays. It becomes an order
 * only once payment is confirmed, so stores never see unpaid orders and the
 * order state machine starts at `placed` exactly as before.
 */
export const checkouts = pgTable(
  'checkouts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customer_id: uuid('customer_id').notNull().references(() => customers.id),
    store_id: uuid('store_id').notNull().references(() => stores.id),
    items: jsonb('items').$type<OrderItem[]>().notNull(),
    subtotal: integer('subtotal').notNull(),
    delivery_fee: integer('delivery_fee').notNull(),
    platform_fee: integer('platform_fee').notNull(),
    total: integer('total').notNull(),
    payment_method: text('payment_method', { enum: ['upi', 'card', 'cod'] }).notNull(),
    delivery_address: jsonb('delivery_address').$type<DeliveryAddress>().notNull(),
    status: text('status', { enum: ['awaiting_payment', 'completed', 'failed', 'expired', 'abandoned'] }).notNull(),
    gateway_order_id: text('gateway_order_id'),
    failure_reason: text('failure_reason'),
    order_id: uuid('order_id').references(() => orders.id),
    created_at: ts('created_at').notNull().defaultNow(),
    expires_at: ts('expires_at').notNull(),
  },
  (t) => [uniqueIndex('checkouts_gateway_order_idx').on(t.gateway_order_id), index('checkouts_status_idx').on(t.status)],
);

/** Payment ledger: one row per capture/refund reported by the gateway. */
export const paymentEvents = pgTable('payment_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  order_id: uuid('order_id').references(() => orders.id),
  checkout_id: uuid('checkout_id').references(() => checkouts.id),
  provider: text('provider').notNull(),
  kind: text('kind', { enum: ['captured', 'failed', 'refund_requested', 'refunded'] }).notNull(),
  provider_ref: text('provider_ref'),
  amount: integer('amount').notNull(),
  created_at: ts('created_at').notNull().defaultNow(),
});

export const otpCodes = pgTable(
  'otp_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    phone: text('phone').notNull(),
    code_hash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    created_at: ts('created_at').notNull().defaultNow(),
    expires_at: ts('expires_at').notNull(),
    consumed_at: ts('consumed_at'),
  },
  (t) => [index('otp_phone_idx').on(t.phone, t.created_at)],
);
