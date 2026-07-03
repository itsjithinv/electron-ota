import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';

import * as schema from './schema';

/** Works with both node-postgres (production) and PGlite (tests, zero-config). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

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
