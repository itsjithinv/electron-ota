import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterEach, describe, expect, it } from 'vitest';

import type { Db } from '../src/db/client';
import { MIGRATIONS, migrate } from '../src/db/migrate';
import * as schema from '../src/db/schema';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function freshDb(): Promise<Db> {
  const pglite = new PGlite();
  closers.push(() => pglite.close());
  return drizzle(pglite, { schema }) as unknown as Db;
}

async function appliedVersions(db: Db): Promise<number[]> {
  const result = await db.execute(
    sql.raw('SELECT version FROM schema_migrations ORDER BY version'),
  );
  const rows = (result as unknown as { rows: { version: number }[] }).rows;
  return rows.map((r) => Number(r.version));
}

describe('schema migrations', () => {
  it('applies every migration on a fresh DB and records them', async () => {
    const db = await freshDb();
    await migrate(db);
    expect(await appliedVersions(db)).toEqual(MIGRATIONS.map((m) => m.version));

    // Core tables exist and are usable.
    await db.execute(sql.raw("INSERT INTO projects (slug, name) VALUES ('acme', 'Acme')"));
    const projects = (
      (await db.execute(sql.raw('SELECT slug FROM projects'))) as unknown as {
        rows: { slug: string }[];
      }
    ).rows;
    expect(projects[0]?.slug).toBe('acme');
    // Fix-2 sessions table came in via migration 2.
    await db.execute(
      sql.raw(
        "INSERT INTO sessions (token_hash, subject, expires_at) VALUES ('h', 'admin', now())",
      ),
    );
  });

  it('is idempotent — running migrate() twice changes nothing', async () => {
    const db = await freshDb();
    await migrate(db);
    const first = await appliedVersions(db);
    await migrate(db);
    const second = await appliedVersions(db);
    expect(second).toEqual(first);
    expect(second).toHaveLength(MIGRATIONS.length);
  });

  it('records migration 1 without error against a "legacy" DB that already has the objects', async () => {
    const db = await freshDb();
    // Simulate a self-hosted install upgraded from the old boot-time DDL: the
    // objects exist but schema_migrations is empty. Running migration 1's
    // idempotent statements a second time must be a no-op, then get recorded.
    await migrate(db);
    await db.execute(sql.raw('DELETE FROM schema_migrations'));

    await expect(migrate(db)).resolves.toBeUndefined();
    expect(await appliedVersions(db)).toEqual(MIGRATIONS.map((m) => m.version));
  });
});
