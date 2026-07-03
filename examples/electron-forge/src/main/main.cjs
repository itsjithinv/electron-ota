'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { createElectronOtaUpdater } = require('@electron-ota/electron');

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
  // Forge's extraResource lands the renderer in resources/renderer.
  embeddedBundlePath: app.isPackaged
    ? path.join(process.resourcesPath, 'renderer')
    : path.join(projectRoot, 'dist', 'renderer'),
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
  }
});

app.on('window-all-closed', () => app.quit());
