# electron-ota quickstart (Vite renderer, static self-hosting)

Ship a renderer OTA update to a running Electron app in ~2 minutes, then ship
a deliberately broken one and watch it roll back automatically. Everything is
self-hosted: the "update server" is a static file tree.

All commands run in this directory. On Windows, run the `VITE_*=…` commands in
a POSIX shell (Git Bash) or set the variables manually.

## 0. Install (from the repo root)

```sh
pnpm install && pnpm build
cd examples/electron-vite
```

## 1. Initialize

```sh
pnpm exec electron-ota init --runtime runtime-1 --public-url http://localhost:8080
```

This writes `electron-ota.config.json`, generates an Ed25519 keypair, and
gitignores the private key. The example's main process reads runtime, public
key, and update URL from that config.

## 2. Build and run v1

```sh
pnpm build
pnpm start
```

You'll see **Renderer build: v1**, running from the embedded bundle, with a
green health check. Leave it running or quit — either is fine.

## 3. Serve the update tree and publish v2

In a second terminal:

```sh
pnpm serve:updates
```

In a third:

```sh
VITE_BUILD_LABEL=v2 pnpm build
pnpm exec electron-ota update --channel production --renderer-version 1.0.0-v2
```

Now start the app (or restart it): it checks the channel, downloads and
verifies v2, and logs `update staged — restart the app to apply`. Restart
once more — the window now shows **Renderer build: v2**, booted in probation,
promoted the moment the renderer called `markHealthy()`. Check
`pnpm exec electron-ota status` to see the channel history.

## 4. Ship a broken update — and watch the rollback

```sh
VITE_BUILD_LABEL=v3 pnpm build:broken
pnpm exec electron-ota update --channel production --renderer-version 1.0.0-v3-broken
```

Restart the app twice (first restart stages v3, second boots it):

- v3 renders "(broken)", throws, and never calls `markHealthy()`
- after `healthCheckTimeoutMs` (10s here) the watchdog fails the boot and the
  app relaunches — this counts the attempt
- the second failed boot exhausts `maxBootAttempts` (2): v3 is **discarded and
  blacklisted**, and the app boots v2 again — no user action, no reinstall

The console shows the `rollback` and `blacklisted` events, and even though the
channel still serves v3, the device refuses it (`status: blacklisted`).

## 5. Roll the channel back for everyone

```sh
pnpm exec electron-ota rollback production            # back to the previous update
# or abandon OTA state entirely with a signed directive:
pnpm exec electron-ota rollback production --to embedded --reason "bad deploy"
```

Devices that had v3 staged but never booted it discard it on their next
launch (stale-pending protection).

## Going to production

- Deploy `updates-site/` to any static host/CDN and set `publicUrl` to it.
- Sign in CI by setting `ELECTRON_OTA_PRIVATE_KEY` instead of shipping a key file.
- In your packaged app, `embeddedBundlePath` points at the renderer you ship
  in resources; bump `runtimeVersion` whenever main/preload/native code
  changes and ship a full binary update instead.
