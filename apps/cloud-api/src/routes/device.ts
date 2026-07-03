import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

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
}

const EVENT_STAT_COLUMNS: Record<string, keyof typeof statColumns> = {
  download_complete: 'downloads',
  staged: 'staged',
  promoted: 'promoted',
  health_ok: 'healthOk',
  boot_failure: 'bootFailures',
  rolled_back: 'rollbacks',
};

const statColumns = {
  downloads: updateStats.downloads,
  staged: updateStats.staged,
  promoted: updateStats.promoted,
  healthOk: updateStats.healthOk,
  bootFailures: updateStats.bootFailures,
  rollbacks: updateStats.rollbacks,
};

/**
 * Device plane — unauthenticated, high-volume, cache-friendly. Serves the
 * SAME URL layout as static hosting (docs/protocol.md §7) so the SDK does not
 * distinguish modes; the answers are just dynamic: rollout bucketing, device
 * check-in tracking, ETag/304.
 */
export function registerDeviceRoutes(app: FastifyInstance, deps: DeviceRouteDeps): void {
  const { db, blobs } = deps;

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
    const key = bundleBlobKey(params['project'] ?? '', params['updateId'] ?? '');
    const stat = await blobs.stat(key);
    if (!stat) return reply.code(404).send({ error: 'unknown bundle' });

    const rangeMatch = /^bytes=(\d+)-$/.exec(request.headers.range ?? '');
    const start = rangeMatch ? Number(rangeMatch[1]) : 0;
    if (start > 0 && start >= stat.size) {
      return reply.code(416).send({ error: 'range out of bounds' });
    }
    return reply
      .code(start > 0 ? 206 : 200)
      .header('content-length', stat.size - start)
      .header('accept-ranges', 'bytes')
      .type('application/zip')
      .send(blobs.createReadStream(key, start));
  });

  app.post('/api/v1/events', async (request, reply) => {
    const parsed = deviceEventBatchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'invalid event batch', detail: parsed.error.issues[0]?.message });
    }

    for (const event of parsed.data) {
      const project = await findProject(db, event.project);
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

async function findProject(db: Db, slug: string): Promise<{ id: number } | null> {
  const rows = await db
    .select({ id: projects.id })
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
