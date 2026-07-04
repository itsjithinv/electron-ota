import { sql } from 'drizzle-orm';

import { withTransaction, type Db } from './client';

/**
 * Ordered, versioned schema migrations. Replaces the old "run one big
 * idempotent DDL blob on every boot" approach, which had no way to express a
 * reshape of an existing table and let upgraded installs drift silently.
 *
 * A `schema_migrations` row records each applied version. Migration 1 is the
 * CURRENT full schema and MUST stay idempotent (CREATE ... IF NOT EXISTS) so
 * it is a no-op against a self-hosted DB that already has these objects from
 * the previous boot-time DDL; we then simply record version 1 as applied.
 * Migrations 2+ are gated by the version table and may be non-idempotent.
 *
 * Deliberately self-contained (no drizzle-kit CLI / file-based migrations) to
 * match this codebase's code-defined style, and to work identically on both
 * node-postgres and embedded PGlite.
 */

interface Migration {
  version: number;
  name: string;
  up: (tx: Db) => Promise<void>;
}

/** Runs a `;`-separated block of DDL statement by statement. */
async function run(tx: Db, ddl: string): Promise<void> {
  for (const statement of ddl
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)) {
    await tx.execute(sql.raw(statement));
  }
}

/**
 * Migration 1 — the full schema as of the migration-runner cutover. Every
 * statement is idempotent so it no-ops on installs that already ran the legacy
 * boot-time DDL; on a fresh DB it creates everything.
 */
const INITIAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id SERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  ingest_token_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS ingest_token_hash TEXT;

CREATE TABLE IF NOT EXISTS signing_keys (
  id SERIAL PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  key_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS signing_keys_project_key ON signing_keys(project_id, key_id);

CREATE TABLE IF NOT EXISTS api_tokens (
  id SERIAL PRIMARY KEY,
  project_id INTEGER REFERENCES projects(id),
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS updates (
  id SERIAL PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  update_id TEXT NOT NULL,
  renderer_version TEXT,
  channel TEXT,
  runtime_versions JSONB,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  manifest JSONB,
  signature JSONB,
  status TEXT NOT NULL DEFAULT 'uploading',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS updates_project_update ON updates(project_id, update_id);

CREATE TABLE IF NOT EXISTS deployments (
  id BIGSERIAL PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  channel TEXT NOT NULL,
  runtime_version TEXT NOT NULL,
  update_id TEXT,
  directive JSONB,
  rollout_percentage INTEGER NOT NULL DEFAULT 100,
  status TEXT NOT NULL DEFAULT 'active',
  action TEXT NOT NULL DEFAULT 'deploy',
  reason TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  superseded_at TIMESTAMPTZ
);
DROP INDEX IF EXISTS deployments_active;
CREATE UNIQUE INDEX IF NOT EXISTS deployments_one_active
  ON deployments(project_id, channel, runtime_version) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS devices (
  id BIGSERIAL PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  device_id TEXT NOT NULL,
  platform TEXT,
  arch TEXT,
  app_version TEXT,
  runtime_version TEXT,
  channel TEXT,
  current_update_id TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS devices_project_device ON devices(project_id, device_id);

CREATE TABLE IF NOT EXISTS device_events (
  id BIGSERIAL PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  device_id TEXT NOT NULL,
  channel TEXT,
  update_id TEXT,
  type TEXT NOT NULL,
  details JSONB,
  client_timestamp TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS device_events_project_update ON device_events(project_id, update_id);
CREATE INDEX IF NOT EXISTS device_events_project_received_type
  ON device_events(project_id, received_at, type);

CREATE TABLE IF NOT EXISTS update_stats (
  id SERIAL PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  update_id TEXT NOT NULL,
  downloads INTEGER NOT NULL DEFAULT 0,
  staged INTEGER NOT NULL DEFAULT 0,
  promoted INTEGER NOT NULL DEFAULT 0,
  health_ok INTEGER NOT NULL DEFAULT 0,
  boot_failures INTEGER NOT NULL DEFAULT 0,
  rollbacks INTEGER NOT NULL DEFAULT 0,
  verify_failures INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE update_stats ADD COLUMN IF NOT EXISTS verify_failures INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS update_stats_project_update ON update_stats(project_id, update_id);

CREATE TABLE IF NOT EXISTS binary_releases (
  id SERIAL PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  app_version TEXT NOT NULL,
  runtime_version TEXT NOT NULL,
  platform TEXT NOT NULL,
  arch TEXT NOT NULL,
  installer_url TEXT NOT NULL,
  sha512 TEXT,
  channel TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

/**
 * Migration 2 — dashboard sessions (Fix 2). Short-lived tokens the browser
 * holds instead of the admin token. Gated by the version table, so it may use
 * plain (non-idempotent) DDL — but IF NOT EXISTS keeps it safe if a partially
 * upgraded install re-runs it.
 */
const SESSIONS = `
CREATE TABLE IF NOT EXISTS sessions (
  id BIGSERIAL PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);
`;

/** Ordered list of migrations. Append only; never renumber or edit applied ones. */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial-schema', up: (tx) => run(tx, INITIAL_SCHEMA) },
  { version: 2, name: 'sessions', up: (tx) => run(tx, SESSIONS) },
];

async function ensureMigrationsTable(db: Db): Promise<void> {
  await db.execute(
    sql.raw(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`),
  );
}

async function appliedVersions(db: Db): Promise<Set<number>> {
  const result = await db.execute(sql.raw('SELECT version FROM schema_migrations'));
  const rows = (result as unknown as { rows?: { version: number }[] }).rows ?? [];
  return new Set(rows.map((r) => Number(r.version)));
}

/**
 * Applies every not-yet-recorded migration in version order, each in its own
 * transaction so a mid-list failure leaves a coherent, resumable state.
 * Idempotent: a second call is a no-op. Signature preserved for app.ts / tests
 * / the e2e cloud-server.
 */
export async function migrate(db: Db): Promise<void> {
  await ensureMigrationsTable(db);
  const applied = await appliedVersions(db);

  for (const migration of [...MIGRATIONS].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue;
    await withTransaction(db, async (tx) => {
      await migration.up(tx);
      await tx.execute(
        sql`INSERT INTO schema_migrations (version, name) VALUES (${migration.version}, ${migration.name})`,
      );
    });
    // eslint-disable-next-line no-console
    console.log(`[migrate] applied ${migration.version} (${migration.name})`);
  }
}
