import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { authenticate, canAccessProject, type AuthConfig, type AuthResult } from '../auth';
import type { Db } from '../db/client';
import { deployments, devices, projects, updateStats, updates } from '../db/schema';

export interface DashboardDataDeps {
  db: Db;
  auth: AuthConfig;
}

/**
 * Read endpoints backing the dashboard. Same auth model as the rest of the
 * management plane; strictly read-only aggregation over existing tables.
 */
export function registerDashboardDataRoutes(app: FastifyInstance, deps: DashboardDataDeps): void {
  const { db } = deps;

  const requireAuth = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<AuthResult | null> => {
    const auth = await authenticate(request, db, deps.auth);
    if (!auth) {
      await reply.code(401).send({ error: 'missing or invalid bearer token' });
      return null;
    }
    return auth;
  };

  const requireProject = async (request: FastifyRequest, reply: FastifyReply) => {
    const auth = await requireAuth(request, reply);
    if (!auth) return null;
    const slug = (request.params as Record<string, string>)['project'] ?? '';
    const rows = await db.select().from(projects).where(eq(projects.slug, slug)).limit(1);
    const project = rows[0];
    if (!project) {
      await reply.code(404).send({ error: `unknown project "${slug}"` });
      return null;
    }
    if (!canAccessProject(auth, project.id)) {
      await reply.code(403).send({ error: 'token is not scoped to this project' });
      return null;
    }
    return { auth, project };
  };

  /** Projects visible to this token (admin sees all). */
  app.get('/api/v1/projects', async (request, reply) => {
    const auth = await requireAuth(request, reply);
    if (!auth) return;
    const rows =
      auth.kind === 'admin'
        ? await db.select().from(projects).orderBy(projects.slug)
        : await db
            .select()
            .from(projects)
            .where(eq(projects.id, auth.projectId as number));
    return reply.send({ projects: rows });
  });

  /** Channels that have ever had a deployment, with their active state. */
  app.get('/api/v1/projects/:project/channels', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const rows = await db
      .select()
      .from(deployments)
      .where(and(eq(deployments.projectId, scope.project.id), eq(deployments.status, 'active')))
      .orderBy(deployments.channel);
    const deviceCounts = await db
      .select({ channel: devices.channel, count: sql<number>`count(*)::int` })
      .from(devices)
      .where(eq(devices.projectId, scope.project.id))
      .groupBy(devices.channel);
    const countByChannel = new Map(deviceCounts.map((r) => [r.channel, r.count]));
    const channels = new Map<string, { channel: string; devices: number; active: typeof rows }>();
    for (const row of rows) {
      const entry = channels.get(row.channel) ?? {
        channel: row.channel,
        devices: countByChannel.get(row.channel) ?? 0,
        active: [],
      };
      entry.active.push(row);
      channels.set(row.channel, entry);
    }
    return reply.send({ channels: [...channels.values()] });
  });

  /** Updates with stats, newest first — powers the failed-updates view. */
  app.get('/api/v1/projects/:project/updates', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const rows = await db
      .select()
      .from(updates)
      .where(eq(updates.projectId, scope.project.id))
      .orderBy(desc(updates.id))
      .limit(200);
    const stats = rows.length
      ? await db
          .select()
          .from(updateStats)
          .where(
            and(
              eq(updateStats.projectId, scope.project.id),
              inArray(
                updateStats.updateId,
                rows.map((r) => r.updateId),
              ),
            ),
          )
      : [];
    const statsById = new Map(stats.map((s) => [s.updateId, s]));
    return reply.send({
      updates: rows.map((row) => ({
        updateId: row.updateId,
        rendererVersion: row.rendererVersion,
        channel: row.channel,
        runtimeVersions: row.runtimeVersions,
        size: row.size,
        status: row.status,
        createdAt: row.createdAt,
        stats: statsById.get(row.updateId) ?? null,
      })),
    });
  });

  /** Update detail: stats + adoption + device breakdown by platform/arch/appVersion. */
  app.get('/api/v1/projects/:project/updates/:updateId', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const updateId = (request.params as Record<string, string>)['updateId'] ?? '';
    const row = (
      await db
        .select()
        .from(updates)
        .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)))
        .limit(1)
    )[0];
    if (!row) return reply.code(404).send({ error: 'unknown update' });

    const stats = (
      await db
        .select()
        .from(updateStats)
        .where(and(eq(updateStats.projectId, scope.project.id), eq(updateStats.updateId, updateId)))
        .limit(1)
    )[0];

    const [totalDevices] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(devices)
      .where(eq(devices.projectId, scope.project.id));
    const [adopted] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(devices)
      .where(and(eq(devices.projectId, scope.project.id), eq(devices.currentUpdateId, updateId)));
    const breakdown = await db
      .select({
        platform: devices.platform,
        arch: devices.arch,
        appVersion: devices.appVersion,
        count: sql<number>`count(*)::int`,
      })
      .from(devices)
      .where(and(eq(devices.projectId, scope.project.id), eq(devices.currentUpdateId, updateId)))
      .groupBy(devices.platform, devices.arch, devices.appVersion);

    return reply.send({
      updateId: row.updateId,
      rendererVersion: row.rendererVersion,
      channel: row.channel,
      runtimeVersions: row.runtimeVersions,
      size: row.size,
      sha256: row.sha256,
      status: row.status,
      createdAt: row.createdAt,
      manifest: row.manifest,
      stats: stats ?? null,
      adoption: { devices: adopted?.count ?? 0, totalDevices: totalDevices?.count ?? 0 },
      breakdown,
    });
  });

  /** Devices table (most recently seen first). */
  app.get('/api/v1/projects/:project/devices', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const query = request.query as { channel?: string; limit?: string };
    const limit = Math.min(Number(query.limit ?? 100) || 100, 500);
    const where = query.channel
      ? and(eq(devices.projectId, scope.project.id), eq(devices.channel, query.channel))
      : eq(devices.projectId, scope.project.id);
    const rows = await db
      .select()
      .from(devices)
      .where(where)
      .orderBy(desc(devices.lastSeenAt))
      .limit(limit);
    return reply.send({ devices: rows });
  });
}
