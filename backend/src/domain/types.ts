// Shared domain contract. Row types come from the Drizzle schema; frontends
// mirror these shapes in their own api types (dates arrive as ISO strings).

import type { InferSelectModel } from 'drizzle-orm';
import type { addresses, customers, drivers, orders, products, stores } from '../db/schema.js';

export const ORDER_STATUSES = ['placed', 'store_confirmed', 'picked_up', 'on_the_way', 'delivered', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export type Role = 'customer' | 'store' | 'rider';

export interface OrderItem {
  product_id: string;
  name: string;
  qty: number;
  price: number;
}

export interface DeliveryAddress {
  id: string;
  label: string;
  line1: string;
  area: string;
  geo_lat: number;
  geo_lng: number;
}

export type Store = InferSelectModel<typeof stores>;
export type Product = InferSelectModel<typeof products>;
export type Address = InferSelectModel<typeof addresses>;
export type Customer = InferSelectModel<typeof customers> & { saved_addresses: Address[] };
export type Driver = InferSelectModel<typeof drivers>;
export type Order = InferSelectModel<typeof orders>;
