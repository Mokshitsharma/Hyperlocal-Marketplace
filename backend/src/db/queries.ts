import { eq } from 'drizzle-orm';
import type { Driver, Order, Product, Store } from '../domain/types.js';
import { db, schema, type DB } from './index.js';

export async function getStore(id: string, x: DB = db): Promise<Store | undefined> {
  const [r] = await x.select().from(schema.stores).where(eq(schema.stores.id, id));
  return r;
}

export async function getProduct(id: string, x: DB = db): Promise<Product | undefined> {
  const [r] = await x.select().from(schema.products).where(eq(schema.products.id, id));
  return r;
}

export async function getOrder(id: string, x: DB = db): Promise<Order | undefined> {
  const [r] = await x.select().from(schema.orders).where(eq(schema.orders.id, id));
  return r;
}

export async function getDriver(id: string, x: DB = db): Promise<Driver | undefined> {
  const [r] = await x.select().from(schema.drivers).where(eq(schema.drivers.id, id));
  return r;
}

/** Postgres rejects non-UUID strings for uuid columns; check route params first. */
export const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
