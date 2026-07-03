'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { createElectronOtaUpdater, electronUpdaterAdapter } = require('@electron-ota/electron');

const projectRoot = path.join(__dirname, '..', '..');
const otaConfig = JSON.parse(
  fs.readFileSync(path.join(projectRoot, 'electron-ota.config.json'), 'utf8'),
);

const updater = createElectronOtaUpdater({
  appVersion: app.getVersion(),
  runtimeVersion: otaConfig.runtimeVersion,
  channel: 'production',
  updateUrl: otaConfig.publicUrl,
  publicKey: otaConfig.keys.publicKey,
  // Packaged: the renderer shipped via electron-builder's extraResources.
  // Unpackaged (development): the local build output.
  embeddedBundlePath: app.isPackaged
    ? path.join(process.resourcesPath, 'renderer')
    : path.join(projectRoot, 'dist', 'renderer'),
  // Full binary updates via your existing electron-updater setup. When a
  // renderer OTA needs a newer shell, checkForRendererUpdate() returns
  // { status: 'binary-update-required' } instead of failing silently.
  // Requires: pnpm add electron-updater
  ...(app.isPackaged && { binaryUpdates: electronUpdaterAdapter() }),
});

app.whenReady().then(async () => {
  const started = await updater.start();
  const win = new BrowserWindow({
    webPreferences: {
      preload: require.resolve('@electron-ota/electron/preload'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadURL(started.url);

  const check = await updater.checkForRendererUpdate();
  if (check.status === 'update-available') {
    await updater.downloadRendererUpdate();
    await updater.activateOnNextLaunch();
  } else if (check.status === 'binary-update-required') {
    console.log(`shell too old for latest renderer — binary ${check.binary.version} available`);
    // Hand off to electron-updater UI/flow of your choice, e.g.:
    // await updater.binaryUpdates.downloadBinaryUpdate(); dialog; quitAndInstall();
  }
});

app.on('window-all-closed', () => app.quit());
