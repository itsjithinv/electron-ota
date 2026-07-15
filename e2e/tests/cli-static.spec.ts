import fs from 'node:fs/promises';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import type { ElectronOtaUpdater } from '@electron-ota/electron';
import { runInit, runRollback, runUpdate, type CliContext } from '@electron-ota/cli';

import { Harness, readEvents, waitFor } from '../helpers/harness';
import { rendererFiles } from '../helpers/publish';

type G = typeof globalThis & { __updater: ElectronOtaUpdater };

/**
 * The Phase 3 exit gate as a machine check: a real app updates itself from a
 * static tree produced by the actual CLI (init → build renderer → update),
 * then a CLI rollback-to-embedded directive rolls the fleet back. No harness
 * synthetic signing — the CLI's keys, zip, manifests, and layout are what the
 * SDK consumes.
 */
test('full static-mode loop: CLI publish → app updates → CLI rollback → app returns to embedded', async () => {
  const harness = new Harness();
  await harness.setUp();

  // A throwaway "developer project" driven through the programmatic CLI.
  const projectDir = await fs.mkdtemp(path.join(path.dirname(harness.userData), 'cli-project-'));
  const logs: string[] = [];
  const cli: CliContext = { cwd: projectDir, env: {}, log: (m) => logs.push(m) };

  try {
    // dev: electron-ota init
    const config = await runInit(
      { project: 'acme', runtime: harness.runtimeVersion, publicUrl: harness.server.url },
      cli,
    );

    // dev: build the renderer (a healthy v2 bundle)
    const rendererDir = path.join(projectDir, 'dist', 'renderer');
    for (const [name, content] of Object.entries(rendererFiles('cli-v2', 'healthy'))) {
      const file = path.join(rendererDir, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }

    // dev: electron-ota update --channel production
    const published = await runUpdate({ channel: 'production' }, cli);

    // "deploy" the static tree to the update host
    await loadTreeIntoServer(harness, path.join(projectDir, 'updates-site'));

    // The installed app trusts the CLI-generated public key.
    harness.overrides.publicKey = config.keys.publicKey;

    // device: check → download → stage
    const app1 = await harness.launchStarted();
    const check = await app1.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
    expect(check).toMatchObject({ status: 'update-available' });
    if (check.status === 'update-available') {
      expect(check.manifest.updateId).toBe(published.updateId);
    }
    await app1.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
    await app1.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());
    await app1.close();

    // device: restart → probation → healthy → promoted
    const app2 = await harness.launchStarted();
    const page = await app2.firstWindow();
    await expect.poll(() => page.title()).toBe('cli-v2-healthy');
    await waitFor(async () => (await readEvents(app2)).some((e) => e.event === 'promoted'));
    await app2.close();
    expect((await harness.readState()).current).toMatchObject({ updateId: published.updateId });

    // dev: electron-ota rollback production --to embedded (signed directive)
    await runRollback({ channel: 'production', to: 'embedded', reason: 'bad-deploy' }, cli);
    await loadTreeIntoServer(harness, path.join(projectDir, 'updates-site'));

    // device: next check applies the signed directive…
    const app3 = await harness.launchStarted();
    const result = await app3.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
    expect(result).toMatchObject({ status: 'rolled-back-by-directive' });
    await app3.close();

    // …and the following launch boots the embedded bundle again.
    const app4 = await harness.launchStarted();
    const page4 = await app4.firstWindow();
    await expect.poll(() => page4.title()).toContain('embedded');
    await app4.close();
    expect((await harness.readState()).current).toEqual({ type: 'embedded' });
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
    await harness.tearDown();
  }
});

/** "Deploys" the CLI's static output by loading every file into the test server. */
async function loadTreeIntoServer(harness: Harness, treeRoot: string): Promise<void> {
  const entries = await fs.readdir(treeRoot, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const absolute = path.join(entry.parentPath, entry.name);
    const route = `/${path.relative(treeRoot, absolute).split(path.sep).join('/')}`;
    harness.server.setBuffer(route, await fs.readFile(absolute));
  }
}
