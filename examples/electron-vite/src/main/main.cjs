// Example Electron main process wired to @electron-ota/electron.
// Reads electron-ota.config.json (created by `electron-ota init`) so the
// example is self-configuring: runtimeVersion, publicKey, and updateUrl all
// come from the same config the CLI publishes with.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { createElectronOtaUpdater } = require('@electron-ota/electron');

const projectRoot = path.join(__dirname, '..', '..');
const configFile = path.join(projectRoot, 'electron-ota.config.json');
if (!fs.existsSync(configFile)) {
  console.error(
    'No electron-ota.config.json — run "pnpm electron-ota init" in this directory first.',
  );
  app.exit(1);
  return;
}
const otaConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));

// Created before app ready so the privileged app:// scheme registers in time.
const updater = createElectronOtaUpdater({
  appVersion: app.getVersion(),
  runtimeVersion: otaConfig.runtimeVersion,
  channel: 'production',
  updateUrl: otaConfig.publicUrl,
  publicKey: otaConfig.keys.publicKey,
  // In a packaged app this would be path.join(process.resourcesPath, 'renderer');
  // in the unpackaged example it is the local Vite build output.
  embeddedBundlePath: path.join(projectRoot, 'dist', 'renderer'),
  healthCheckTimeoutMs: 10_000,
  maxBootAttempts: 2,
});

for (const event of [
  'checking',
  'update-available',
  'staged',
  'promoted',
  'rollback',
  'blacklisted',
  'failed',
]) {
  updater.on(event, (payload) => console.log(`[electron-ota] ${event}`, payload ?? ''));
}

app.whenReady().then(async () => {
  const started = await updater.start();
  console.log(
    `[electron-ota] booting ${started.mode}${started.updateId ? ` (${started.updateId})` : ''}${started.probation ? ' — PROBATION' : ''}`,
  );

  const win = new BrowserWindow({
    width: 720,
    height: 480,
    webPreferences: {
      preload: require.resolve('@electron-ota/electron/preload'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadURL(started.url);

  // Check on launch; stage automatically when something new is compatible.
  const check = await updater.checkForRendererUpdate();
  if (check.status === 'update-available') {
    await updater.downloadRendererUpdate();
    await updater.activateOnNextLaunch();
    console.log('[electron-ota] update staged — restart the app to apply');
  }
});

app.on('window-all-closed', () => app.quit());
