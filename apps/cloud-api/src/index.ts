import path from 'node:path';

import { buildApp } from './app';
import { FsBlobStore, S3BlobStore, type BlobStore } from './blob';
import { createDatabase } from './db/client';
import { migrate } from './db/migrate';

/**
 * Self-hosted entrypoint. Environment:
 * - PORT (default 3000), HOST (default 0.0.0.0)
 * - PUBLIC_URL — base URL devices reach this API on (default http://localhost:PORT)
 * - DATABASE_URL — Postgres; omitted = embedded PGlite under DATA_DIR
 * - DATA_DIR — blob + embedded-db storage (default ./data)
 * - ELECTRON_OTA_ADMIN_TOKEN — bootstrap admin bearer token (required)
 * - BLOB_BACKEND — 'fs' (default) or 's3'. With 's3':
 *   - S3_BUCKET (required), S3_REGION
 *   - S3_ENDPOINT — custom endpoint for MinIO / Cloudflare R2
 *   - S3_FORCE_PATH_STYLE=1 — path-style addressing (MinIO)
 *   - S3_PREFIX — key prefix inside the bucket
 *   - S3_PUBLIC_BASE_URL — CDN/public-bucket base URL; set → devices get 302'd
 *     to it for bundle downloads
 */
function createBlobStore(dataDir: string): BlobStore {
  const backend = process.env['BLOB_BACKEND'] ?? 'fs';
  if (backend === 'fs') return new FsBlobStore(path.join(dataDir, 'blobs'));
  if (backend !== 's3') {
    throw new Error(`unknown BLOB_BACKEND "${backend}" (expected "fs" or "s3")`);
  }
  const bucket = process.env['S3_BUCKET'];
  if (!bucket) throw new Error('BLOB_BACKEND=s3 requires S3_BUCKET');
  return new S3BlobStore({
    bucket,
    ...(process.env['S3_REGION'] !== undefined && { region: process.env['S3_REGION'] }),
    ...(process.env['S3_ENDPOINT'] !== undefined && { endpoint: process.env['S3_ENDPOINT'] }),
    ...(process.env['S3_FORCE_PATH_STYLE'] === '1' && { forcePathStyle: true }),
    ...(process.env['S3_PREFIX'] !== undefined && { prefix: process.env['S3_PREFIX'] }),
    ...(process.env['S3_PUBLIC_BASE_URL'] !== undefined && {
      publicBaseUrl: process.env['S3_PUBLIC_BASE_URL'],
    }),
  });
}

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
    blobs: createBlobStore(dataDir),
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
