import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';

import * as schema from './schema';

/** Works with both node-postgres (production) and PGlite (tests, zero-config). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/**
 * Runs `fn` inside a real database transaction (BEGIN/COMMIT, rolled back on
 * throw). Both drivers support this: node-postgres via a dedicated pooled
 * connection, PGlite via its serialized single connection.
 */
export async function withTransaction<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => fn(tx as unknown as Db));
}

export async function createDatabase(
  databaseUrl: string | undefined,
  dataDir: string,
): Promise<Db> {
  if (databaseUrl) {
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: databaseUrl });
    return drizzle(pool, { schema }) as unknown as Db;
  }
  // Zero-config self-hosting: embedded Postgres (PGlite) persisted on disk.
  const { drizzle } = await import('drizzle-orm/pglite');
  return drizzle(dataDir, { schema }) as unknown as Db;
}
