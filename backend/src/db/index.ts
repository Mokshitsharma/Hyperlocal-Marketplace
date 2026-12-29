import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { config } from '../config.js';
import * as schema from './schema.js';

export { schema };
export type DB = PgDatabase<PgQueryResultHKT, typeof schema>;

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));

/** Live binding: import { db } and it points at whatever connect() opened. */
export let db: DB;
let closeFn: () => Promise<void> = async () => {};

/**
 * Opens the database named by `url`:
 *   postgres://…        → node-postgres pool (production and normal dev)
 *   pglite:memory       → in-memory embedded Postgres (tests)
 *   pglite:<dir>        → on-disk embedded Postgres (dev without a Postgres install)
 */
export async function connect(url = config.databaseUrl): Promise<DB> {
  if (!url) throw new Error('DATABASE_URL is not set. See backend/.env.example.');

  if (url.startsWith('pglite:')) {
    const { PGlite } = await import('@electric-sql/pglite');
    const { drizzle } = await import('drizzle-orm/pglite');
    const target = url.slice('pglite:'.length);
    const client = target === 'memory' ? new PGlite() : new PGlite(target);
    db = drizzle(client, { schema }) as unknown as DB;
    closeFn = () => client.close();
  } else {
    const pg = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const pool = new pg.default.Pool({ connectionString: url, max: 10 });
    pool.on('error', (e) => console.error('[db] idle client error', e));
    db = drizzle(pool, { schema }) as unknown as DB;
    closeFn = () => pool.end();
  }
  return db;
}

export async function migrate(url = config.databaseUrl) {
  if (url.startsWith('pglite:')) {
    const { migrate: run } = await import('drizzle-orm/pglite/migrator');
    await run(db as never, { migrationsFolder: MIGRATIONS });
  } else {
    const { migrate: run } = await import('drizzle-orm/node-postgres/migrator');
    await run(db as never, { migrationsFolder: MIGRATIONS });
  }
}

export async function disconnect() {
  await closeFn();
}

export async function ping(): Promise<boolean> {
  try {
    await db.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}
