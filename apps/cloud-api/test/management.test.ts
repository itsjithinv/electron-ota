import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { and, eq } from 'drizzle-orm';

import {
  generateSigningKeyPair,
  sha256Hex,
  signManifest,
  signRollbackDirective,
  type UpdateManifest,
} from '@electron-ota/core';

import { deployments, projects } from '../src/db/schema';

import {
  deploy,
  manifestUrl,
  nextSequence,
  publishUpdate,
  seedProject,
  testApp,
} from './helpers';

describe('management plane: auth', () => {
  it('rejects missing/invalid tokens and enforces project scoping', async () => {
    const t = await testApp();
    await seedProject(t);

    expect((await t.app.inject({ url: '/api/v1/projects/acme' })).statusCode).toBe(401);
    expect(
      (
        await t.app.inject({
          url: '/api/v1/projects/acme',
          headers: { authorization: 'Bearer wrong' },
        })
      ).statusCode,
    ).toBe(401);

    // Mint a project token for acme, then try to use it on another project.
    const minted = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/tokens',
      headers: t.admin,
      payload: { name: 'ci' },
    });
    const { token } = minted.json() as { token: string };
    expect(token).toMatch(/^ota_/);

    const scoped = { authorization: `Bearer ${token}` };
    expect((await t.app.inject({ url: '/api/v1/projects/acme', headers: scoped })).statusCode).toBe(
      200,
    );

    await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: t.admin,
      payload: { slug: 'other', name: 'Other' },
    });
    expect(
      (await t.app.inject({ url: '/api/v1/projects/other', headers: scoped })).statusCode,
    ).toBe(403);
    // Project tokens cannot create projects.
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: '/api/v1/projects',
          headers: scoped,
          payload: { slug: 'third', name: 'Third' },
        })
      ).statusCode,
    ).toBe(403);
  });
});

describe('management plane: publish pipeline', () => {
  it('verifies uploads against the declared sha256', async () => {
    const t = await testApp();
    await seedProject(t);
    const zip = Buffer.from('real-bytes');
    await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates',
      headers: t.admin,
      payload: { updateId: 'update_x', sha256: sha256Hex(zip), size: zip.length },
    });
    const bad = await t.app.inject({
      method: 'PUT',
      url: '/api/v1/projects/acme/updates/update_x/bundle',
      headers: { ...t.admin, 'content-type': 'application/zip' },
      payload: Buffer.from('tampered-bytes'),
    });
    expect(bad.statusCode).toBe(422);
  });

  it('finalize re-verifies hash, blob, and signature against REGISTERED keys', async () => {
    const t = await testApp();
    await seedProject(t);
    const zip = Buffer.from('bundle-bytes');
    const sha256 = sha256Hex(zip);
    await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates',
      headers: t.admin,
      payload: { updateId: 'update_x', sha256, size: zip.length },
    });
    await t.app.inject({
      method: 'PUT',
      url: '/api/v1/projects/acme/updates/update_x/bundle',
      headers: { ...t.admin, 'content-type': 'application/zip' },
      payload: zip,
    });

    const manifest = {
      protocolVersion: 1 as const,
      updateId: 'update_x',
      projectId: 'acme',
      sequence: nextSequence(),
      rendererVersion: '1.0.0',
      runtimeCompatibility: { runtimeVersions: ['runtime-7'] as [string] },
      channel: 'production',
      entrypoint: 'index.html',
      bundle: { url: 'https://api.test/p/acme/u/update_x/bundle.zip', sha256, size: zip.length },
      createdAt: new Date().toISOString(),
    };

    // Signed by an UNREGISTERED key → rejected even though the signature is valid.
    const rogue = generateSigningKeyPair();
    const rogueSig = signManifest(manifest, { keyId: rogue.keyId, privateKey: rogue.privateKey });
    const rejected = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates/update_x/finalize',
      headers: t.admin,
      payload: { manifest, signature: rogueSig },
    });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.body).toContain('signature');

    // Signed by the registered key → accepted; further finalizes are refused.
    const signature = signManifest(manifest, {
      keyId: t.keys.keyId,
      privateKey: t.keys.privateKey,
    });
    const accepted = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates/update_x/finalize',
      headers: t.admin,
      payload: { manifest, signature },
    });
    expect(accepted.statusCode).toBe(200);
    const again = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates/update_x/finalize',
      headers: t.admin,
      payload: { manifest, signature },
    });
    expect(again.statusCode).toBe(409); // updates are immutable
  });

  it('refuses finalize when the manifest hash does not match the blob', async () => {
    const t = await testApp();
    await seedProject(t);
    const zip = Buffer.from('bundle-bytes');
    await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates',
      headers: t.admin,
      payload: { updateId: 'update_x', sha256: sha256Hex(zip), size: zip.length },
    });
    await t.app.inject({
      method: 'PUT',
      url: '/api/v1/projects/acme/updates/update_x/bundle',
      headers: { ...t.admin, 'content-type': 'application/zip' },
      payload: zip,
    });
    const manifest = {
      protocolVersion: 1 as const,
      updateId: 'update_x',
      projectId: 'acme',
      sequence: nextSequence(),
      rendererVersion: '1.0.0',
      runtimeCompatibility: { runtimeVersions: ['runtime-7'] as [string] },
      channel: 'production',
      entrypoint: 'index.html',
      bundle: {
        url: 'https://api.test/p/acme/u/update_x/bundle.zip',
        sha256: 'a'.repeat(64), // lies about the hash
        size: zip.length,
      },
      createdAt: new Date().toISOString(),
    };
    const signature = signManifest(manifest, {
      keyId: t.keys.keyId,
      privateKey: t.keys.privateKey,
    });
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates/update_x/finalize',
      headers: t.admin,
      payload: { manifest, signature },
    });
    expect(response.statusCode).toBe(422);
  });
});

