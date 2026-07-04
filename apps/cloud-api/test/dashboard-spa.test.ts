import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app';
import { FsBlobStore } from '../src/blob';
import type { Db } from '../src/db/client';
import { migrate } from '../src/db/migrate';
import * as schema from '../src/db/schema';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function appWithDashboard() {
  const pglite = new PGlite();
  const db = drizzle(pglite, { schema }) as unknown as Db;
  await migrate(db);
  const dashboardDir = await mkdtemp(path.join(os.tmpdir(), 'ota-dash-'));
  await writeFile(path.join(dashboardDir, 'index.html'), '<!doctype html><div id="root"></div>');
  const blobDir = await mkdtemp(path.join(os.tmpdir(), 'ota-blobs-'));
  const app = buildApp({
    db,
    blobs: new FsBlobStore(blobDir),
    auth: { adminToken: 'test-admin-token' },
    publicUrl: 'https://api.test',
    dashboardDir,
  });
  cleanups.push(async () => {
    await app.close();
    await pglite.close();
    await rm(dashboardDir, { recursive: true, force: true });
    await rm(blobDir, { recursive: true, force: true });
  });
  return app;
}

describe('dashboard SPA handler', () => {
  it('serves index.html with a strict CSP header', async () => {
    const app = await appWithDashboard();
    const response = await app.inject({ url: '/' });
    expect(response.statusCode).toBe(200);
    const csp = response.headers['content-security-policy'];
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('does not 500 on a malformed percent-escape URL', async () => {
    const app = await appWithDashboard();
    const response = await app.inject({ url: '/%zz' });
    // Falls through to the SPA shell instead of throwing on decodeURIComponent.
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('id="root"');
  });
});
