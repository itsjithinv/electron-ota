import { describe, expect, it } from 'vitest';

import { verifyCheckResponse } from '@electron-ota/core';

import { deploy, manifestUrl, publishUpdate, seedProject, testApp } from './helpers';

describe('device plane: manifest checks', () => {
  it('404s unknown projects and serves noUpdate for empty channels', async () => {
    const t = await testApp();
    await seedProject(t);
    expect((await t.app.inject({ url: manifestUrl({ slug: 'ghost' }) })).statusCode).toBe(404);
    const empty = await t.app.inject({ url: manifestUrl() });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ type: 'noUpdate' });
  });

  it('serves a signed update the SDK verification pipeline accepts', async () => {
    const t = await testApp();
    await seedProject(t);
    const published = await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1' });

    const response = await t.app.inject({ url: manifestUrl() });
    expect(response.statusCode).toBe(200);
    const verdict = verifyCheckResponse(response.json(), [
      { keyId: t.keys.keyId, publicKey: t.keys.publicKey },
    ]);
    expect(verdict.ok).toBe(true);
    if (verdict.ok && verdict.response.type === 'update') {
      expect(verdict.response.manifest.updateId).toBe('update_1');
      expect(verdict.response.manifest.bundle.url).toContain('/p/acme/u/update_1/bundle.zip');
    }
    void published;
  });

  it('supports ETag: unchanged deployment answers 304', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1' });

    const first = await t.app.inject({ url: manifestUrl() });
    const etag = first.headers['etag'] as string;
    expect(etag).toBeTruthy();
    const second = await t.app.inject({ url: manifestUrl(), headers: { 'if-none-match': etag } });
    expect(second.statusCode).toBe(304);

    // Deployment changes → new body, old etag misses.
    await publishUpdate(t, { updateId: 'update_2' });
    await deploy(t, { updateId: 'update_2' });
    const third = await t.app.inject({ url: manifestUrl(), headers: { 'if-none-match': etag } });
    expect(third.statusCode).toBe(200);
  });

  it('filters runtime-incompatible deployments server-side', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_rt8', runtimeVersions: ['runtime-8'] });
    await deploy(t, { updateId: 'update_rt8' });
    // Device asks for runtime-7 — the deployment rows are per-runtime, so
    // nothing is active for runtime-7.
    const response = await t.app.inject({ url: manifestUrl() });
    expect(response.json()).toEqual({ type: 'noUpdate' });
  });

  it('answers noUpdate to a device already on the deployed update', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1' });
    const response = await t.app.inject({
      url: manifestUrl({ query: 'deviceId=d1&currentUpdateId=update_1' }),
    });
    expect(response.json()).toEqual({ type: 'noUpdate' });
  });

  it(
    'EXIT GATE: a 10% rollout deterministically serves ~10% of a simulated fleet',
    { timeout: 60_000 },
    async () => {
      const t = await testApp();
      await seedProject(t);
      await publishUpdate(t, { updateId: 'update_rollout' });
      await deploy(t, { updateId: 'update_rollout', rolloutPercentage: 10 });

      const fleet = 1000;
      const served = new Set<string>();
      for (let i = 0; i < fleet; i++) {
        const deviceId = `device-${i}`;
        const response = await t.app.inject({
          url: manifestUrl({ query: `deviceId=${deviceId}` }),
        });
        const body = response.json() as { type: string };
        if (body.type === 'update') served.add(deviceId);
      }
      // sha256 bucketing: expect 100 ± sampling noise.
      expect(served.size).toBeGreaterThan(60);
      expect(served.size).toBeLessThan(140);

      // Deterministic: the same fleet asks again, the same devices are served.
      for (const deviceId of ['device-1', 'device-2', 'device-3', 'device-42']) {
        const again = await t.app.inject({ url: manifestUrl({ query: `deviceId=${deviceId}` }) });
        expect((again.json() as { type: string }).type === 'update').toBe(served.has(deviceId));
      }

      // Widening to 100% includes everyone (monotonic).
      const list = await t.app.inject({
        url: '/api/v1/projects/acme/channels/production/deployments',
        headers: t.admin,
      });
      const active = (
        list.json() as { deployments: { id: number; status: string }[] }
      ).deployments.find((d) => d.status === 'active');
      await t.app.inject({
        method: 'PATCH',
        url: `/api/v1/projects/acme/deployments/${active?.id}`,
        headers: t.admin,
        payload: { rolloutPercentage: 100 },
      });
      const outsider = await t.app.inject({
        url: manifestUrl({ query: 'deviceId=device-unlucky' }),
      });
      expect((outsider.json() as { type: string }).type).toBe('update');
    },
  );

  it('devices without a deviceId are excluded from partial rollouts', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1', rolloutPercentage: 50 });
    const anonymous = await t.app.inject({ url: manifestUrl() });
    expect(anonymous.json()).toEqual({ type: 'noUpdate' });
  });

  it('records device check-ins for adoption metrics', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1' });
    await t.app.inject({ url: manifestUrl({ query: 'deviceId=d1&appVersion=3.4.2' }) });
    await t.app.inject({
      url: manifestUrl({ query: 'deviceId=d2&appVersion=3.4.2&currentUpdateId=update_1' }),
    });
    await t.app.inject({ url: manifestUrl({ query: 'deviceId=d1&appVersion=3.4.3' }) }); // upsert, not duplicate

    const stats = await t.app.inject({ url: '/api/v1/projects/acme/stats', headers: t.admin });
    expect((stats.json() as { activeDevices: number }).activeDevices).toBe(2);
  });
});

