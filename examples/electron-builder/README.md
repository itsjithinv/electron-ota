# electron-ota + electron-builder

Shows the two update paths working together:

- **Renderer OTA** (this repo's system) — UI-only changes, shipped in minutes
- **Full binary** (electron-builder + electron-updater) — shell changes:
  Electron version, main/preload code, native modules

## The wiring

1. [`electron-builder.yml`](electron-builder.yml) ships `dist/renderer` as
   `resources/renderer` via `extraResources` — that's the embedded fallback
   bundle the SDK boots when no OTA is active (and after rollback-to-embedded).
2. [`src/main/main.cjs`](src/main/main.cjs) points `embeddedBundlePath` at
   `process.resourcesPath/renderer` when packaged and passes
   `binaryUpdates: electronUpdaterAdapter()` so a too-old shell surfaces
   `binary-update-required` instead of silently skipping updates.

## Release flows

**Renderer-only change** (same runtime):

```sh
pnpm build:renderer
pnpm exec electron-ota update --channel production
```

**Shell change** (bump the runtime, ship a binary):

```sh
# 1. bump runtimeVersion in electron-ota.config.json (runtime-7 → runtime-8)
pnpm build:renderer
pnpm add -D electron-builder && pnpm exec electron-builder   # CI job in real life
# 2. upload installers wherever electron-updater's publish config points
pnpm exec electron-ota release-binary --version 3.5.0 --runtime runtime-8 \
  --platform darwin --arch arm64 --url https://downloads.acme.dev/desktop/Acme-3.5.0.dmg
# 3. future OTAs target --runtime runtime-8; old installs keep runtime-7 OTAs
#    (or see binary-update-required if you stop publishing for runtime-7)
```

Run `electron-ota init` here first (see the
[electron-vite example](../electron-vite/README.md) for the full quickstart —
this example focuses on the packaging integration; electron-builder itself is
left to `pnpm add -D electron-builder` to keep the workspace install light).
