import { createHash, randomBytes } from 'node:crypto';
import { Readable, Transform } from 'node:stream';

import { and, desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { sha256Hex, verifyManifestSignature, verifyPayload } from '@electron-ota/core';
import type { UpdateManifest } from '@electron-ota/core';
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
import { withTransaction, type Db } from '../db/client';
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

/** Largest accepted bundle on the direct API PUT path (streamed, not buffered). */
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024;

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
    // Event ingestion is OPEN by default: OTA runs on anonymous, numerous
    // devices that cannot hold a per-project secret (the app binary is
    // distributable, so any embedded token is trivially extractable). A
    // rate-limit already bounds abuse. Operators who want authenticated
    // telemetry opt in with POST .../ingest-token/rotate, which sets the hash
    // and starts enforcing the x-ota-ingest-token header.
    const [row] = await db.insert(projects).values(body.data).returning();
    if (!row) return reply.code(500).send({ error: 'insert failed' });
    const { ingestTokenHash: _hash, ...publicRow } = row;
    return reply.code(201).send(publicRow);
  });

  app.get('/api/v1/projects/:project', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const { ingestTokenHash: _hash, ...publicRow } = scope.project;
    return reply.send(publicRow);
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

  /** Mints a fresh device-event ingest token; the old one stops working. */
  app.post('/api/v1/projects/:project/ingest-token/rotate', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const ingestToken = newIngestToken();
    await db
      .update(projects)
      .set({ ingestTokenHash: sha256Hex(ingestToken) })
      .where(eq(projects.id, scope.project.id));
    return reply.code(201).send({ ingestToken });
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
        .set({ sha256, size, status: 'uploading' })
        .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)));
    }

    const key = bundleBlobKey(scope.project.slug, updateId);
    const bundleUrl = `${publicUrl}/p/${scope.project.slug}/u/${updateId}/bundle.zip`;

    // Direct-to-store upload when the blob store can presign (S3 & friends):
    // the client PUTs to the store, then MUST call .../bundle/complete so the
    // server can verify the stored bytes before the update becomes usable.
    const presigned = blobs.createUploadUrl
      ? await blobs.createUploadUrl(key, { contentType: 'application/zip' })
      : null;
    if (presigned) {
      return reply.code(201).send({
        uploadUrl: presigned.url,
        uploadMethod: 'PUT',
        ...(presigned.headers !== undefined && { uploadHeaders: presigned.headers }),
        requiresCompletion: true,
        bundleUrl,
      });
    }

    return reply.code(201).send({
      uploadUrl: `${publicUrl}/api/v1/projects/${scope.project.slug}/updates/${updateId}/bundle`,
      uploadMethod: 'PUT',
      bundleUrl,
    });
  });

  // Bundle upload endpoint (the FsBlobStore "presigned URL" equivalent).
  // The body is STREAMED through a sha256 hasher into the blob store — never
  // buffered in memory.
  app.put(
    '/api/v1/projects/:project/updates/:updateId/bundle',
    { bodyLimit: MAX_BUNDLE_BYTES },
    async (request, reply) => {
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
      if (row.status === 'ready')
        return reply.code(409).send({ error: 'update already finalized' });

      const body = request.body;
      if (!(body instanceof Readable) && !Buffer.isBuffer(body)) {
        return reply.code(400).send({ error: 'binary body required' });
      }
      const source = Buffer.isBuffer(body) ? Readable.from(body) : body;

      const hasher = createHash('sha256');
      let received = 0;
      const limit = row.size; // anything past the declared size is a mismatch
      const tap = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          if (received > limit) {
            callback(new BundleSizeExceededError());
            return;
          }
          hasher.update(chunk);
          callback(null, chunk);
        },
      });
      source.on('error', (error) => tap.destroy(error));
      // The blob store's pipeline consumes tap's first error; late errors
      // (e.g. the source still writing into an aborted tap) must not become
      // uncaught exceptions — absorb them and stop reading the request.
      tap.on('error', () => {
        source.unpipe(tap);
        source.resume();
      });

      const key = bundleBlobKey(scope.project.slug, updateId);
      try {
        await blobs.put(key, source.pipe(tap), {
          contentType: 'application/zip',
          contentLength: row.size,
        });
      } catch (error) {
        if (error instanceof BundleSizeExceededError) {
          return reply.code(422).send({ error: 'uploaded bytes exceed the declared size' });
        }
        throw error;
      }
      if (received !== row.size) {
        await blobs.delete(key);
        return reply.code(422).send({ error: 'uploaded bytes do not match the declared size' });
      }
      if (hasher.digest('hex') !== row.sha256) {
        await blobs.delete(key);
        return reply.code(422).send({ error: 'uploaded bytes do not match the declared sha256' });
      }
      await db
        .update(updates)
        .set({ status: 'uploaded' })
        .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)));
      return reply.code(200).send({ received });
    },
  );

  // Presigned-upload completion: the client PUT the bytes straight to the
  // object store, so the server now streams them back through a hasher and
  // verifies sha256 + size against the reserved update row.
  app.post(
    '/api/v1/projects/:project/updates/:updateId/bundle/complete',
    async (request, reply) => {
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
      if (!row) return reply.code(404).send({ error: 'create the update before completing' });
      if (row.status === 'ready')
        return reply.code(409).send({ error: 'update already finalized' });

      const key = bundleBlobKey(scope.project.slug, updateId);
      const blob = await blobs.get(key);
      if (!blob) return reply.code(400).send({ error: 'bundle blob not found — upload it first' });
      if (blob.totalSize !== row.size) {
        await blobs.delete(key);
        return reply
          .code(400)
          .send({ error: 'stored bundle size does not match the declared size' });
      }
      const hasher = createHash('sha256');
      for await (const chunk of blob.stream) hasher.update(chunk as Buffer);
      if (hasher.digest('hex') !== row.sha256) {
        await blobs.delete(key);
        return reply.code(400).send({ error: 'stored bundle does not match the declared sha256' });
      }
      await db
        .update(updates)
        .set({ status: 'uploaded' })
        .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)));
      return reply.code(200).send({ updateId, status: 'uploaded' });
    },
  );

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
    // The signed manifest names the project it belongs to; a manifest signed
    // for app X must never become servable under app Y's slug.
    if (manifest.projectId !== scope.project.slug) {
      return reply.code(400).send({
        error: `manifest.projectId "${manifest.projectId}" does not match project "${scope.project.slug}"`,
      });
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
    if (row.status !== 'uploaded') {
      return reply.code(422).send({
        error: 'bundle not verified — upload via PUT or call .../bundle/complete first',
      });
    }

    // The server re-verifies everything it can: manifest hash/size vs the
    // stored blob, and the signature against the project's REGISTERED keys.
    // It stores and serves; it can never mint.
    if (manifest.bundle.sha256 !== row.sha256 || manifest.bundle.size !== row.size) {
      return reply
        .code(422)
        .send({ error: 'manifest bundle hash/size do not match the uploaded blob' });
    }
    const blob = await blobs.head(bundleBlobKey(scope.project.slug, updateId));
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

  app.get('/api/v1/projects/:project/updates/:updateId/envelope', async (request, reply) => {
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
    if (!row) return reply.code(404).send({ error: 'no such update' });
    return reply.send({
      updateId: row.updateId,
      status: row.status,
      manifest: row.manifest,
      signature: row.signature,
    });
  });

  // Envelope refresh: rolling a channel back re-points it at an update whose
  // stored manifest carries an OLDER sequence, which devices that already
  // accepted the bad update's sequence will (correctly) refuse as a
  // downgrade. The server cannot re-sign — it holds no private key — so the
  // CLI re-signs the SAME manifest with a fresh sequence and submits it here.
  // Only the sequence may move, only forward, and only over identical bundle
  // bytes; everything else is pinned to the stored row.
  app.put('/api/v1/projects/:project/updates/:updateId/envelope', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const updateId = (request.params as Record<string, string>)['updateId'] ?? '';
    const body = finalizeUpdateRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message });
    const { manifest, signature } = body.data;
    if (manifest.updateId !== updateId) {
      return reply.code(400).send({ error: 'manifest.updateId does not match the URL' });
    }
    if (manifest.projectId !== scope.project.slug) {
      return reply.code(400).send({
        error: `manifest.projectId "${manifest.projectId}" does not match project "${scope.project.slug}"`,
      });
    }

    const row = (
      await db
        .select()
        .from(updates)
        .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)))
        .limit(1)
    )[0];
    if (!row) return reply.code(404).send({ error: 'no such update' });
    if (row.status !== 'ready') {
      return reply.code(422).send({ error: 'update is not finalized — nothing to refresh' });
    }
    if (manifest.bundle.sha256 !== row.sha256 || manifest.bundle.size !== row.size) {
      return reply
        .code(422)
        .send({ error: 'refreshed manifest must describe the same bundle bytes' });
    }
    const storedSequence = (row.manifest as { sequence?: number } | null)?.sequence ?? -1;
    if (manifest.sequence <= storedSequence) {
      return reply.code(409).send({
        error: `refreshed sequence ${manifest.sequence} must be greater than the stored ${storedSequence}`,
      });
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
      })
      .where(and(eq(updates.projectId, scope.project.id), eq(updates.updateId, updateId)));
    return reply.code(200).send({ updateId, sequence: manifest.sequence });
  });

  // --------------------------------------------------------------- deployments

  const supersedeActive = async (
    tx: Db,
    projectId: number,
    channel: string,
    runtimeVersion: string,
    status: 'superseded' | 'rolled_back',
  ) => {
    await tx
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

  /** Manifest sequence of the currently-active deployment's update, if any. */
  const activeSequence = async (
    tx: Db,
    projectId: number,
    channel: string,
    runtimeVersion: string,
  ): Promise<number | null> => {
    const active = (
      await tx
        .select({ updateId: deployments.updateId })
        .from(deployments)
        .where(
          and(
            eq(deployments.projectId, projectId),
            eq(deployments.channel, channel),
            eq(deployments.runtimeVersion, runtimeVersion),
            eq(deployments.status, 'active'),
          ),
        )
        .limit(1)
    )[0];
    if (!active?.updateId) return null;
    const update = (
      await tx
        .select({ manifest: updates.manifest })
        .from(updates)
        .where(and(eq(updates.projectId, projectId), eq(updates.updateId, active.updateId)))
        .limit(1)
    )[0];
    const manifest = update?.manifest as UpdateManifest | null | undefined;
    return typeof manifest?.sequence === 'number' ? manifest.sequence : null;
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
    const manifest = update.manifest as UpdateManifest;

    try {
      const rows = await withTransaction(db, async (tx) => {
        const inserted = [];
        for (const runtimeVersion of update.runtimeVersions ?? []) {
          // Anti-downgrade: devices refuse manifests with a sequence lower
          // than one already accepted, so serving one would strand the fleet.
          const current = await activeSequence(tx, scope.project.id, channel, runtimeVersion);
          if (current !== null && manifest.sequence <= current) {
            throw new SequenceRegressionError(runtimeVersion, manifest.sequence, current);
          }
          await supersedeActive(tx, scope.project.id, channel, runtimeVersion, 'superseded');
          const [row] = await tx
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
          inserted.push(row);
        }
        return inserted;
      });
      return reply.code(201).send({ deployments: rows });
    } catch (error) {
      if (error instanceof SequenceRegressionError) {
        return reply.code(409).send({
          error:
            `manifest sequence ${error.attempted} does not supersede the active deployment ` +
            `(sequence ${error.current}) for ${channel}/${error.runtimeVersion} — ` +
            're-sign the update with a higher sequence',
        });
      }
      if (isUniqueViolation(error)) {
        return reply
          .code(409)
          .send({ error: 'a concurrent deployment changed this channel — retry' });
      }
      throw error;
    }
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
      try {
        const row = await withTransaction(db, async (tx) => {
          await supersedeActive(tx, scope.project.id, channel, runtimeVersion, 'rolled_back');
          const [inserted] = await tx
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
          return inserted;
        });
        return reply.code(201).send(row);
      } catch (error) {
        if (isUniqueViolation(error)) {
          return reply
            .code(409)
            .send({ error: 'a concurrent deployment changed this channel — retry' });
        }
        throw error;
      }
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

    try {
      const row = await withTransaction(db, async (tx) => {
        await supersedeActive(tx, scope.project.id, channel, runtimeVersion, 'rolled_back');
        const [inserted] = await tx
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
        return inserted;
      });
      return reply.code(201).send(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        return reply
          .code(409)
          .send({ error: 'a concurrent deployment changed this channel — retry' });
      }
      throw error;
    }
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
    const { size: _size, ...columns } = body.data;
    const [row] = await db
      .insert(binaryReleases)
      .values({ projectId: scope.project.id, ...columns, channel: columns.channel ?? 'production' })
      .returning();
    return reply.code(201).send(row);
  });

  /** Registered binary releases, newest first (optionally per channel). */
  app.get('/api/v1/projects/:project/binary-releases', async (request, reply) => {
    const scope = await requireProject(request, reply);
    if (!scope) return;
    const query = request.query as { channel?: string };
    const where = query.channel
      ? and(
          eq(binaryReleases.projectId, scope.project.id),
          eq(binaryReleases.channel, query.channel),
        )
      : eq(binaryReleases.projectId, scope.project.id);
    const rows = await db
      .select()
      .from(binaryReleases)
      .where(where)
      .orderBy(desc(binaryReleases.id))
      .limit(200);
    return reply.send({
      releases: rows.map((row) => ({
        id: row.id,
        appVersion: row.appVersion,
        runtimeVersion: row.runtimeVersion,
        platform: row.platform,
        arch: row.arch,
        installerUrl: row.installerUrl,
        ...(row.sha512 !== null && { sha512: row.sha512 }),
        channel: row.channel ?? 'production',
        ...(row.notes !== null && { notes: row.notes }),
        createdAt: row.createdAt.toISOString(),
      })),
    });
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

class BundleSizeExceededError extends Error {
  constructor() {
    super('bundle exceeds declared size');
  }
}

class SequenceRegressionError extends Error {
  constructor(
    readonly runtimeVersion: string,
    readonly attempted: number,
    readonly current: number,
  ) {
    super('sequence regression');
  }
}

function isUniqueViolation(error: unknown): boolean {
  const candidates = [error, (error as { cause?: unknown } | null)?.cause];
  return candidates.some(
    (e) =>
      (e as { code?: string } | null)?.code === '23505' ||
      /unique constraint|duplicate key/i.test((e as { message?: string } | null)?.message ?? ''),
  );
}

function newIngestToken(): string {
  return `otai_${randomBytes(24).toString('base64url')}`;
}

/**
 * The update to roll back to: the most recent DISTINCT update in this
 * channel's history that is neither the currently-active one nor part of a
 * deployment that was itself rolled back — rolling back twice must never
 * re-activate the bad update.
 */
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
  const rolledBack = new Set(
    rows.filter((r) => r.status === 'rolled_back' && r.updateId).map((r) => r.updateId as string),
  );
  for (const row of rows) {
    if (row.status === 'rolled_back') continue;
    if (row.updateId && row.updateId !== activeId && !rolledBack.has(row.updateId)) {
      return row.updateId;
    }
  }
  return null;
}
