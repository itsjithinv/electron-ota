# electron-ota + Electron Forge

Same shape as the [electron-builder example](../electron-builder/README.md),
with Forge's packaging integration:

- [`forge.config.cjs`](forge.config.cjs) ships `dist/renderer` via
  `packagerConfig.extraResource` — the embedded fallback bundle the SDK boots
  when no OTA is active.
- [`src/main/main.cjs`](src/main/main.cjs) resolves `embeddedBundlePath` to
  `process.resourcesPath/renderer` when packaged.

```sh
pnpm exec electron-ota init                 # once
pnpm build:renderer
pnpm exec electron-ota update --channel production   # renderer OTA

# shell change? bump runtimeVersion, then package + register the binary:
pnpm add -D @electron-forge/cli @electron-forge/maker-zip
pnpm exec electron-forge make
pnpm exec electron-ota release-binary --version 3.5.0 --runtime runtime-8 \
  --platform darwin --arch arm64 --url https://downloads.acme.dev/Acme-3.5.0.zip
```

Forge itself is left to `pnpm add -D` to keep the workspace install light —
the configs here are the integration.
