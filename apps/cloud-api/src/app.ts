import Fastify, { type FastifyInstance } from 'fastify';

import type { BlobStore } from './blob';
import type { AuthConfig } from './auth';
import type { Db } from './db/client';
import { registerDeviceRoutes } from './routes/device';
import { registerManagementRoutes } from './routes/management';

export interface AppDeps {
  db: Db;
  blobs: BlobStore;
  auth: AuthConfig;
  publicUrl: string;
  logger?: boolean;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? false,
    bodyLimit: 512 * 1024 * 1024, // renderer bundles can be large
  });

  // Bundle uploads arrive as raw bytes.
  app.addContentTypeParser(
    ['application/zip', 'application/octet-stream'],
    { parseAs: 'buffer' },
    (_request, body, done) => done(null, body),
  );

  app.get('/healthz', async () => ({ ok: true }));

  registerDeviceRoutes(app, { db: deps.db, blobs: deps.blobs });
  registerManagementRoutes(app, {
    db: deps.db,
    blobs: deps.blobs,
    auth: deps.auth,
    publicUrl: deps.publicUrl.replace(/\/+$/, ''),
  });

  return app;
}
