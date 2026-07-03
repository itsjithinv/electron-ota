import { describe, expect, it } from 'vitest';

import {
  generateSigningKeyPair,
  sha256Hex,
  signManifest,
  signRollbackDirective,
} from '@electron-ota/core';

import { deploy, manifestUrl, publishUpdate, seedProject, testApp } from './helpers';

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
      rendererVersion: '1.0.0',
      runtimeCompatibility: { runtimeVersions: ['runtime-7'] as [string] },
      channel: 'production',
      entrypoint: 'index.html',
      bundle: { url: 'http://api.test/p/acme/u/update_x/bundle.zip', sha256, size: zip.length },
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
      rendererVersion: '1.0.0',
      runtimeCompatibility: { runtimeVersions: ['runtime-7'] as [string] },
      channel: 'production',
      entrypoint: 'index.html',
      bundle: {
        url: 'http://api.test/p/acme/u/update_x/bundle.zip',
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
      reason: 'everything is broken',
      parameters: { issuedAt: new Date().toISOString() },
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
});