describe('management plane: deployments', () => {
  it('promote supersedes, history stays immutable', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await publishUpdate(t, { updateId: 'update_2' });
    await deploy(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_2' });

    const list = await t.app.inject({
      url: '/api/v1/projects/acme/channels/production/deployments',
      headers: t.admin,
    });
    const rows = (list.json() as { deployments: { updateId: string | null; status: string }[] })
      .deployments;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ updateId: 'update_2', status: 'active' });
    expect(rows[1]).toMatchObject({ updateId: 'update_1', status: 'superseded' });
  });

  it('rollback returns to the previous update and devices follow', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await publishUpdate(t, { updateId: 'update_2' });
    await deploy(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_2' });

    const rollback = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/rollback',
      headers: t.admin,
      payload: { channel: 'production', runtimeVersion: 'runtime-7', reason: 'bad deploy' },
    });
    expect(rollback.statusCode).toBe(201);
    expect(rollback.json()).toMatchObject({ updateId: 'update_1', action: 'rollback' });

    const check = await t.app.inject({ url: manifestUrl() });
    expect((check.json() as { manifest?: { updateId: string } }).manifest?.updateId).toBe(
      'update_1',
    );
  });

  it('rollback-to-embedded requires a validly signed directive', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1' });

    const directiveBody = {
      type: 'rollBackToEmbedded' as const,
      projectId: 'acme',
      channel: 'production',
      reason: 'everything is broken',
      parameters: {
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
    };

    // Forged directive → refused.
    const rogue = generateSigningKeyPair();
    const forged = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/rollback',
      headers: t.admin,
      payload: {
        channel: 'production',
        runtimeVersion: 'runtime-7',
        directive: {
          ...directiveBody,
          signature: signRollbackDirective(directiveBody, {
            keyId: t.keys.keyId,
            privateKey: rogue.privateKey,
          }),
        },
      },
    });
    expect(forged.statusCode).toBe(422);

    // Properly signed → served verbatim to devices.
    const good = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/rollback',
      headers: t.admin,
      payload: {
        channel: 'production',
        runtimeVersion: 'runtime-7',
        directive: {
          ...directiveBody,
          signature: signRollbackDirective(directiveBody, {
            keyId: t.keys.keyId,
            privateKey: t.keys.privateKey,
          }),
        },
      },
    });
    expect(good.statusCode).toBe(201);
    const check = await t.app.inject({ url: manifestUrl() });
    expect((check.json() as { type: string }).type).toBe('rollBackToEmbedded');
  });

  it('rejects deploying a manifest whose sequence does not supersede the active one', async () => {
    const t = await testApp();
    await seedProject(t);
    const low = nextSequence();
    const high = nextSequence();
    await publishUpdate(t, { updateId: 'update_old', sequence: low });
    await publishUpdate(t, { updateId: 'update_new', sequence: high });
    await deploy(t, { updateId: 'update_new' });

    const regression = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/deployments',
      headers: t.admin,
      payload: { updateId: 'update_old', channel: 'production' },
    });
    expect(regression.statusCode).toBe(409);
    expect(regression.body).toContain('sequence');
    // The active deployment is untouched.
    const check = await t.app.inject({ url: manifestUrl() });
    expect((check.json() as { manifest?: { updateId: string } }).manifest?.updateId).toBe(
      'update_new',
    );
  });

  it('REGRESSION: rolling back twice never re-activates the bad update', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_a' });
    await publishUpdate(t, { updateId: 'update_b' });
    await deploy(t, { updateId: 'update_a' });
    await deploy(t, { updateId: 'update_b' });

    const first = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/rollback',
      headers: t.admin,
      payload: { channel: 'production', runtimeVersion: 'runtime-7', reason: 'b is bad' },
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ updateId: 'update_a' });

    // Second rollback must NOT resurrect update_b (it was rolled back) — the
    // only honest answer is "nothing left to roll back to".
    const second = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/rollback',
      headers: t.admin,
      payload: { channel: 'production', runtimeVersion: 'runtime-7', reason: 'again' },
    });
    expect(second.statusCode).toBe(422);
    expect(second.body).toContain('no previous update');

    const check = await t.app.inject({ url: manifestUrl() });
    expect((check.json() as { manifest?: { updateId: string } }).manifest?.updateId).toBe(
      'update_a',
    );
  });

  it('keeps exactly one active deployment per (channel, runtime) under concurrent writes', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await publishUpdate(t, { updateId: 'update_2' });

    const responses = await Promise.all([
      t.app.inject({
        method: 'POST',
        url: '/api/v1/projects/acme/deployments',
        headers: t.admin,
        payload: { updateId: 'update_1', channel: 'production' },
      }),
      t.app.inject({
        method: 'POST',
        url: '/api/v1/projects/acme/deployments',
        headers: t.admin,
        payload: { updateId: 'update_2', channel: 'production' },
      }),
    ]);
    // Every outcome is a clean 201 or a clean 409 — never a 5xx, never two actives.
    for (const response of responses) {
      expect([201, 409]).toContain(response.statusCode);
    }
    const [project] = await t.db.select().from(projects).where(eq(projects.slug, 'acme'));
    const active = await t.db
      .select()
      .from(deployments)
      .where(
        and(eq(deployments.projectId, project?.id as number), eq(deployments.status, 'active')),
      );
    expect(active).toHaveLength(1);

    // The DB itself enforces the invariant: a second 'active' row for the
    // same (project, channel, runtime) violates the unique partial index.
    await expect(
      t.db.insert(deployments).values({
        projectId: project?.id as number,
        channel: 'production',
        runtimeVersion: 'runtime-7',
        updateId: 'update_1',
        status: 'active',
        action: 'deploy',
      }),
    ).rejects.toThrow(/unique|duplicate/i);
  });

  it('refuses finalize when manifest.projectId does not match the project', async () => {
    const t = await testApp();
    await seedProject(t);
    const zip = Buffer.from('bundle-bytes');
    const sha256 = sha256Hex(zip);
    await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates',
      headers: t.admin,
      payload: { updateId: 'update_x', sha256, size: zip.length },
    });
    await t.app.inject({
      method: 'PUT',
      url: '/api/v1/projects/acme/updates/update_x/bundle',
      headers: { ...t.admin, 'content-type': 'application/zip' },
      payload: zip,
    });
    const manifest = {
      protocolVersion: 1 as const,
      updateId: 'update_x',
      projectId: 'someone-else', // signed for a different app
      sequence: nextSequence(),
      rendererVersion: '1.0.0',
      runtimeCompatibility: { runtimeVersions: ['runtime-7'] as [string] },
      channel: 'production',
      entrypoint: 'index.html',
      bundle: { url: 'https://api.test/p/acme/u/update_x/bundle.zip', sha256, size: zip.length },
      createdAt: new Date().toISOString(),
    };
    const signature = signManifest(manifest, {
      keyId: t.keys.keyId,
      privateKey: t.keys.privateKey,
    });
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates/update_x/finalize',
      headers: t.admin,
      payload: { manifest, signature },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('projectId');
  });

  it('registers binary release metadata', async () => {
    const t = await testApp();
    await seedProject(t);
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/releases',
      headers: t.admin,
      payload: {
        appVersion: '3.5.0',
        runtimeVersion: 'runtime-8',
        platform: 'darwin',
        arch: 'arm64',
        installerUrl: 'https://downloads.acme.dev/Acme-3.5.0.dmg',
      },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ appVersion: '3.5.0', runtimeVersion: 'runtime-8' });
  });

  it('lists binary releases newest first with channel filtering', async () => {
    const t = await testApp();
    await seedProject(t);
    const post = (payload: Record<string, unknown>) =>
      t.app.inject({
        method: 'POST',
        url: '/api/v1/projects/acme/releases',
        headers: t.admin,
        payload: {
          runtimeVersion: 'runtime-8',
          platform: 'darwin',
          arch: 'arm64',
          ...payload,
        },
      });
    await post({ appVersion: '3.5.0', installerUrl: 'https://dl.acme.dev/Acme-3.5.0.dmg' });
    await post({
      appVersion: '3.6.0-beta.1',
      installerUrl: 'https://dl.acme.dev/Acme-3.6.0-beta.1.dmg',
      channel: 'beta',
    });

    const all = await t.app.inject({
      url: '/api/v1/projects/acme/binary-releases',
      headers: t.admin,
    });
    expect(all.statusCode).toBe(200);
    const { releases } = all.json() as {
      releases: { appVersion: string; channel: string; createdAt: string }[];
    };
    expect(releases).toHaveLength(2);
    expect(releases[0]).toMatchObject({ appVersion: '3.6.0-beta.1', channel: 'beta' });
    expect(releases[1]).toMatchObject({ appVersion: '3.5.0', channel: 'production' });
    expect(releases[0]?.createdAt).toBeTruthy();

    const beta = await t.app.inject({
      url: '/api/v1/projects/acme/binary-releases?channel=beta',
      headers: t.admin,
    });
    const filtered = (beta.json() as { releases: { appVersion: string }[] }).releases;
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.appVersion).toBe('3.6.0-beta.1');
  });

  it('rotates the ingest token (old plaintext stops matching)', async () => {
    const t = await testApp();
    await seedProject(t);
    const original = t.ingestTokens['acme'];
    expect(original).toMatch(/^otai_/);
    const rotated = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/ingest-token/rotate',
      headers: t.admin,
    });
    expect(rotated.statusCode).toBe(201);
    const { ingestToken } = rotated.json() as { ingestToken: string };
    expect(ingestToken).toMatch(/^otai_/);
    expect(ingestToken).not.toBe(original);
  });
});

