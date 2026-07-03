// Throwaway harness app: a minimal real Electron main process wired to the
// SDK exactly the way a production app would be. All configuration arrives
// via one env var so Playwright can model "the same installed app relaunching"
// by spawning this file repeatedly against the same userData directory.
'use strict';

const { app, BrowserWindow } = require('electron');
const { createElectronOtaUpdater } = require('@electron-ota/electron');

const cfg = JSON.parse(process.env.OTA_TEST_CONFIG);
app.setPath('userData', cfg.userData);

// Created before app ready so the privileged app:// scheme registers in time.
const updater = createElectronOtaUpdater({
  appVersion: cfg.appVersion,
  runtimeVersion: cfg.runtimeVersion,
  channel: cfg.channel,
  updateUrl: cfg.updateUrl,
  publicKey: cfg.publicKey,
  currentRendererVersion: cfg.currentRendererVersion || '1.0.0-embedded',
  embeddedBundlePath: cfg.embeddedBundlePath,
  healthCheckTimeoutMs: cfg.healthCheckTimeoutMs || 3000,
  maxBootAttempts: cfg.maxBootAttempts ?? 2,
  stalePendingCheckTimeoutMs: cfg.stalePendingCheckTimeoutMs || 2000,
  // Tests relaunch the app themselves; 'relaunch' would detach it from Playwright.
  probationFailureAction: 'quit',
  // Fake binary adapter for the runtime-incompatible → binary-update flow.
  ...(cfg.fakeBinaryVersion && {
    binaryUpdates: {
      checkForBinaryUpdate: async () => ({ available: true, version: cfg.fakeBinaryVersion }),
    },
  }),
});

// Exposed for electronApp.evaluate() from Playwright.
globalThis.__updater = updater;
globalThis.__events = [];
globalThis.__started = null;
globalThis.__startError = null;

for (const eventName of [
  'checking',
  'update-available',
  'no-update',
  'downloading',
  'verifying',
  'staged',
  'promoted',
  'rollback',
  'failed',
  'blacklisted',
  'pending-discarded',
  'binary-update-required',
]) {
  updater.on(eventName, (payload) => {
    globalThis.__events.push({ event: eventName, payload: payload ?? null });
  });
}

app.whenReady().then(async () => {
  try {
    const started = await updater.start();
    globalThis.__started = started;
    const win = new BrowserWindow({
      width: 600,
      height: 400,
      show: false,
      webPreferences: {
        preload: require.resolve('@electron-ota/electron/preload'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    await win.loadURL(started.url);
  } catch (error) {
    globalThis.__startError = String(error);
  }
});

app.on('window-all-closed', () => {
  // Keep the main process alive; tests close the app explicitly.
});
