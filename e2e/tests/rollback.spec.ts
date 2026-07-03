import { expect, test } from '@playwright/test';

import type { ElectronOtaUpdater } from '@electron-ota/electron';

import { Harness, appClosed, readEvents, waitFor } from '../helpers/harness';

type G = typeof globalThis & { __updater: ElectronOtaUpdater };

test('crashing bundle: auto-rollback after max boot attempts, then blacklist', async () => {
  const harness = new Harness({ maxBootAttempts: 2, healthCheckTimeoutMs: 1500 });
  await harness.setUp();
  try {
    await harness.publish({ updateId: 'update_bad', label: 'bad', behavior: 'no-health' });

    // Stage the bad update.
    const app1 = await harness.launchStarted();
    await app1.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
    await app1.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
    await app1.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());
    await app1.close();

    // Boot attempts 1 and 2: the bundle renders but never calls markHealthy();
    // the watchdog fires and the app exits without promoting.
    for (const attempt of [1, 2]) {
      const app = await harness.launchStarted();
      const closed = appClosed(app);
      await closed; // watchdog quits the app (probationFailureAction: quit)
      const state = await harness.readState();
      expect(state.pending?.updateId).toBe('update_bad');
      expect(state.pending?.bootAttempts).toBe(attempt);
      expect(state.current).toEqual({ type: 'embedded' }); // never promoted
    }

    // Boot 3: planBoot sees bootAttempts >= max → discard, blacklist, boot embedded.
    const app3 = await harness.launchStarted();
    const page = await app3.firstWindow();
    await expect.poll(() => page.title()).toContain('embedded');

    const state = await harness.readState();
    expect(state.pending).toBeNull();
    expect(state.current).toEqual({ type: 'embedded' });
    expect(state.blacklisted.map((b) => b.updateId)).toContain('update_bad');

    const events = (await readEvents(app3)).map((e) => e.event);
    expect(events).toEqual(expect.arrayContaining(['blacklisted', 'rollback']));

    // The server still offers the bad update — the device must refuse it.
    const recheck = await app3.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
    expect(recheck).toMatchObject({ status: 'blacklisted', updateId: 'update_bad' });
    await app3.close();
  } finally {
    await harness.tearDown();
  }
});

test('broken obfuscated bundle rolls back', async () => {
  const harness = new Harness({ maxBootAttempts: 1, healthCheckTimeoutMs: 1500 });
  await harness.setUp();
  try {
    await harness.publish({
      updateId: 'update_obfbad',
      label: 'obfbad',
      behavior: 'obfuscated-broken',
    });

    const app1 = await harness.launchStarted();
    await app1.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
    await app1.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
    await app1.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());
    await app1.close();

    const app2 = await harness.launchStarted();
    await appClosed(app2); // crashes probation, exits

    const app3 = await harness.launchStarted();
    const page = await app3.firstWindow();
    await expect.poll(() => page.title()).toContain('embedded');
    const state = await harness.readState();
    expect(state.blacklisted.map((b) => b.updateId)).toContain('update_obfbad');
    await app3.close();
  } finally {
    await harness.tearDown();
  }
});

test('developer rollback invalidates a stale pending update (no blacklist)', async () => {
  const harness = new Harness();
  await harness.setUp();
  try {
    await harness.publish({ updateId: 'update_2', label: 'v2' });

    const app1 = await harness.launchStarted();
    await app1.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
    await app1.evaluate(() => (globalThis as G).__updater.downloadRendererUpdate());
    await app1.evaluate(() => (globalThis as G).__updater.activateOnNextLaunch());
    await app1.close();
    expect((await harness.readState()).pending?.updateId).toBe('update_2');

    // Developer rolls the channel back before the device restarts.
    harness.serveCheckResponse({ type: 'noUpdate' });

    // Next launch checks the channel, sees update_2 is gone, discards pending
    // and boots the current (embedded) bundle instead of activating it.
    const app2 = await harness.launchStarted();
    const started = await app2.evaluate(
      () => (globalThis as unknown as { __started: unknown }).__started,
    );
    expect(started).toMatchObject({ mode: 'embedded', probation: false });

    await waitFor(async () =>
      (await readEvents(app2)).some((e) => e.event === 'pending-discarded'),
    );
    const state = await harness.readState();
    expect(state.pending).toBeNull();
    // Stale ≠ broken: the update may be re-offered later, so no blacklist.
    expect(state.blacklisted).toEqual([]);
    await app2.close();
  } finally {
    await harness.tearDown();
  }
});
