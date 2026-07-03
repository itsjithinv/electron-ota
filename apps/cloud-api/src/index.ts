import path from 'node:path';

import { buildApp } from './app';
import { FsBlobStore } from './blob';
import { createDatabase } from './db/client';
import { migrate } from './db/migrate';

/**
 * Self-hosted entrypoint. Environment:
 * - PORT (default 3000), HOST (default 0.0.0.0)
 * - PUBLIC_URL — base URL devices reach this API on (default http://localhost:PORT)
 * - DATABASE_URL — Postgres; omitted = embedded PGlite under DATA_DIR
 * - DATA_DIR — blob + embedded-db storage (default ./data)
 * - ELECTRON_OTA_ADMIN_TOKEN — bootstrap admin bearer token (required)
 */
async function main(): Promise<void> {
  const port = Number(process.env['PORT'] ?? 3000);
  const host = process.env['HOST'] ?? '0.0.0.0';
  const dataDir = path.resolve(process.env['DATA_DIR'] ?? 'data');
  const publicUrl = process.env['PUBLIC_URL'] ?? `http://localhost:${port}`;
  const adminToken = process.env['ELECTRON_OTA_ADMIN_TOKEN'];
  if (!adminToken) {
    console.error('ELECTRON_OTA_ADMIN_TOKEN is required (bootstrap admin bearer token)');
    process.exit(1);
  }

  const db = await createDatabase(process.env['DATABASE_URL'], path.join(dataDir, 'db'));
  await migrate(db);

  const dashboardDir = process.env['DASHBOARD_DIR'];
  const app = buildApp({
    db,
    blobs: new FsBlobStore(path.join(dataDir, 'blobs')),
    auth: { adminToken },
    publicUrl,
    ...(dashboardDir !== undefined && { dashboardDir }),
    logger: true,
  });

  await app.listen({ port, host });
  console.log(`electron-ota cloud-api on ${host}:${port} (public: ${publicUrl})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
