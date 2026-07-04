import { timingSafeEqual } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import {
  isCompatible,
  isInRollout,
  sha256Hex,
  type SignatureEnvelope,
  type UpdateManifest,
} from '@electron-ota/core';
import { deviceCheckInSchema, deviceEventBatchSchema } from '@electron-ota/server-contract';

import type { BlobStore } from '../blob';
import { bundleBlobKey } from '../blob';
import type { Db } from '../db/client';
import { deployments, deviceEvents, devices, projects, updateStats, updates } from '../db/schema';

export interface DeviceRouteDeps {
  db: Db;
  blobs: BlobStore;
  /** Override for tests. */
  eventsRateLimit?: { capacity: number; refillPerMinute: number };
}

const EVENT_STAT_COLUMNS: Record<string, keyof typeof statColumns> = {
  download_complete: 'downloads',
  staged: 'staged',
  promoted: 'promoted',
  health_ok: 'healthOk',
  boot_failure: 'bootFailures',
  rolled_back: 'rollbacks',
  verify_failure: 'verifyFailures',
};

const statColumns = {
  downloads: updateStats.downloads,
  staged: updateStats.staged,
  promoted: updateStats.promoted,
  healthOk: updateStats.healthOk,
  bootFailures: updateStats.bootFailures,
  rollbacks: updateStats.rollbacks,
  verifyFailures: updateStats.verifyFailures,
};

/**
 * Device plane — unauthenticated reads, high-volume, cache-friendly. Serves
 * the SAME URL layout as static hosting (docs/protocol.md §7) so the SDK does
 * not distinguish modes; the answers are just dynamic: rollout bucketing,
 * device check-in tracking, ETag/304. Event ingestion is write-traffic and is
 * protected by a per-project ingest token plus a per-IP rate limit.
 */