describe('management plane: presigned upload flow', () => {
  /**
   * In-memory blob store that presigns uploads, standing in for S3: the API
   * hands out a direct-to-store URL and must verify via /bundle/complete.
   */
  class PresigningMemoryStore {
    readonly objects = new Map<string, Buffer>();

    async put(key: string, data: Readable | Uint8Array): Promise<void> {
      if (data instanceof Readable) {
        const chunks: Buffer[] = [];
        for await (const chunk of data) chunks.push(Buffer.from(chunk as Uint8Array));
        this.objects.set(key, Buffer.concat(chunks));
      } else {
        this.objects.set(key, Buffer.from(data));
      }
    }

    async get(key: string, range?: { start: number; end?: number }) {
      const data = this.objects.get(key);
      if (!data) return null;
      const start = range?.start ?? 0;
      const end = Math.min(range?.end ?? data.length - 1, data.length - 1);
      if (start >= data.length || start > end) return null;
      const slice = data.subarray(start, end + 1);
      return { stream: Readable.from(slice), size: slice.length, totalSize: data.length };
    }

    async head(key: string) {
      const data = this.objects.get(key);
      return data ? { size: data.length } : null;
    }

    async delete(key: string): Promise<void> {
      this.objects.delete(key);
    }

    async createUploadUrl(key: string, opts: { contentType?: string }) {
      return {
        url: `https://blobs.example/${key}?signature=stub`,
        headers: { 'content-type': opts.contentType ?? 'application/zip' },
      };
    }
  }

  it('fs backend does NOT require completion (API PUT path)', async () => {
    const t = await testApp();
    await seedProject(t);
    const zip = Buffer.from('plain-fs-bytes');
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates',
      headers: t.admin,
      payload: { updateId: 'update_fs', sha256: sha256Hex(zip), size: zip.length },
    });
    const body = created.json() as { uploadUrl: string; requiresCompletion?: boolean };
    expect(body.requiresCompletion).toBeFalsy();
    expect(body.uploadUrl).toContain('/api/v1/projects/acme/updates/update_fs/bundle');
  });

  it('presigns, verifies via /bundle/complete, then finalizes', async () => {
    const store = new PresigningMemoryStore();
    const t = await testApp({ blobs: store });
    await seedProject(t);
    const zip = Buffer.from('presigned-bundle-bytes');
    const sha256 = sha256Hex(zip);

    const created = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates',
      headers: t.admin,
      payload: { updateId: 'update_p', sha256, size: zip.length },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as {
      uploadUrl: string;
      uploadHeaders?: Record<string, string>;
      requiresCompletion?: boolean;
      bundleUrl: string;
    };
    expect(body.requiresCompletion).toBe(true);
    expect(body.uploadUrl).toContain('https://blobs.example/');
    expect(body.uploadHeaders).toMatchObject({ 'content-type': 'application/zip' });

    // Finalize before completion is refused: the server has not verified the bytes.
    const manifest = {
      protocolVersion: 1 as const,
      updateId: 'update_p',
      projectId: 'acme',
      sequence: nextSequence(),
      rendererVersion: '1.0.0',
      runtimeCompatibility: { runtimeVersions: ['runtime-7'] as [string] },
      channel: 'production',
      entrypoint: 'index.html',
      bundle: { url: body.bundleUrl, sha256, size: zip.length },
      createdAt: new Date().toISOString(),
    };
    const signature = signManifest(manifest, {
      keyId: t.keys.keyId,
      privateKey: t.keys.privateKey,
    });
    // The "client" uploads straight to the store (what the presigned PUT does).
    store.objects.set('acme/u/update_p/bundle.zip', zip);
    const early = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates/update_p/finalize',
      headers: t.admin,
      payload: { manifest, signature },
    });
    expect(early.statusCode).toBe(422);
    expect(early.body).toContain('complete');

    const complete = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates/update_p/bundle/complete',
      headers: t.admin,
    });
    expect(complete.statusCode).toBe(200);
    expect(complete.json()).toMatchObject({ updateId: 'update_p', status: 'uploaded' });

    const finalized = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates/update_p/finalize',
      headers: t.admin,
      payload: { manifest, signature },
    });
    expect(finalized.statusCode).toBe(200);
  });

  it('completion deletes the blob and 400s on hash mismatch', async () => {
    const store = new PresigningMemoryStore();
    const t = await testApp({ blobs: store });
    await seedProject(t);
    const zip = Buffer.from('declared-bytes');
    await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates',
      headers: t.admin,
      payload: { updateId: 'update_bad', sha256: sha256Hex(zip), size: zip.length },
    });
    // Attacker (or corruption) put different bytes of the same length.
    store.objects.set('acme/u/update_bad/bundle.zip', Buffer.from('tampered-bytez'));

    const complete = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/updates/update_bad/bundle/complete',
      headers: t.admin,
    });
    expect(complete.statusCode).toBe(400);
    expect(store.objects.has('acme/u/update_bad/bundle.zip')).toBe(false);
  });
});

