import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import type { FastifyInstance } from 'fastify';
import { afterEach } from 'vitest';

import {
  generateSigningKeyPair,
  sha256Hex,
  signManifest,
  type SigningKeyPair,
  type UpdateManifest,
} from '@electron-ota/core';

import { buildApp } from '../src/app';
import { FsBlobStore, type BlobStore } from '../src/blob';
import type { Db } from '../src/db/client';
import { migrate } from '../src/db/migrate';
import * as schema from '../src/db/schema';

export const ADMIN_TOKEN = 'test-admin-token';
// https: manifests embed bundle URLs and the schema rejects plain http to
// non-loopback hosts.
export const PUBLIC_URL = 'https://api.test';

const cleanups: (() => Promise<void>)[] = [];

// Monotonic manifest sequence: strictly increasing across the whole test
// process, so consecutive publishes always supersede each other.
let sequenceCounter = Date.now();
export function nextSequence(): number {
  return ++sequenceCounter;
}

export interface TestContext {
  app: FastifyInstance;
  db: Db;
  keys: SigningKeyPair;
  admin: { authorization: string };
  /** Plaintext ingest tokens captured at project creation, by slug. */
  ingestTokens: Record<string, string>;
}

export interface TestAppOptions {
  blobs?: BlobStore;
  eventsRateLimit?: { capacity: number; refillPerMinute: number };
}

export async function testApp(options: TestAppOptions = {}): Promise<TestContext> {
  const pglite = new PGlite(); // in-memory Postgres
  const db = drizzle(pglite, { schema }) as unknown as Db;
  await migrate(db);
  const blobDir = await mkdtemp(path.join(os.tmpdir(), 'ota-blobs-'));
  const app = buildApp({
    db,
    blobs: options.blobs ?? new FsBlobStore(blobDir),
    auth: { adminToken: ADMIN_TOKEN },
    publicUrl: PUBLIC_URL,
    ...(options.eventsRateLimit !== undefined && { eventsRateLimit: options.eventsRateLimit }),
  });
  cleanups.push(async () => {
    await app.close();
    await pglite.close();
    await rm(blobDir, { recursive: true, force: true });
  });
  return {
    app,
    db,
    keys: generateSigningKeyPair(),
    admin: { authorization: `Bearer ${ADMIN_TOKEN}` },
    ingestTokens: {},
  };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Creates project + registers the signing key; captures the ingest token. */
export async function seedProject(t: TestContext, slug = 'acme'): Promise<void> {
  const created = await t.app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    headers: t.admin,
    payload: { slug, name: 'Acme Desktop' },
  });
  if (created.statusCode !== 201) throw new Error(`seed project failed: ${created.body}`);
  // Event ingestion is open by default (anonymous devices can't hold a
  // secret); opt in here so the unit suite exercises the authenticated path.
  const rotated = await t.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${slug}/ingest-token/rotate`,
    headers: t.admin,
  });
  if (rotated.statusCode !== 201) throw new Error(`seed ingest token failed: ${rotated.body}`);
  t.ingestTokens[slug] = (rotated.json() as { ingestToken: string }).ingestToken;
  const key = await t.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${slug}/keys`,
    headers: t.admin,
    payload: { keyId: t.keys.keyId, publicKey: t.keys.publicKey },
  });
  if (key.statusCode !== 201) throw new Error(`seed key failed: ${key.body}`);
}

/** Headers for POST /api/v1/events on behalf of a seeded project. */
export function ingestHeaders(t: TestContext, slug = 'acme'): Record<string, string> {
  const token = t.ingestTokens[slug];
  if (!token) throw new Error(`no ingest token captured for "${slug}" — seedProject first`);
  return { 'x-ota-ingest-token': token };
}

export interface PublishedUpdate {
  updateId: string;
  manifest: UpdateManifest;
  zip: Buffer;
}

/** Full publish pipeline through the HTTP API: create → upload → finalize. */
export async function publishUpdate(
  t: TestContext,
  options: {
    slug?: string;
    updateId: string;
    runtimeVersions?: string[];
    channel?: string;
    content?: string;
    appVersionRange?: string;
    sequence?: number;
  },
): Promise<PublishedUpdate> {
  const slug = options.slug ?? 'acme';
  const zip = Buffer.from(`fake-zip-${options.content ?? options.updateId}`);
  const sha256 = sha256Hex(zip);

  const created = await t.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${slug}/updates`,
    headers: t.admin,
    payload: { updateId: options.updateId, sha256, size: zip.length },
  });
  if (created.statusCode !== 201) throw new Error(`create update failed: ${created.body}`);
  const { bundleUrl } = created.json() as { bundleUrl: string };

  const uploaded = await t.app.inject({
    method: 'PUT',
    url: `/api/v1/projects/${slug}/updates/${options.updateId}/bundle`,
    headers: { ...t.admin, 'content-type': 'application/zip' },
    payload: zip,
  });
  if (uploaded.statusCode !== 200) throw new Error(`upload failed: ${uploaded.body}`);

  const manifest: UpdateManifest = {
    protocolVersion: 1,
    updateId: options.updateId,
    projectId: slug,
    sequence: options.sequence ?? nextSequence(),
    rendererVersion: `1.0.0-${options.updateId}`,
    runtimeCompatibility: {
      runtimeVersions: (options.runtimeVersions ?? ['runtime-7']) as [string, ...string[]],
      ...(options.appVersionRange !== undefined && { appVersionRange: options.appVersionRange }),
    },
    channel: options.channel ?? 'production',
    entrypoint: 'index.html',
    bundle: { url: bundleUrl, sha256, size: zip.length },
    createdAt: new Date().toISOString(),
  };
  const signature = signManifest(manifest, { keyId: t.keys.keyId, privateKey: t.keys.privateKey });
  const finalized = await t.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${slug}/updates/${options.updateId}/finalize`,
    headers: t.admin,
    payload: { manifest, signature },
  });
  if (finalized.statusCode !== 200) throw new Error(`finalize failed: ${finalized.body}`);
  return { updateId: options.updateId, manifest, zip };
}

export async function deploy(
  t: TestContext,
  options: { slug?: string; updateId: string; channel?: string; rolloutPercentage?: number },
): Promise<{ id: number }> {
  const response = await t.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${options.slug ?? 'acme'}/deployments`,
    headers: t.admin,
    payload: {
      updateId: options.updateId,
      channel: options.channel ?? 'production',
      rolloutPercentage: options.rolloutPercentage ?? 100,
    },
  });
  if (response.statusCode !== 201) throw new Error(`deploy failed: ${response.body}`);
  const body = response.json() as { deployments: { id: number }[] };
  return { id: body.deployments[0]?.id as number };
}

export function manifestUrl(options?: { slug?: string; channel?: string; query?: string }): string {
  const base = `/p/${options?.slug ?? 'acme'}/${options?.channel ?? 'production'}/darwin/arm64/runtime-7/manifest.json`;
  return options?.query ? `${base}?${options.query}` : base;
}
