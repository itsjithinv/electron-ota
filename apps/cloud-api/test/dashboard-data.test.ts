import { describe, expect, it } from 'vitest';

import { deploy, ingestHeaders, manifestUrl, publishUpdate, seedProject, testApp } from './helpers';

describe('dashboard data endpoints', () => {
  it('lists projects scoped to the token', async () => {
    const t = await testApp();
    await seedProject(t, 'acme');
    await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: t.admin,
      payload: { slug: 'other', name: 'Other' },
    });

    const asAdmin = await t.app.inject({ url: '/api/v1/projects', headers: t.admin });
    expect((asAdmin.json() as { projects: unknown[] }).projects).toHaveLength(2);

    const minted = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/tokens',
      headers: t.admin,
      payload: { name: 'ci' },
    });
    const { token } = minted.json() as { token: string };
    const asProject = await t.app.inject({
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${token}` },
    });
    const scoped = (asProject.json() as { projects: { slug: string }[] }).projects;
    expect(scoped).toHaveLength(1);
    expect(scoped[0]?.slug).toBe('acme');
  });

  it('lists channels with active deployments and device counts', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1', channel: 'production' });
    await deploy(t, { updateId: 'update_1', channel: 'preview', rolloutPercentage: 25 });
    await t.app.inject({ url: manifestUrl({ query: 'deviceId=d1' }) }); // production check-in

    const response = await t.app.inject({
      url: '/api/v1/projects/acme/channels',
      headers: t.admin,
    });
    const { channels } = response.json() as {
      channels: { channel: string; devices: number; active: { rolloutPercentage: number }[] }[];
    };
    expect(channels).toHaveLength(2);
    const production = channels.find((c) => c.channel === 'production');
    const preview = channels.find((c) => c.channel === 'preview');
    expect(production?.devices).toBe(1);
    expect(preview?.active[0]?.rolloutPercentage).toBe(25);
  });

  it('serves updates list with stats and update detail with device breakdown', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1' });

    // Two devices adopt; one reports a boot failure for the stats join.
    await t.app.inject({
      url: manifestUrl({ query: 'deviceId=d1&appVersion=3.4.2&currentUpdateId=update_1' }),
    });
    await t.app.inject({
      url: manifestUrl({ query: 'deviceId=d2&appVersion=3.4.3&currentUpdateId=update_1' }),
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: ingestHeaders(t),
      payload: [
        {
          project: 'acme',
          deviceId: 'd1',
          channel: 'production',
          updateId: 'update_1',
          type: 'boot_failure',
          timestamp: new Date().toISOString(),
        },
      ],
    });

    const list = await t.app.inject({ url: '/api/v1/projects/acme/updates', headers: t.admin });
    const { updates } = list.json() as {
      updates: { updateId: string; stats: { bootFailures: number } | null }[];
    };
    expect(updates[0]?.updateId).toBe('update_1');
    expect(updates[0]?.stats?.bootFailures).toBe(1);

    const detail = await t.app.inject({
      url: '/api/v1/projects/acme/updates/update_1',
      headers: t.admin,
    });
    const body = detail.json() as {
      adoption: { devices: number; totalDevices: number };
      breakdown: { platform: string; appVersion: string; count: number }[];
    };
    expect(body.adoption).toEqual({ devices: 2, totalDevices: 2 });
    expect(body.breakdown).toHaveLength(2); // two distinct appVersions
    expect(
      (await t.app.inject({ url: '/api/v1/projects/acme/updates/ghost', headers: t.admin }))
        .statusCode,
    ).toBe(404);
  });

  it('windowed health counts DISTINCT devices — a crash loop is one device', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1' });

    const now = new Date().toISOString();
    const event = (deviceId: string, type: string) => ({
      project: 'acme',
      deviceId,
      channel: 'production',
      updateId: 'update_1',
      type,
      timestamp: now,
    });
    // d1 and d2 promoted fine; d3 crash-loops 50 times; d4 fails signature checks twice.
    const batches: Record<string, unknown>[][] = [
      [event('d1', 'promoted'), event('d2', 'promoted'), event('d2', 'health_ok')],
      Array.from({ length: 50 }, () => event('d3', 'boot_failure')),
      [event('d4', 'verify_failure'), event('d4', 'verify_failure')],
    ];
    for (const payload of batches) {
      const response = await t.app.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: ingestHeaders(t),
        payload,
      });
      expect(response.statusCode).toBe(202);
    }

    const health = await t.app.inject({
      url: '/api/v1/projects/acme/health?windowDays=7',
      headers: t.admin,
    });
    expect(health.statusCode).toBe(200);
    const body = health.json() as {
      windowDays: number;
      health: {
        updateId: string;
        windowDays: number;
        devicesPromoted: number;
        devicesFailed: number;
        devicesVerifyFailed: number;
        failureRate: number | null;
      }[];
    };
    expect(body.windowDays).toBe(7);
    expect(body.health).toHaveLength(1);
    expect(body.health[0]).toEqual({
      updateId: 'update_1',
      windowDays: 7,
      devicesPromoted: 2, // d1 + d2, health_ok does not double-count d2
      devicesFailed: 1, // d3 counted ONCE despite 50 boot_failure events
      devicesVerifyFailed: 1, // d4 counted once
      failureRate: 1 / 3,
    });

    // All-time raw counters still tell the event-level story.
    const stats = await t.app.inject({ url: '/api/v1/projects/acme/stats', headers: t.admin });
    const raw = (stats.json() as { updates: { bootFailures: number }[] }).updates[0];
    expect(raw?.bootFailures).toBe(50);
  });

  it('health with no events reports an empty window (failureRate null path)', async () => {
    const t = await testApp();
    await seedProject(t);
    const health = await t.app.inject({
      url: '/api/v1/projects/acme/health',
      headers: t.admin,
    });
    expect(health.statusCode).toBe(200);
    expect((health.json() as { health: unknown[] }).health).toHaveLength(0);
  });

  it('breaks down shell (app) version adoption from device check-ins', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1' });
    await t.app.inject({ url: manifestUrl({ query: 'deviceId=d1&appVersion=3.4.2' }) });
    await t.app.inject({ url: manifestUrl({ query: 'deviceId=d2&appVersion=3.4.2' }) });
    await t.app.inject({ url: manifestUrl({ query: 'deviceId=d3&appVersion=3.5.0' }) });

    const response = await t.app.inject({
      url: '/api/v1/projects/acme/app-versions',
      headers: t.admin,
    });
    expect(response.statusCode).toBe(200);
    const { appVersions } = response.json() as {
      appVersions: { appVersion: string | null; count: number }[];
    };
    expect(appVersions[0]).toEqual({ appVersion: '3.4.2', count: 2 });
    expect(appVersions[1]).toEqual({ appVersion: '3.5.0', count: 1 });
  });

  it('serves the devices table with channel filtering', async () => {
    const t = await testApp();
    await seedProject(t);
    await publishUpdate(t, { updateId: 'update_1' });
    await deploy(t, { updateId: 'update_1' });
    await t.app.inject({ url: manifestUrl({ query: 'deviceId=d1' }) });
    await t.app.inject({ url: manifestUrl({ channel: 'preview', query: 'deviceId=d2' }) });

    const all = await t.app.inject({ url: '/api/v1/projects/acme/devices', headers: t.admin });
    expect((all.json() as { devices: unknown[] }).devices).toHaveLength(2);
    const filtered = await t.app.inject({
      url: '/api/v1/projects/acme/devices?channel=preview',
      headers: t.admin,
    });
    const rows = (filtered.json() as { devices: { deviceId: string }[] }).devices;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deviceId).toBe('d2');
  });
});
