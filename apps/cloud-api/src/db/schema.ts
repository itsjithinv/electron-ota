import {
  bigserial,
  integer,
  jsonb,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { pgTable } from 'drizzle-orm/pg-core';

// Deliberate Phase 4 simplification vs DESIGN.md §8: no organizations/users
// yet — the self-hosted deployment model is project-scoped API tokens plus an
// admin token. Multi-tenant accounts arrive with the managed cloud.

export const projects = pgTable('projects', {
  id: serial('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  /**
   * sha256 of the project's device-event ingest token (plaintext shown once).
   * null = legacy project created before ingest auth: events stay open for
   * compatibility until a token is rotated in.
   */
  ingestTokenHash: text('ingest_token_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const signingKeys = pgTable(
  'signing_keys',
  {
    id: serial('id').primaryKey(),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id),
    keyId: text('key_id').notNull(),
    publicKey: text('public_key').notNull(),
    status: text('status', { enum: ['active', 'retired'] })
      .notNull()
      .default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('signing_keys_project_key').on(table.projectId, table.keyId)],
);

export const apiTokens = pgTable('api_tokens', {
  id: serial('id').primaryKey(),
  /** null = admin token (full access). */
  projectId: integer('project_id').references(() => projects.id),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
});

export const updates = pgTable(
  'updates',
  {
    id: serial('id').primaryKey(),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id),
    updateId: text('update_id').notNull(),
    rendererVersion: text('renderer_version'),
    channel: text('channel'),
    runtimeVersions: jsonb('runtime_versions').$type<string[]>(),
    sha256: text('sha256').notNull(),
    size: integer('size').notNull(),
    manifest: jsonb('manifest'),
    signature: jsonb('signature'),
    /** 'uploaded' = bundle bytes verified server-side (PUT stream or /complete). */
    status: text('status', { enum: ['uploading', 'uploaded', 'ready'] })
      .notNull()
      .default('uploading'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('updates_project_update').on(table.projectId, table.updateId)],
);

/**
 * Deployment history is immutable: promote/rollback INSERT a new row and mark
 * the old one superseded. Exactly one 'active' row per
 * (project, channel, runtime_version) — enforced transactionally.
 */
export const deployments = pgTable('deployments', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  projectId: integer('project_id')
    .notNull()
    .references(() => projects.id),
  channel: text('channel').notNull(),
  runtimeVersion: text('runtime_version').notNull(),
  /** null = a rollBackToEmbedded directive deployment (see `directive`). */
  updateId: text('update_id'),
  directive: jsonb('directive'),
  rolloutPercentage: integer('rollout_percentage').notNull().default(100),
  status: text('status', { enum: ['active', 'superseded', 'rolled_back'] })
    .notNull()
    .default('active'),
  action: text('action', {
    enum: ['deploy', 'promote', 'rollback', 'rollback-to-embedded', 'rollout-change'],
  })
    .notNull()
    .default('deploy'),
  reason: text('reason'),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
});

export const devices = pgTable(
  'devices',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id),
    deviceId: text('device_id').notNull(),
    platform: text('platform'),
    arch: text('arch'),
    appVersion: text('app_version'),
    runtimeVersion: text('runtime_version'),
    channel: text('channel'),
    currentUpdateId: text('current_update_id'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('devices_project_device').on(table.projectId, table.deviceId)],
);

export const deviceEvents = pgTable('device_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  projectId: integer('project_id')
    .notNull()
    .references(() => projects.id),
  deviceId: text('device_id').notNull(),
  channel: text('channel'),
  updateId: text('update_id'),
  type: text('type').notNull(),
  details: jsonb('details'),
  clientTimestamp: timestamp('client_timestamp', { withTimezone: true }),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

export const updateStats = pgTable(
  'update_stats',
  {
    id: serial('id').primaryKey(),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id),
    updateId: text('update_id').notNull(),
    downloads: integer('downloads').notNull().default(0),
    staged: integer('staged').notNull().default(0),
    promoted: integer('promoted').notNull().default(0),
    healthOk: integer('health_ok').notNull().default(0),
    bootFailures: integer('boot_failures').notNull().default(0),
    rollbacks: integer('rollbacks').notNull().default(0),
    verifyFailures: integer('verify_failures').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('update_stats_project_update').on(table.projectId, table.updateId)],
);

/**
 * Short-lived dashboard sessions. The browser never holds the admin/API token
 * past login: it exchanges it once for a session token (random 192-bit, only
 * its sha256 stored) that expires and can be revoked (logout deletes the row).
 */
export const sessions = pgTable('sessions', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  /** What the session acts as: 'admin' (full) or a project id string. */
  subject: text('subject').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const binaryReleases = pgTable('binary_releases', {
  id: serial('id').primaryKey(),
  projectId: integer('project_id')
    .notNull()
    .references(() => projects.id),
  appVersion: text('app_version').notNull(),
  runtimeVersion: text('runtime_version').notNull(),
  platform: text('platform').notNull(),
  arch: text('arch').notNull(),
  installerUrl: text('installer_url').notNull(),
  sha512: text('sha512'),
  channel: text('channel'),
  notes: text('notes'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