describe('management plane: envelope refresh (cloud rollback + sequence monotonicity)', () => {
  it('re-signed envelope with a fresh sequence is stored and served to devices', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await publishUpdate(t, { updateId: 'update_2' });
    await deploy(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_2' });

    const rollback = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/rollback',
      headers: t.admin,
      payload: { channel: 'production', runtimeVersion: 'runtime-7' },
    });
    expect(rollback.statusCode).toBe(201);

    // What the CLI does after a cloud rollback: fetch, re-sign, PUT.
    const stored = await t.app.inject({
      url: '/api/v1/projects/acme/updates/update_1/envelope',
      headers: t.admin,
    });
    expect(stored.statusCode).toBe(200);
    const storedManifest = (stored.json() as { manifest: UpdateManifest }).manifest;
    const refreshed = { ...storedManifest, sequence: nextSequence() };
    const signature = signManifest(refreshed, {
      keyId: t.keys.keyId,
      privateKey: t.keys.privateKey,
    });
    const put = await t.app.inject({
      method: 'PUT',
      url: '/api/v1/projects/acme/updates/update_1/envelope',
      headers: t.admin,
      payload: { manifest: refreshed, signature },
    });
    expect(put.statusCode).toBe(200);

    // Devices now receive update_1 with a sequence NEWER than update_2's,
    // so their lastAcceptedSequence watermark no longer blocks the rollback.
    const check = await t.app.inject({ url: manifestUrl() });
    const served = (check.json() as { manifest?: { updateId: string; sequence: number } })
      .manifest;
    expect(served?.updateId).toBe('update_1');
    expect(served?.sequence).toBe(refreshed.sequence);
  });

  it('refuses stale or equal sequences, different bytes, and untrusted signatures', async () => {
    const t = await testApp();
    await seedProject(t);
    const u1 = await publishUpdate(t, { updateId: 'update_1' });
    const sign = (m: typeof u1.manifest) =>
      signManifest(m, { keyId: t.keys.keyId, privateKey: t.keys.privateKey });

    // Equal sequence → 409 (must be strictly greater).
    const equal = { ...u1.manifest };
    expect(
      (
        await t.app.inject({
          method: 'PUT',
          url: '/api/v1/projects/acme/updates/update_1/envelope',
          headers: t.admin,
          payload: { manifest: equal, signature: sign(equal) },
        })
      ).statusCode,
    ).toBe(409);

    // Different bundle bytes → 422 (envelope refresh never swaps content).
    const swapped = {
      ...u1.manifest,
      sequence: nextSequence(),
      bundle: { ...u1.manifest.bundle, sha256: 'b'.repeat(64) },
    };
    expect(
      (
        await t.app.inject({
          method: 'PUT',
          url: '/api/v1/projects/acme/updates/update_1/envelope',
          headers: t.admin,
          payload: { manifest: swapped, signature: sign(swapped) },
        })
      ).statusCode,
    ).toBe(422);

    // Untrusted key → 422.
    const rogue = generateSigningKeyPair();
    const fresh = { ...u1.manifest, sequence: nextSequence() };
    expect(
      (
        await t.app.inject({
          method: 'PUT',
          url: '/api/v1/projects/acme/updates/update_1/envelope',
          headers: t.admin,
          payload: {
            manifest: fresh,
            signature: signManifest(fresh, { keyId: rogue.keyId, privateKey: rogue.privateKey }),
          },
        })
      ).statusCode,
    ).toBe(422);
  });
});
