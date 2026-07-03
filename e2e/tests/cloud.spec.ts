import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import type { ElectronOtaUpdater } from '@electron-ota/electron';
import {
  loadConfig,
  runCloudRollback,
  runCloudSetup,
  runCloudUpdate,
  runInit,
  runLogin,
  saveConfig,
  type CliContext,
} from 'electron-ota';

import { Harness, readEvents, waitFor } from '../helpers/harness';
import { rendererFiles } from '../helpers/publish';

type G = typeof globalThis & { __updater: ElectronOtaUpdater };

const require_ = createRequire(import.meta.url);
const ADMIN_TOKEN = 'e2e-admin-token';

/**
 * Phase 4 exit gate: the full managed loop against a REAL cloud-api server
 * process — CLI publishes through the management plane, the app updates from
 * the device plane (same static URL layout, dynamic answers), telemetry
 * arrives, and a cloud rollback directive brings the fleet home.
 */
test('cloud mode: CLI publish → app updates → telemetry → cloud rollback', async () => {
  const api = await startCloudApi();
  const harness = new Harness();
  await harness.setUp();
  const projectDir = await fs.mkdtemp(path.join(path.dirname(harness.userData), 'cloud-project-'));
  const logs: string[] = [];
  const cli: CliContext = { cwd: projectDir, env: {}, log: (m) => logs.push(m) };

  try {
    // Developer setup: init, point config at the cloud, authenticate, create project.
    const config = await runInit({ project: 'acme', runtime: harness.runtimeVersion }, cli);
    const loaded = await loadConfig(cli);
    loaded.cloud = { apiUrl: api.url };
    await saveConfig(cli, loaded);
    await runLogin({ token: ADMIN_TOKEN }, cli);
    await runCloudSetup(cli);

    // Build + publish v2 at 100% rollout.
    const rendererDir = path.join(projectDir, 'dist', 'renderer');
    for (const [name, content] of Object.entries(rendererFiles('cloud-v2', 'healthy'))) {
      const file = path.join(rendererDir, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
    const published = await runCloudUpdate({ channel: 'production' }, cli);

    // The installed app: trusts the CLI key, updates from the cloud host.
    harness.overrides.publicKey = config.keys.publicKey;
    harness.overrides.updateUrl = `${api.url}/p/acme`;

    const app1 = await harness.launchStarted();
    const check = await app1.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
    expect(check).toMatchObject({ status: 'update-available' });
    await app1.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
    await app1.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());
    await app1.close();

    const app2 = await harness.launchStarted();
    const page = await app2.firstWindow();
    await expect.poll(() => page.title()).toBe('cloud-v2-healthy');
    await waitFor(async () => (await readEvents(app2)).some((e) => e.event === 'promoted'));
    await app2.close();
    expect((await harness.readState()).current).toMatchObject({ updateId: published.updateId });

    // Telemetry landed: the device checked in and fire-and-forget events aggregated.
    await waitFor(async () => {
      const stats = await fetchJson(`${api.url}/api/v1/projects/acme/stats`, ADMIN_TOKEN);
      const updateStats = (
        stats as { updates: { updateId: string; promoted: number }[] }
      ).updates.find((u) => u.updateId === published.updateId);
      return (
        (stats as { activeDevices: number }).activeDevices >= 1 && (updateStats?.promoted ?? 0) >= 1
      );
    });

    // Operator rolls the fleet back to embedded with a signed directive.
    await runCloudRollback({ channel: 'production', to: 'embedded', reason: 'bad deploy' }, cli);

    const app3 = await harness.launchStarted();
    const result = await app3.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
    expect(result).toMatchObject({ status: 'rolled-back-by-directive' });
    await app3.close();

    const app4 = await harness.launchStarted();
    const page4 = await app4.firstWindow();
    await expect.poll(() => page4.title()).toContain('embedded');
    await app4.close();
    expect((await harness.readState()).current).toEqual({ type: 'embedded' });
  } finally {
    api.child.kill('SIGTERM');
    await fs.rm(projectDir, { recursive: true, force: true });
    await fs.rm(api.dataDir, { recursive: true, force: true });
    await harness.tearDown();
  }
});

async function startCloudApi(): Promise<{ url: string; child: ChildProcess; dataDir: string }> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dataDir = await fs.mkdtemp(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cloud-data-'),
  );
  const entry = require_.resolve('cloud-api');
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      PUBLIC_URL: url,
      DATA_DIR: dataDir,
      ELECTRON_OTA_ADMIN_TOKEN: ADMIN_TOKEN,
    },
    stdio: 'pipe',
  });
  child.stderr?.on('data', (chunk: Buffer) =>
    console.error(`[cloud-api] ${chunk.toString().trim()}`),
  );

  await waitFor(
    async () => {
      try {
        const response = await fetch(`${url}/healthz`);
        return response.ok;
      } catch {
        return false;
      }
    },
    { timeoutMs: 30_000 },
  );
  return { url, child, dataDir };
}

async function fetchJson(url: string, token: string): Promise<unknown> {
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  return response.json();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}