describe('device plane: bundles and events', () => {
  it('serves bundles with Range support', async () => {
    const t = await testApp();
    await seedProject(t);
    const { zip } = await publishUpdate(t, { updateId: 'update_1' });

    const full = await t.app.inject({ url: '/p/acme/u/update_1/bundle.zip' });
    expect(full.statusCode).toBe(200);
    expect(full.rawPayload.equals(zip)).toBe(true);

    const partial = await t.app.inject({
      url: '/p/acme/u/update_1/bundle.zip',
      headers: { range: 'bytes=4-' },
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.rawPayload.equals(zip.subarray(4))).toBe(true);

    expect((await t.app.inject({ url: '/p/acme/u/ghost/bundle.zip' })).statusCode).toBe(404);
  });

  it('ingests event batches and aggregates update stats', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });

    const now = new Date().toISOString();
    const event = (deviceId: string, type: string) => ({
      project: 'acme',
      deviceId,
      channel: 'production',
      updateId: 'update_1',
      type,
      timestamp: now,
    });
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/v1/events',
      payload: [
        event('d1', 'download_complete'),
        event('d1', 'staged'),
        event('d1', 'promoted'),
        event('d1', 'health_ok'),
        event('d2', 'download_complete'),
        event('d2', 'boot_failure'),
        event('d2', 'boot_failure'),
        event('d2', 'rolled_back'),
      ],
    });
    expect(response.statusCode).toBe(202);

    const stats = await t.app.inject({ url: '/api/v1/projects/acme/stats', headers: t.admin });
    const body = stats.json() as { updates: Record<string, unknown>[] };
    expect(body.updates[0]).toMatchObject({
      updateId: 'update_1',
      downloads: 2,
      staged: 1,
      promoted: 1,
      healthOk: 1,
      bootFailures: 2,
      rollbacks: 1,
    });
  });

  it('rejects malformed event batches but tolerates unknown projects', async () => {
    const t = await testApp();
    await seedProject(t);
    expect(
      (await t.app.inject({ method: 'POST', url: '/api/v1/events', payload: [{ nope: true }] }))
        .statusCode,
    ).toBe(400);
    const orphan = await t.app.inject({
      method: 'POST',
      url: '/api/v1/events',
      payload: [
        {
          project: 'ghost',
          deviceId: 'd1',
          channel: 'production',
          type: 'check',
          timestamp: new Date().toISOString(),
        },
      ],
    });
    expect(orphan.statusCode).toBe(202); // fire-and-forget: never fail the batch
  });
});
