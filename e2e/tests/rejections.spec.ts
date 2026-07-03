import { expect, test } from '@playwright/test';

import type { ElectronOtaUpdater } from '@electron-ota/electron';

import { signManifest } from '@electron-ota/core';
import { Harness } from '../helpers/harness';
import { publishUpdate } from '../helpers/publish';

type G = typeof globalThis & { __updater: ElectronOtaUpdater };

let harness: Harness;
test.beforeEach(async () => {
  harness = new Harness();
  await harness.setUp();
});
test.afterEach(async () => {
  await harness.tearDown();
});

test('tampered zip is rejected by streaming sha256 and leaves nothing staged', async () => {
  const update = await harness.publish({ updateId: 'update_tampered', label: 'evil' });
  // Server swaps the bundle bytes after the manifest was signed.
  const tampered = Buffer.from(update.zip);
  const flipAt = tampered.length - 100;
  tampered[flipAt] = (tampered[flipAt] ?? 0) ^ 0xff;
  harness.server.setBuffer('/u/update_tampered/bundle.zip', tampered);

  const app = await harness.launchStarted();
  const check = await app.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  if (check.status !== 'update-available') console.log('UNEXPECTED CHECK:', JSON.stringify(check));
  expect(check.status).toBe('update-available');

  const error = await app.evaluate(async () => {
    try {
      await (globalThis as G).__updater.downloadRendererUpdate();
      return null;
    } catch (e) {
      return String(e);
    }
  });
  expect(error).toContain('does not match manifest');

  const state = await harness.readState();
  expect(state.pending).toBeNull();
  expect((await app.evaluate(() => (globalThis as G).__updater.getState())).session.status).toBe(
    'failed',
  );
  await app.close();
});

test('bad signature is rejected at check time', async () => {
  const update = await harness.publish({ updateId: 'update_forged', label: 'forged' });
  // Re-sign the manifest with an untrusted key but the trusted key's id —
  // exactly what a compromised CDN could try.
  const { generateSigningKeyPair } = await import('@electron-ota/core');
  const attackerKeys = generateSigningKeyPair();
  const forgedSignature = signManifest(update.manifest, {
    keyId: harness.keys.keyId,
    privateKey: attackerKeys.privateKey,
  });
  harness.serveCheckResponse({
    type: 'update',
    manifest: update.manifest,
    signature: forgedSignature,
  });

  const app = await harness.launchStarted();
  const check = await app.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  expect(check).toMatchObject({ status: 'error', code: 'bad-signature' });
  await app.close();
});

test('unknown signing key is rejected at check time', async () => {
  const attacker = await publishUpdate({
    updateId: 'update_unknownkey',
    label: 'unknown',
    behavior: 'healthy',
    channel: harness.channel,
    runtimeVersions: [harness.runtimeVersion],
    serverUrl: harness.server.url,
    keys: (await import('@electron-ota/core')).generateSigningKeyPair(),
  });
  harness.server.setBuffer('/u/update_unknownkey/bundle.zip', attacker.zip);
  harness.serveCheckResponse(attacker.checkResponse);

  const app = await harness.launchStarted();
  const check = await app.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  expect(check).toMatchObject({ status: 'error', code: 'unknown-key' });
  await app.close();
});

test('runtime-incompatible update is rejected (OTA needs runtime-8, shell is runtime-7)', async () => {
  await harness.publish({
    updateId: 'update_rt8',
    label: 'rt8',
    runtimeVersions: ['runtime-8'],
  });
  const app = await harness.launchStarted();
  const check = await app.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  expect(check).toMatchObject({ status: 'incompatible', reason: 'runtime-incompatible' });
  expect((await harness.readState()).pending).toBeNull();
  await app.close();
});

test('runtime-incompatible OTA consults the binary adapter → binary-update-required', async () => {
  harness.overrides.fakeBinaryVersion = '4.0.0';
  await harness.publish({
    updateId: 'update_rt8',
    label: 'rt8',
    runtimeVersions: ['runtime-8'],
  });
  const app = await harness.launchStarted();
  const check = await app.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  expect(check).toMatchObject({
    status: 'binary-update-required',
    reason: 'runtime-incompatible',
    binary: { version: '4.0.0' },
  });
  // Nothing is ever staged from an incompatible OTA, adapter or not.
  expect((await harness.readState()).pending).toBeNull();
  const events = await app.evaluate(
    () => (globalThis as unknown as { __events: { event: string }[] }).__events,
  );
  expect(events.map((e) => e.event)).toContain('binary-update-required');
  await app.close();
});

test('app-version-incompatible update is rejected', async () => {
  await harness.publish({
    updateId: 'update_appver',
    label: 'appver',
    appVersionRange: '>=9.0.0',
  });
  const app = await harness.launchStarted();
  const check = await app.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  expect(check).toMatchObject({ status: 'incompatible', reason: 'app-version-incompatible' });
  await app.close();
});

test('platform-mismatched update is rejected', async () => {
  const otherPlatform = process.platform === 'darwin' ? 'win32' : 'darwin';
  await harness.publish({
    updateId: 'update_plat',
    label: 'plat',
    platforms: [otherPlatform] as never,
  });
  const app = await harness.launchStarted();
  const check = await app.evaluate(() => (globalThis as G).__updater.checkForRendererUpdate());
  expect(check).toMatchObject({ status: 'incompatible', reason: 'platform-mismatch' });
  await app.close();
});
