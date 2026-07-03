import { randomBytes } from 'node:crypto';

import { and, desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { sha256Hex, verifyManifestSignature, verifyPayload } from '@electron-ota/core';
import {
  binaryReleaseRequestSchema,
  createProjectRequestSchema,
  createUpdateRequestSchema,
  deployRequestSchema,
  finalizeUpdateRequestSchema,
  registerKeyRequestSchema,
  rollbackRequestSchema,
  rolloutPatchRequestSchema,
} from '@electron-ota/server-contract';

import { authenticate, canAccessProject, type AuthConfig, type AuthResult } from '../auth';
import type { BlobStore } from '../blob';
import { bundleBlobKey } from '../blob';
import type { Db } from '../db/client';
import {
  apiTokens,
  binaryReleases,
  deployments,
  devices,
  projects,
  signingKeys,
  updateStats,
  updates,
} from '../db/schema';

export interface ManagementRouteDeps {
  db: Db;
  blobs: BlobStore;
  auth: AuthConfig;
  /** Public base URL of this API, embedded in upload/bundle URLs. */
  publicUrl: string;
}

export function registerManagementRoutes(app: FastifyInstance, deps: ManagementRouteDeps): void {
  const { db, blobs, publicUrl } = deps;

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

  const loadProject = async (slug: string) => {
    const rows = await db.select().from(projects).where(eq(projects.slug, slug)).limit(1);
    return rows[0] ?? null;
  };

  const requireProject = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{ auth: AuthResult; project: typeof projects.$inferSelect } | null> => {
    const auth = await requireAuth(request, reply);
    if (!auth) return null;
    const slug = (request.params as Record<string, string>)['project'] ?? '';
    const project = await loadProject(slug);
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

  // ------------------------------------------------------------------ projects

  app.post('/api/v1/projects', async (request, reply) => {
    const auth = await requireAuth(request, reply);
    if (!auth) return;
    if (auth.kind !== 'admin') return reply.code(403).send({ error: 'admin token required' });
    const body = createProjectRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message });
    const existing = await loadProject(body.data.slug);
    if (existing) return reply.code(409).send({ error: 'project slug already exists' });
    const [row] = await db.insert(projects).values(body.data).returning();
    return reply.code(201).send(row);
  });

  app.get('/api/v1/projects/:project', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    return reply.send(scope.project);
  });

  // ------------------------------------------------------------ keys & tokens

  app.post('/api/v1/projects/:project/keys', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const body = registerKeyRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message });
    await db
      .insert(signingKeys)
      .values({
        projectId: scope.project.id,
        keyId: body.data.keyId,
        publicKey: body.data.publicKey,
      })
      .onConflictDoUpdate({
        target: [signingKeys.projectId, signingKeys.keyId],
        set: { publicKey: body.data.publicKey, status: 'active' },
      });
    return reply.code(201).send({ keyId: body.data.keyId });
  });

  app.post('/api/v1/projects/:project/tokens', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    if (scope.auth.kind !== 'admin') return reply.code(403).send({ error: 'admin token required' });
    const name = ((request.body as { name?: string } | null)?.name ?? 'ci').slice(0, 64);
    const token = `ota_${randomBytes(24).toString('base64url')}`;
    await db
      .insert(apiTokens)
      .values({ projectId: scope.project.id, name, tokenHash: sha256Hex(token) });
    // Shown exactly once; only the hash is stored.
    return reply.code(201).send({ token, name });
  });

  // ------------------------------------------------------------------- updates

  app.post('/api/v1/projects/:project/updates', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const body = createUpdateRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message });
    const { updateId, sha256, size } = body.data;

    const existing = await db
      .select({ id: updates.id, status: updates.status })
      .from(updates)
      .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)))
      .limit(1);
    if (existing[0]?.status === 'ready') {
      return reply
        .code(409)
        .send({ error: `update ${updateId} is already finalized (updates are immutable)` });
    }
    if (!existing[0]) {
      await db.insert(updates).values({ projectId: scope.project.id, updateId, sha256, size });
    } else {
      await db
        .update(updates)
        .set({ sha256, size })
        .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)));
    }

    return reply.code(201).send({
      uploadUrl: `${publicUrl}/api/v1/projects/${scope.project.slug}/updates/${updateId}/bundle`,
      uploadMethod: 'PUT',
      bundleUrl: `${publicUrl}/p/${scope.project.slug}/u/${updateId}/bundle.zip`,
    });
  });

  // Bundle upload endpoint (the FsBlobStore "presigned URL" equivalent).
  app.put('/api/v1/projects/:project/updates/:updateId/bundle', async (request, reply) => {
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
    if (!row) return reply.code(404).send({ error: 'create the update before uploading' });
    if (row.status === 'ready') return reply.code(409).send({ error: 'update already finalized' });

    const data = request.body as Buffer;
    if (!Buffer.isBuffer(data)) return reply.code(400).send({ error: 'binary body required' });
    if (sha256Hex(data) !== row.sha256) {
      return reply.code(422).send({ error: 'uploaded bytes do not match the declared sha256' });
    }
    await blobs.put(bundleBlobKey(scope.project.slug, updateId), data);
    return reply.code(200).send({ received: data.length });
  });

  app.post('/api/v1/projects/:project/updates/:updateId/finalize', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const updateId = (request.params as Record<string, string>)['updateId'] ?? '';
    const body = finalizeUpdateRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message });
    const { manifest, signature } = body.data;
    if (manifest.updateId !== updateId) {
      return reply.code(400).send({ error: 'manifest.updateId does not match the URL' });
    }

    const row = (
      await db
        .select()
        .from(updates)
        .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)))
        .limit(1)
    )[0];
    if (!row) return reply.code(404).send({ error: 'create + upload the update first' });
    if (row.status === 'ready') return reply.code(409).send({ error: 'update already finalized' });

    // The server re-verifies everything it can: manifest hash/size vs the
    // stored blob, and the signature against the project's REGISTERED keys.
    // It stores and serves; it can never mint.
    if (manifest.bundle.sha256 !== row.sha256 || manifest.bundle.size !== row.size) {
      return reply
        .code(422)
        .send({ error: 'manifest bundle hash/size do not match the uploaded blob' });
    }
    const blob = await blobs.stat(bundleBlobKey(scope.project.slug, updateId));
    if (!blob || blob.size !== row.size) {
      return reply
        .code(422)
        .send({ error: 'bundle blob missing or size mismatch — upload it first' });
    }
    const trustedKeys = await db
      .select({ keyId: signingKeys.keyId, publicKey: signingKeys.publicKey })
      .from(signingKeys)
      .where(and(eq(signingKeys.projectId, scope.project.id), eq(signingKeys.status, 'active')));
    const verdict = verifyManifestSignature(
      (request.body as { manifest: unknown }).manifest,
      signature,
      trustedKeys,
    );
    if (!verdict.ok) {
      return reply.code(422).send({ error: `manifest signature rejected: ${verdict.reason}` });
    }

    await db
      .update(updates)
      .set({
        manifest: (request.body as { manifest: unknown }).manifest,
        signature,
        rendererVersion: manifest.rendererVersion,
        channel: manifest.channel,
        runtimeVersions: [...manifest.runtimeCompatibility.runtimeVersions],
        status: 'ready',
      })
      .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)));
    return reply.code(200).send({ updateId, status: 'ready' });
  });

  // --------------------------------------------------------------- deployments

  const supersedeActive = async (
    projectId: number,
    channel: string,
    runtimeVersion: string,
    status: 'superseded' | 'rolled_back',
  ) => {
    await db
      .update(deployments)
      .set({ status, supersededAt: new Date() })
      .where(
        and(
          eq(deployments.projectId, projectId),
          eq(deployments.channel, channel),
          eq(deployments.runtimeVersion, runtimeVersion),
          eq(deployments.status, 'active'),
        ),
      );
  };

  app.post('/api/v1/projects/:project/deployments', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const body = deployRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message });
    const { updateId, channel, rolloutPercentage } = body.data;

    const update = (
      await db
        .select()
        .from(updates)
        .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)))
        .limit(1)
    )[0];
    if (!update || update.status !== 'ready') {
      return reply.code(422).send({ error: 'update not found or not finalized' });
    }

    const rows = [];
    for (const runtimeVersion of update.runtimeVersions ?? []) {
      await supersedeActive(scope.project.id, channel, runtimeVersion, 'superseded');
      const [row] = await db
        .insert(deployments)
        .values({
          projectId: scope.project.id,
          channel,
          runtimeVersion,
          updateId,
          rolloutPercentage,
          action: 'deploy',
          createdBy: scope.auth.name,
        })
        .returning();
      rows.push(row);
    }
    return reply.code(201).send({ deployments: rows });
  });

  app.patch('/api/v1/projects/:project/deployments/:id', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const body = rolloutPatchRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message });
    const id = Number((request.params as Record<string, string>)['id']);
    const [row] = await db
      .update(deployments)
      .set({ rolloutPercentage: body.data.rolloutPercentage })
      .where(
        and(
          eq(deployments.id, id),
          eq(deployments.projectId, scope.project.id),
          eq(deployments.status, 'active'),
        ),
      )
      .returning();
    if (!row) return reply.code(404).send({ error: 'no active deployment with that id' });
    return reply.send(row);
  });

  app.post('/api/v1/projects/:project/rollback', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const body = rollbackRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message });
    const { channel, runtimeVersion, toUpdateId, directive, reason } = body.data;

    if (directive) {
      // Verify the signed directive against registered keys before serving it.
      const trustedKeys = await db
        .select({ keyId: signingKeys.keyId, publicKey: signingKeys.publicKey })
        .from(signingKeys)
        .where(and(eq(signingKeys.projectId, scope.project.id), eq(signingKeys.status, 'active')));
      const { signature, ...unsigned } = directive;
      const verdict = verifyPayload(unsigned, signature, trustedKeys);
      if (!verdict.ok) {
        return reply.code(422).send({ error: `directive signature rejected: ${verdict.reason}` });
      }
      await supersedeActive(scope.project.id, channel, runtimeVersion, 'rolled_back');
      const [row] = await db
        .insert(deployments)
        .values({
          projectId: scope.project.id,
          channel,
          runtimeVersion,
          updateId: null,
          directive,
          action: 'rollback-to-embedded',
          reason: reason ?? directive.reason ?? null,
          createdBy: scope.auth.name,
        })
        .returning();
      return reply.code(201).send(row);
    }

    const targetId =
      toUpdateId ?? (await previousUpdateId(db, scope.project.id, channel, runtimeVersion));
    if (!targetId) {
      return reply.code(422).send({
        error: 'no previous update to roll back to — pass toUpdateId or a signed directive',
      });
    }
    const target = (
      await db
        .select()
        .from(updates)
        .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, targetId)))
        .limit(1)
    )[0];
    if (
      !target ||
      target.status !== 'ready' ||
      !(target.runtimeVersions ?? []).includes(runtimeVersion)
    ) {
      return reply
        .code(422)
        .send({ error: `update ${targetId} is not deployable for runtime ${runtimeVersion}` });
    }

    await supersedeActive(scope.project.id, channel, runtimeVersion, 'rolled_back');
    const [row] = await db
      .insert(deployments)
      .values({
        projectId: scope.project.id,
        channel,
        runtimeVersion,
        updateId: targetId,
        action: 'rollback',
        reason: reason ?? null,
        createdBy: scope.auth.name,
      })
      .returning();
    return reply.code(201).send(row);
  });

  app.get('/api/v1/projects/:project/channels/:channel/deployments', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const channel = (request.params as Record<string, string>)['channel'] ?? '';
    const rows = await db
      .select()
      .from(deployments)
      .where(and(eq(deployments.projectId, scope.project.id), eq(deployments.channel, channel)))
      .orderBy(desc(deployments.id))
      .limit(100);
    return reply.send({ deployments: rows });
  });

  // ------------------------------------------------------------ releases/stats

  app.post('/api/v1/projects/:project/releases', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const body = binaryReleaseRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message });
    const [row] = await db
      .insert(binaryReleases)
      .values({ projectId: scope.project.id, ...body.data })
      .returning();
    return reply.code(201).send(row);
  });

  app.get('/api/v1/projects/:project/stats', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const [deviceCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(devices)
      .where(eq(devices.projectId, scope.project.id));
    const stats = await db
      .select()
      .from(updateStats)
      .where(eq(updateStats.projectId, scope.project.id));
    return reply.send({ activeDevices: deviceCount?.count ?? 0, updates: stats });
  });
}

async function previousUpdateId(
  db: Db,
  projectId: number,
  channel: string,
  runtimeVersion: string,
): Promise<string | null> {
  const rows = await db
    .select({ updateId: deployments.updateId, status: deployments.status })
    .from(deployments)
    .where(
      and(
        eq(deployments.projectId, projectId),
        eq(deployments.channel, channel),
        eq(deployments.runtimeVersion, runtimeVersion),
      ),
    )
    .orderBy(desc(deployments.id));
  const activeId = rows.find((r) => r.status === 'active')?.updateId ?? null;
  for (const row of rows) {
    if (row.updateId && row.updateId !== activeId) return row.updateId;
  }
  return null;
}
