// Electron Forge config for an electron-ota app.
module.exports = {
  packagerConfig: {
    // THE electron-ota integration point: ship the built renderer as the
    // embedded (factory fallback) bundle. Forge copies each extraResource
    // into the app's resources directory, so the SDK reads it from
    // path.join(process.resourcesPath, 'renderer').
    extraResource: ['./dist/renderer'],
  },
  rebuildConfig: {},
  makers: [
    { name: '@electron-forge/maker-zip', platforms: ['darwin', 'linux', 'win32'] },
    // Add maker-squirrel / maker-dmg / maker-deb as your platforms require.
  ],
};
