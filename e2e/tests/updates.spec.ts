import { expect, test } from '@playwright/test';

import type { ElectronOtaUpdater } from '@electron-ota/electron';

import { Harness, readEvents, waitFor } from '../helpers/harness';

// Playwright's evaluate runs in the harness app's main process, where the
// updater instance is exposed on globalThis for test driving.
type G = typeof globalThis & { __updater: ElectronOtaUpdater };

let harness: Harness;
test.beforeEach(async () => {
  harness = new Harness();
  await harness.setUp();
});
test.afterEach(async () => {
  await harness.tearDown();
});

test('happy path: check → download → stage → restart → probation → healthy → promoted', async () => {
  await harness.publish({ updateId: 'update_2', label: 'v2' });

  // Launch 1: embedded bundle renders; stage the update.
  const app1 = await harness.launchStarted();
  const page1 = await app1.firstWindow();
  await expect.poll(() => page1.title()).toContain('embedded');

  const check = await app1.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  expect(check.status).toBe('update-available');
  await app1.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
  await app1.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());

  const stagedEvents = (await readEvents(app1)).map((e) => e.event);
  expect(stagedEvents).toEqual(
    expect.arrayContaining(['checking', 'update-available', 'downloading', 'verifying', 'staged']),
  );
  await app1.close();

  const stagedState = await harness.readState();
  expect(stagedState.pending?.updateId).toBe('update_2');
  expect(stagedState.current).toEqual({ type: 'embedded' });

  // Launch 2: pending boots in probation, marks healthy, gets promoted.
  const app2 = await harness.launchStarted();
  const started = await app2.evaluate(
    () => (globalThis as unknown as { __started: unknown }).__started,
  );
  expect(started).toMatchObject({ mode: 'update', updateId: 'update_2', probation: true });

  const page2 = await app2.firstWindow();
  await expect.poll(() => page2.title()).toBe('v2-healthy');
  await waitFor(async () => {
    const events = await readEvents(app2);
    return events.some((e) => e.event === 'promoted');
  });
  await app2.close();

  const promotedState = await harness.readState();
  expect(promotedState.current).toMatchObject({ type: 'update', updateId: 'update_2' });
  expect(promotedState.previous).toEqual({ type: 'embedded' });
  expect(promotedState.pending).toBeNull();

  // Launch 3: the promoted update boots directly, no probation.
  const app3 = await harness.launchStarted();
  const started3 = await app3.evaluate(
    () => (globalThis as unknown as { __started: unknown }).__started,
  );
  expect(started3).toMatchObject({ mode: 'update', updateId: 'update_2', probation: false });
  await app3.close();
});

test('obfuscated single-file bundle updates successfully (opaque bytes)', async () => {
  await harness.publish({ updateId: 'update_obf', label: 'obf', behavior: 'obfuscated-healthy' });

  const app1 = await harness.launchStarted();
  const check = await app1.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  expect(check.status).toBe('update-available');
  await app1.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
  await app1.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());
  await app1.close();

  const app2 = await harness.launchStarted();
  const page = await app2.firstWindow();
  await expect.poll(() => page.title()).toBe('obf-healthy');
  await waitFor(async () => (await readEvents(app2)).some((e) => e.event === 'promoted'));
  await app2.close();

  expect((await harness.readState()).current).toMatchObject({ updateId: 'update_obf' });
});

test('re-offered current update and getVersions bridge report correctly', async () => {
  const update = await harness.publish({ updateId: 'update_2', label: 'v2' });

  const app1 = await harness.launchStarted();
  await app1.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  await app1.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
  await app1.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());
  await app1.close();

  const app2 = await harness.launchStarted();
  const page = await app2.firstWindow();
  await expect.poll(() => page.title()).toBe('v2-healthy');

  // The server still offers update_2; the device already runs it.
  const recheck = await app2.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  expect(recheck.status).toBe('up-to-date');

  const versions = await page.evaluate(() =>
    // In the renderer, globalThis is window; the preload bridge lives there.
    (
      globalThis as unknown as { electronOta: { getVersions(): Promise<unknown> } }
    ).electronOta.getVersions(),
  );
  expect(versions).toMatchObject({
    channel: 'production',
    runtimeVersion: 'runtime-7',
    activeUpdateId: 'update_2',
    rendererVersion: update.manifest.rendererVersion,
  });
  await app2.close();
});
