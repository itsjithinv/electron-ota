import fs from 'node:fs/promises';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import type { ElectronOtaUpdater } from '@electron-ota/electron';

import { Harness } from '../helpers/harness';

type G = typeof globalThis & { __updater: ElectronOtaUpdater };

let harness: Harness;
test.beforeEach(async () => {
  harness = new Harness();
  await harness.setUp();
});
test.afterEach(async () => {
  await harness.tearDown();
});

test('corrupt state.json boots the embedded bundle and quarantines the file', async () => {
  harness.serveCheckResponse({ type: 'noUpdate' });
  const otaDir = path.join(harness.userData, 'electron-ota');
  await fs.mkdir(otaDir, { recursive: true });
  await fs.writeFile(path.join(otaDir, 'state.json'), '{"schemaVersion": 1, "runtime… CORRUPT');

  const app = await harness.launchStarted();
  const started = await app.evaluate(
    () => (globalThis as unknown as { __started: unknown }).__started,
  );
  expect(started).toMatchObject({ mode: 'embedded', probation: false });
  const page = await app.firstWindow();
  await expect.poll(() => page.title()).toContain('embedded');
  await app.close();

  const files = await harness.stateFileDir();
  expect(files.some((f) => f.startsWith('state.json.corrupt-'))).toBe(true);
  const state = await harness.readState(); // rewritten, valid again
  expect(state.current).toEqual({ type: 'embedded' });
});

test('interrupted download resumes with a Range request', async () => {
  const update = await harness.publish({ updateId: 'update_big', label: 'big' });
  harness.server.cutNextRequestAfter(Math.floor(update.zip.length / 2));

  const app = await harness.launchStarted();
  await app.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());

  // First attempt dies mid-stream; the partial file survives.
  const firstError = await app.evaluate(async () => {
    try {
      await (globalThis as G).__updater.downloadRendererUpdate();
      return null;
    } catch (e) {
      return String(e);
    }
  });
  expect(firstError).not.toBeNull();
  const downloadsDir = path.join(harness.userData, 'electron-ota', 'downloads');
  const partials = await fs.readdir(downloadsDir);
  expect(partials).toContain('update_big.zip.partial');

  // Retry (fresh check resets the failed session) → resume → stage.
  await app.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  await app.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
  await app.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());
  await app.close();

  const bundleRequests = harness.server.requests.filter((r) => r.path.endsWith('bundle.zip'));
  expect(bundleRequests.length).toBeGreaterThanOrEqual(2);
  expect(bundleRequests.at(-1)?.range).toMatch(/^bytes=\d+-$/);
  expect((await harness.readState()).pending?.updateId).toBe('update_big');
});

test('manual rollbackToPrevious returns to the prior bundle and blacklists the demoted one', async () => {
  await harness.publish({ updateId: 'update_2', label: 'v2' });

  // Promote update_2 the normal way.
  const app1 = await harness.launchStarted();
  await app1.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  await app1.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
  await app1.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());
  await app1.close();
  const app2 = await harness.launchStarted();
  const page2 = await app2.firstWindow();
  await expect.poll(() => page2.title()).toBe('v2-healthy');

  // Developer-triggered rollback from the running app.
  await app2.evaluate(() => (globalThis as G).__updater.rollbackToPrevious('operator-requested'));
  await app2.close();

  const state = await harness.readState();
  expect(state.current).toEqual({ type: 'embedded' });
  expect(state.blacklisted.map((b) => b.updateId)).toContain('update_2');

  // Next launch boots embedded again.
  const app3 = await harness.launchStarted();
  const page3 = await app3.firstWindow();
  await expect.poll(() => page3.title()).toContain('embedded');
  await app3.close();
});
