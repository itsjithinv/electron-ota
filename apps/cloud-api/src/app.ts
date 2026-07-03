import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';

import type { BlobStore } from './blob';
import type { AuthConfig } from './auth';
import type { Db } from './db/client';
import { registerDashboardDataRoutes } from './routes/dashboard-data';
import { registerDeviceRoutes } from './routes/device';
import { registerManagementRoutes } from './routes/management';

export interface AppDeps {
  db: Db;
  blobs: BlobStore;
  auth: AuthConfig;
  publicUrl: string;
  /** Directory of built dashboard assets to serve at / (optional). */
  dashboardDir?: string;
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
  registerDashboardDataRoutes(app, { db: deps.db, auth: deps.auth });

  if (deps.dashboardDir && existsSync(deps.dashboardDir)) {
    registerDashboard(app, deps.dashboardDir);
  }

  return app;
}

const ASSET_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

/**
 * Serves the built dashboard SPA at /: static assets when the file exists,
 * index.html for everything else (client-side routing). API and device-plane
 * prefixes are registered first and always win.
 */
function registerDashboard(app: FastifyInstance, dir: string): void {
  const root = path.resolve(dir);
  app.get('/*', async (request, reply) => {
    const urlPath = decodeURIComponent(request.url.split('?')[0] ?? '/');
    const candidate = path.resolve(root, `.${urlPath}`);
    const file =
      candidate.startsWith(root + path.sep) && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate
        : path.join(root, 'index.html');
    return reply
      .type(ASSET_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream')
      .send(createReadStream(file));
  });
}
