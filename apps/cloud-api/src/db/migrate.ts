import { sql } from 'drizzle-orm';

import type { Db } from './client';

/**
 * Handwritten idempotent DDL, executed at boot. Kept in lockstep with
 * schema.ts; when the schema grows past what CREATE IF NOT EXISTS can
 * express, this graduates to drizzle-kit migrations.
 */
const DDL = `
CREATE TABLE IF NOT EXISTS projects (
  id SERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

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
CREATE INDEX IF NOT EXISTS deployments_active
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
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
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

export async function migrate(db: Db): Promise<void> {
  for (const statement of DDL.split(';')
    .map((s) => s.trim())
    .filter(Boolean)) {
    await db.execute(sql.raw(statement));
  }
}