export function registerDeviceRoutes(app: FastifyInstance, deps: DeviceRouteDeps): void {
  const { db, blobs } = deps;
  const rateLimiter = new TokenBucketLimiter(
    deps.eventsRateLimit ?? { capacity: 60, refillPerMinute: 60 },
  );
  // Compat warning for pre-ingest-token projects: once per boot, not per event.
  let warnedOpenIngest = false;

  app.get(
    '/p/:project/:channel/:platform/:arch/:runtimeVersion/manifest.json',
    async (request, reply) => {
      const params = request.params as Record<string, string>;
      const checkIn = deviceCheckInSchema.safeParse(request.query ?? {});
      const query = checkIn.success ? checkIn.data : {};

      const project = await findProject(db, params['project'] ?? '');
      if (!project) return reply.code(404).send({ error: 'unknown project' });

      const response = await resolveCheckResponse(db, {
        projectId: project.id,
        channel: params['channel'] ?? '',
        runtimeVersion: params['runtimeVersion'] ?? '',
        platform: params['platform'] ?? '',
        arch: params['arch'] ?? '',
        appVersion: query.appVersion,
        deviceId: query.deviceId,
        currentUpdateId: query.currentUpdateId,
      });

      if (query.deviceId) {
        await upsertDevice(db, project.id, params, query);
      }

      const body = JSON.stringify(response);
      const etag = `"${sha256Hex(body).slice(0, 32)}"`;
      if (request.headers['if-none-match'] === etag) {
        return reply.code(304).header('etag', etag).send();
      }
      return reply
        .header('etag', etag)
        .header('cache-control', 'no-cache')
        .type('application/json')
        .send(body);
    },
  );

  app.get('/p/:project/u/:updateId/bundle.zip', async (request, reply) => {
    const params = request.params as Record<string, string>;
    const slug = params['project'] ?? '';
    const updateId = params['updateId'] ?? '';
    const key = bundleBlobKey(slug, updateId);

    // CDN/public-bucket blob stores let devices download directly.
    const redirect = blobs.publicUrl?.(key);
    if (redirect) return reply.code(302).header('location', redirect).send();

    const head = await blobs.head(key);
    if (!head) return reply.code(404).send({ error: 'unknown bundle' });

    // Bundles are immutable, so the strong validator is simply the content
    // hash the publisher declared (and the server verified at upload time).
    const project = await findProject(db, slug);
    const updateRow = project
      ? (
          await db
            .select({ sha256: updates.sha256 })
            .from(updates)
            .where(and(eq(updates.projectId, project.id), eq(updates.updateId, updateId)))
            .limit(1)
        )[0]
      : undefined;
    const etag = updateRow ? `"${updateRow.sha256}"` : null;

    reply.header('accept-ranges', 'bytes');
    reply.header('cache-control', 'public, max-age=31536000, immutable');
    if (etag) {
      reply.header('etag', etag);
      if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    }

    const range = parseRange(request.headers.range, head.size);
    if (range === 'invalid') {
      return reply
        .code(416)
        .header('content-range', `bytes */${head.size}`)
        .send({ error: 'unsatisfiable range' });
    }
    const blob = await blobs.get(key, range ?? undefined);
    if (!blob) return reply.code(404).send({ error: 'unknown bundle' });

    if (range) {
      reply
        .code(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${blob.totalSize}`);
    } else {
      reply.code(200);
    }
    return reply
      .header('content-length', blob.size)
      .type('application/zip')
      .send(blob.stream);
  });

  app.post('/api/v1/events', async (request, reply) => {
    if (!rateLimiter.allow(request.ip)) {
      return reply.code(429).send({ error: 'too many event batches — slow down' });
    }

    const parsed = deviceEventBatchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'invalid event batch', detail: parsed.error.issues[0]?.message });
    }

    // One lookup per distinct project slug in the batch.
    const byId = new Map<string, { id: number; ingestTokenHash: string | null } | null>();
    for (const event of parsed.data) {
      if (!byId.has(event.project)) {
        byId.set(event.project, await findProject(db, event.project));
      }
    }

    // Ingest auth: any project in the batch that has a token requires a
    // matching x-ota-ingest-token header. Projects created before ingest
    // tokens existed (null hash) keep accepting unauthenticated events.
    const header = ingestTokenHeader(request);
    for (const [slug, project] of byId) {
      if (!project) continue;
      if (project.ingestTokenHash) {
        if (!header || !hashesMatch(sha256Hex(header), project.ingestTokenHash)) {
          return reply
            .code(401)
            .send({ error: `missing or invalid x-ota-ingest-token for project "${slug}"` });
        }
      } else if (!warnedOpenIngest) {
        warnedOpenIngest = true;
        request.log.warn(
          `project "${slug}" has no ingest token — /api/v1/events is unauthenticated for it; ` +
            'rotate one in via POST /api/v1/projects/:slug/ingest-token/rotate',
        );
      }
    }

    for (const event of parsed.data) {
      const project = byId.get(event.project);
      if (!project) continue; // fire-and-forget semantics: never fail the batch

      await db.insert(deviceEvents).values({
        projectId: project.id,
        deviceId: event.deviceId,
        channel: event.channel,
        updateId: event.updateId ?? null,
        type: event.type,
        details: event.details ?? null,
        clientTimestamp: new Date(event.timestamp),
      });

      const statColumn = EVENT_STAT_COLUMNS[event.type];
      if (statColumn && event.updateId) {
        const column = statColumns[statColumn];
        await db
          .insert(updateStats)
          .values({ projectId: project.id, updateId: event.updateId, [statColumn]: 1 })
          .onConflictDoUpdate({
            target: [updateStats.projectId, updateStats.updateId],
            set: { [statColumn]: sql`${column} + 1`, updatedAt: new Date() },
          });
      }
    }
    return reply.code(202).send({ accepted: parsed.data.length });
  });
}

/**
 * `bytes=N-` and `bytes=N-M` (inclusive) are served as 206; no/other forms
 * fall back to a full 200; syntactically valid but unsatisfiable ranges are
 * 416 ('invalid').
 */
function parseRange(
  header: string | undefined,
  totalSize: number,
): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(header);
  if (!match) return null; // unsupported form (suffix/multi-range) → 200 full
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : totalSize - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'invalid';
  if (start >= totalSize || end < start) return 'invalid';
  return { start, end: Math.min(end, totalSize - 1) };
}

function ingestTokenHeader(request: FastifyRequest): string | null {
  const raw = request.headers['x-ota-ingest-token'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && value.length > 0 ? value : null;
}

function hashesMatch(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return bufferA.length === bufferB.length && timingSafeEqual(bufferA, bufferB);
}

/**
 * Dependency-free per-IP token bucket. Ingest is fire-and-forget telemetry:
 * a chatty client losing a batch is fine, an unauthenticated write endpoint
 * with no ceiling is not.
 */
class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastRefill: number }>();
  private lastSweep = Date.now();

  constructor(private readonly options: { capacity: number; refillPerMinute: number }) {}

  allow(ip: string, now = Date.now()): boolean {
    this.sweep(now);
    const bucket = this.buckets.get(ip) ?? { tokens: this.options.capacity, lastRefill: now };
    const elapsedMinutes = (now - bucket.lastRefill) / 60_000;
    bucket.tokens = Math.min(
      this.options.capacity,
      bucket.tokens + elapsedMinutes * this.options.refillPerMinute,
    );
    bucket.lastRefill = now;
    if (bucket.tokens < 1) {
      this.buckets.set(ip, bucket);
      return false;
    }
    bucket.tokens -= 1;
    this.buckets.set(ip, bucket);
    return true;
  }

  /** Drop idle buckets so the map cannot grow without bound. */
  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [ip, bucket] of this.buckets) {
      if (now - bucket.lastRefill > 10 * 60_000) this.buckets.delete(ip);
    }
  }
}

async function findProject(
  db: Db,
  slug: string,
): Promise<{ id: number; ingestTokenHash: string | null } | null> {
  const rows = await db
    .select({ id: projects.id, ingestTokenHash: projects.ingestTokenHash })
    .from(projects)
    .where(eq(projects.slug, slug))
    .limit(1);
  return rows[0] ?? null;
}

interface CheckContext {
  projectId: number;
  channel: string;
  runtimeVersion: string;
  platform: string;
  arch: string;
  appVersion?: string | undefined;
  deviceId?: string | undefined;
  currentUpdateId?: string | undefined;
}

async function resolveCheckResponse(db: Db, context: CheckContext): Promise<unknown> {
  const rows = await db
    .select()
    .from(deployments)
    .where(
      and(
        eq(deployments.projectId, context.projectId),
        eq(deployments.channel, context.channel),
        eq(deployments.runtimeVersion, context.runtimeVersion),
        eq(deployments.status, 'active'),
      ),
    )
    .limit(1);
  const deployment = rows[0];
  if (!deployment) return { type: 'noUpdate' };

  if (deployment.updateId === null) {
    // Signed rollBackToEmbedded directive, stored verbatim from the publisher.
    return deployment.directive ?? { type: 'noUpdate' };
  }

  const updateRows = await db
    .select()
    .from(updates)
    .where(and(eq(updates.projectId, context.projectId), eq(updates.updateId, deployment.updateId)))
    .limit(1);
  const update = updateRows[0];
  if (!update || update.status !== 'ready' || !update.manifest || !update.signature) {
    return { type: 'noUpdate' };
  }
  const manifest = update.manifest as UpdateManifest;
  const signature = update.signature as SignatureEnvelope;

  // Server-side filtering is a bandwidth courtesy; the SDK re-checks everything.
  const compat = isCompatible(manifest, {
    runtimeVersion: context.runtimeVersion,
    appVersion: context.appVersion ?? '0.0.0',
    platform: context.platform,
    arch: context.arch,
  });
  // A device that sent no appVersion cannot be filtered on it — the SDK's own
  // gate decides. Every other incompatibility filters here.
  const failedOnlyOnUnknownAppVersion =
    !compat.compatible &&
    compat.reason === 'app-version-incompatible' &&
    context.appVersion === undefined;
  if (!compat.compatible && !failedOnlyOnUnknownAppVersion) {
    return { type: 'noUpdate' };
  }

  if (deployment.rolloutPercentage < 100) {
    // No deviceId → cannot bucket deterministically → conservative: not in rollout.
    if (
      !context.deviceId ||
      !isInRollout(context.deviceId, manifest.updateId, deployment.rolloutPercentage)
    ) {
      return { type: 'noUpdate' };
    }
  }

  if (context.currentUpdateId === manifest.updateId) return { type: 'noUpdate' };

  return { type: 'update', manifest, signature };
}

async function upsertDevice(
  db: Db,
  projectId: number,
  params: Record<string, string>,
  query: { deviceId?: string; appVersion?: string; currentUpdateId?: string },
): Promise<void> {
  await db
    .insert(devices)
    .values({
      projectId,
      deviceId: query.deviceId as string,
      platform: params['platform'] ?? null,
      arch: params['arch'] ?? null,
      appVersion: query.appVersion ?? null,
      runtimeVersion: params['runtimeVersion'] ?? null,
      channel: params['channel'] ?? null,
      currentUpdateId: query.currentUpdateId ?? null,
    })
    .onConflictDoUpdate({
      target: [devices.projectId, devices.deviceId],
      set: {
        platform: params['platform'] ?? null,
        arch: params['arch'] ?? null,
        appVersion: query.appVersion ?? null,
        runtimeVersion: params['runtimeVersion'] ?? null,
        channel: params['channel'] ?? null,
        currentUpdateId: query.currentUpdateId ?? null,
        lastSeenAt: new Date(),
      },
    });
}
