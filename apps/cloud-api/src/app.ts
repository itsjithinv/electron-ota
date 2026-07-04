import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';

import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';

import type { BlobStore } from './blob';
import type { AuthConfig } from './auth';
import type { Db } from './db/client';
import { registerAuthRoutes } from './routes/auth';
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
  /** Per-IP rate limit for POST /api/v1/events (override for tests). */
  eventsRateLimit?: { capacity: number; refillPerMinute: number };
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const dashboardRoot =
    deps.dashboardDir && existsSync(deps.dashboardDir) ? path.resolve(deps.dashboardDir) : null;

  const app = Fastify({
    logger: deps.logger ?? false,
    // JSON bodies only — bundle uploads are STREAMED, never buffered, so the
    // global limit no longer needs to accommodate them (the upload route sets
    // its own).
    bodyLimit: 8 * 1024 * 1024,
    // A malformed percent-escape (e.g. /%zz) fails Fastify's URL parsing
    // before routing, so the SPA catch-all never sees it. Serve the SPA shell
    // for such GETs when a dashboard is mounted — a client-side route with a
    // bad escape should land on the app, never a raw framework error.
    frameworkErrors: (error, request, rawReply) => {
      const reply = rawReply as FastifyReply;
      if (
        dashboardRoot &&
        request.method === 'GET' &&
        (error as { code?: string }).code === 'FST_ERR_BAD_URL'
      ) {
        return reply
          .header('Content-Security-Policy', DASHBOARD_CSP)
          .header('X-Content-Type-Options', 'nosniff')
          .type('text/html; charset=utf-8')
          .send(createReadStream(path.join(dashboardRoot, 'index.html')));
      }
      return reply
        .code((error as { statusCode?: number }).statusCode ?? 500)
        .send({ error: error.message });
    },
  });

  // Bundle uploads arrive as raw bytes; hand the route the request stream so
  // multi-hundred-MB bundles never sit in memory.
  app.addContentTypeParser(
    ['application/zip', 'application/octet-stream'],
    (_request, payload, done) => done(null, payload),
  );

  app.get('/healthz', async () => ({ ok: true }));

  registerDeviceRoutes(app, {
    db: deps.db,
    blobs: deps.blobs,
    ...(deps.eventsRateLimit !== undefined && { eventsRateLimit: deps.eventsRateLimit }),
  });
  registerManagementRoutes(app, {
    db: deps.db,
    blobs: deps.blobs,
    auth: deps.auth,
    publicUrl: deps.publicUrl.replace(/\/+$/, ''),
  });
  registerDashboardDataRoutes(app, { db: deps.db, auth: deps.auth });
  registerAuthRoutes(app, { db: deps.db, auth: deps.auth });

  if (deps.dashboardDir && existsSync(deps.dashboardDir)) {
    registerDashboard(app, deps.dashboardDir);
  }

  return app;
}

/**
 * Strict CSP for the SPA. The built dashboard loads only same-origin,
 * externally-referenced JS/CSS (no inline <script>), so scripts stay
 * 'self'-only. style-src keeps 'unsafe-inline' as the single minimal
 * relaxation: React sets inline style attributes at runtime and the reset
 * stylesheet is same-origin; blocking those breaks rendering with no security
 * win (there is no attacker-controlled inline script path).
 */
const DASHBOARD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; " +
  "frame-ancestors 'none'";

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
    // Malformed percent-escapes (e.g. /%zz) make decodeURIComponent throw;
    // treat an undecodable path as "no matching file" and fall through to the
    // SPA shell rather than 500ing.
    let urlPath: string | null;
    try {
      urlPath = decodeURIComponent(request.url.split('?')[0] ?? '/');
    } catch {
      urlPath = null;
    }
    const candidate = urlPath === null ? null : path.resolve(root, `.${urlPath}`);
    const file =
      candidate &&
      candidate.startsWith(root + path.sep) &&
      existsSync(candidate) &&
      statSync(candidate).isFile()
        ? candidate
        : path.join(root, 'index.html');
    return reply
      .header('Content-Security-Policy', DASHBOARD_CSP)
      .header('X-Content-Type-Options', 'nosniff')
      .type(ASSET_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream')
      .send(createReadStream(file));
  });
}
