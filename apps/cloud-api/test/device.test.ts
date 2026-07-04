import { describe, expect, it } from 'vitest';

import { verifyCheckResponse } from '@electron-ota/core';

import { deploy, ingestHeaders, manifestUrl, publishUpdate, seedProject, testApp } from './helpers';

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
  it('serves bundles with Range support and Content-Range headers', async () => {
    const t = await testApp();
    await seedProject(t);
    const { zip } = await publishUpdate(t, { updateId: 'update_1' });

    const full = await t.app.inject({ url: '/p/acme/u/update_1/bundle.zip' });
    expect(full.statusCode).toBe(200);
    expect(full.rawPayload.equals(zip)).toBe(true);
    expect(full.headers['accept-ranges']).toBe('bytes');

    // Open-ended range: bytes=4-
    const partial = await t.app.inject({
      url: '/p/acme/u/update_1/bundle.zip',
      headers: { range: 'bytes=4-' },
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.rawPayload.equals(zip.subarray(4))).toBe(true);
    expect(partial.headers['content-range']).toBe(`bytes 4-${zip.length - 1}/${zip.length}`);
    expect(partial.headers['accept-ranges']).toBe('bytes');

    // Bounded range: bytes=2-5 (inclusive)
    const bounded = await t.app.inject({
      url: '/p/acme/u/update_1/bundle.zip',
      headers: { range: 'bytes=2-5' },
    });
    expect(bounded.statusCode).toBe(206);
    expect(bounded.rawPayload.equals(zip.subarray(2, 6))).toBe(true);
    expect(bounded.headers['content-range']).toBe(`bytes 2-5/${zip.length}`);
    expect(Number(bounded.headers['content-length'])).toBe(4);

    // Out-of-bounds start → 416 with the total size.
    const overshoot = await t.app.inject({
      url: '/p/acme/u/update_1/bundle.zip',
      headers: { range: `bytes=${zip.length}-` },
    });
    expect(overshoot.statusCode).toBe(416);
    expect(overshoot.headers['content-range']).toBe(`bytes */${zip.length}`);

    // Unsupported form (suffix range) degrades to a full 200.
    const suffix = await t.app.inject({
      url: '/p/acme/u/update_1/bundle.zip',
      headers: { range: 'bytes=-5' },
    });
    expect(suffix.statusCode).toBe(200);
    expect(suffix.rawPayload.equals(zip)).toBe(true);

    expect((await t.app.inject({ url: '/p/acme/u/ghost/bundle.zip' })).statusCode).toBe(404);
  });

  it('serves bundles as immutable with a strong ETag and honors If-None-Match', async () => {
    const t = await testApp();
    await seedProject(t);
    const { manifest } = await publishUpdate(t, { updateId: 'update_1' });

    const first = await t.app.inject({ url: '/p/acme/u/update_1/bundle.zip' });
    expect(first.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const etag = first.headers['etag'] as string;
    expect(etag).toBe(`"${manifest.bundle.sha256}"`);

    const cached = await t.app.inject({
      url: '/p/acme/u/update_1/bundle.zip',
      headers: { 'if-none-match': etag },
    });
    expect(cached.statusCode).toBe(304);
    expect(cached.rawPayload.length).toBe(0);
  });

  it('302-redirects bundle downloads when the blob store has a public URL', async () => {
    const { FsBlobStore } = await import('../src/blob');
    const { mkdtemp } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ota-public-'));
    const fsStore = new FsBlobStore(dir);
    const store = Object.assign(fsStore, {
      publicUrl: (key: string) => `https://cdn.example/${key}`,
    });
    const t = await testApp({ blobs: store });
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });

    const response = await t.app.inject({ url: '/p/acme/u/update_1/bundle.zip' });
    expect(response.statusCode).toBe(302);
    expect(response.headers['location']).toBe('https://cdn.example/acme/u/update_1/bundle.zip');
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
      headers: ingestHeaders(t),
      payload: [
        event('d1', 'download_complete'),
        event('d1', 'staged'),
        event('d1', 'promoted'),
        event('d1', 'health_ok'),
        event('d2', 'download_complete'),
        event('d2', 'boot_failure'),
        event('d2', 'boot_failure'),
        event('d2', 'rolled_back'),
        event('d2', 'verify_failure'),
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
      verifyFailures: 1,
    });
  });

  it('records binary (full-app) update funnel events', async () => {
    const t = await testApp();
    await seedProject(t);
    const now = new Date().toISOString();
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: ingestHeaders(t),
      payload: [
        'binary_update_available',
        'binary_download_start',
        'binary_downloaded',
        'binary_install_started',
      ].map((type) => ({
        project: 'acme',
        deviceId: 'd1',
        channel: 'production',
        type,
        timestamp: now,
        details: { appVersion: '4.0.0' },
      })),
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ accepted: 4 });

    const { deviceEvents } = await import('../src/db/schema');
    const rows = await t.db.select({ type: deviceEvents.type }).from(deviceEvents);
    expect(rows.map((r) => r.type).sort()).toEqual([
      'binary_download_start',
      'binary_downloaded',
      'binary_install_started',
      'binary_update_available',
    ]);
  });

  it('requires the ingest token when the project has one', async () => {
    const t = await testApp();
    await seedProject(t);
    const payload = [
      {
        project: 'acme',
        deviceId: 'd1',
        channel: 'production',
        type: 'check',
        timestamp: new Date().toISOString(),
      },
    ];

    // No header, wrong token → 401.
    const missing = await t.app.inject({ method: 'POST', url: '/api/v1/events', payload });
    expect(missing.statusCode).toBe(401);
    const wrong = await t.app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { 'x-ota-ingest-token': 'otai_wrong' },
      payload,
    });
    expect(wrong.statusCode).toBe(401);

    // Correct token → accepted.
    const ok = await t.app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: ingestHeaders(t),
      payload,
    });
    expect(ok.statusCode).toBe(202);

    // Rotation invalidates the old token.
    const rotated = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/ingest-token/rotate',
      headers: t.admin,
    });
    const { ingestToken: fresh } = rotated.json() as { ingestToken: string };
    const stale = await t.app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: ingestHeaders(t), // pre-rotation plaintext
      payload,
    });
    expect(stale.statusCode).toBe(401);
    const renewed = await t.app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { 'x-ota-ingest-token': fresh },
      payload,
    });
    expect(renewed.statusCode).toBe(202);
  });

  it('keeps accepting unauthenticated events for legacy projects without a token', async () => {
    const t = await testApp();
    await seedProject(t);
    // Simulate a pre-ingest-token project: null out the stored hash.
    const { projects } = await import('../src/db/schema');
    const { eq } = await import('drizzle-orm');
    await t.db
      .update(projects)
      .set({ ingestTokenHash: null })
      .where(eq(projects.slug, 'acme'));

    const open = await t.app.inject({
      method: 'POST',
      url: '/api/v1/events',
      payload: [
        {
          project: 'acme',
          deviceId: 'd1',
          channel: 'production',
          type: 'check',
          timestamp: new Date().toISOString(),
        },
      ],
    });
    expect(open.statusCode).toBe(202);
  });

  it('rate-limits event ingestion per IP', async () => {
    const t = await testApp({ eventsRateLimit: { capacity: 3, refillPerMinute: 3 } });
    await seedProject(t);
    const payload = [
      {
        project: 'acme',
        deviceId: 'd1',
        channel: 'production',
        type: 'check',
        timestamp: new Date().toISOString(),
      },
    ];
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await t.app.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: ingestHeaders(t),
        payload,
      });
      statuses.push(response.statusCode);
    }
    expect(statuses.slice(0, 3)).toEqual([202, 202, 202]);
    expect(statuses[3]).toBe(429);
    expect(statuses[4]).toBe(429);
  });

  it('rejects malformed event batches but tolerates unknown projects', async () => {
    const t = await testApp();
    await seedProject(t);
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: '/api/v1/events',
          headers: ingestHeaders(t),
          payload: [{ nope: true }],
        })
      ).statusCode,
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
