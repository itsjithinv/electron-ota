# Getting started — from zero to your first rollback

This tutorial takes a developer who has never seen this project to a working
Electron app that updates itself over the air, survives a deliberately broken
release, and rolls a channel back — **entirely on your machine, no npm
publishing, no cloud account, no code signing certificates.**

Time: ~20 minutes. You need **Node.js ≥ 20** and **pnpm 9** (`corepack enable`).

> **Why clone a repo instead of `npm install`?** The `@electron-ota/*`
> packages are not published to npm yet. Until they are, your app lives inside
> this monorepo (under `examples/`) and uses `workspace:*` dependencies —
> which is also exactly how the shipped examples and the test suite work. See
> [Using it outside this repo](#using-it-outside-this-repo) for the tarball
> escape hatch.

---

## 0. Clone and build

```sh
git clone <this-repo> electron-ota && cd electron-ota
pnpm install
pnpm build          # builds core, SDK, CLI, server, dashboard
pnpm test           # optional: 181 tests should be green
```

## 1. Create your app

Create `examples/my-app/` with four files.

**`examples/my-app/package.json`**

```json
{
  "name": "my-app",
  "version": "1.0.0",
  "private": true,
  "main": "main.cjs",
  "scripts": {
    "start": "electron .",
    "serve:updates": "node serve-updates.mjs updates-site 8080",
    "typecheck": "echo skip",
    "test": "echo skip",
    "build": "echo 'renderer/ is served as-is'"
  },
  "devDependencies": {
    "@electron-ota/electron": "workspace:*",
    "electron": "^33.2.0",
    "electron-ota": "workspace:*"
  }
}
```

**`examples/my-app/main.cjs`** — the entire main-process integration:

```js
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { createElectronOtaUpdater } = require('@electron-ota/electron');

// Written by `electron-ota init` in step 2 — runtime, public key, update URL.
const ota = JSON.parse(fs.readFileSync(path.join(__dirname, 'electron-ota.config.json'), 'utf8'));

// Create BEFORE app is ready (the privileged app:// scheme registers early).
const updater = createElectronOtaUpdater({
  appVersion: app.getVersion(),
  runtimeVersion: ota.runtimeVersion,
  channel: 'production',
  updateUrl: ota.publicUrl,
  publicKey: ota.keys.publicKey,
  // In a packaged app: path.join(process.resourcesPath, 'renderer').
  // In this tutorial the source dir doubles as the embedded fallback bundle.
  embeddedBundlePath: path.join(__dirname, 'renderer'),
  healthCheckTimeoutMs: 10_000,
  maxBootAttempts: 2,
});

for (const e of ['update-available', 'staged', 'promoted', 'rollback', 'blacklisted', 'failed'])
  updater.on(e, (d) => console.log(`[ota] ${e}`, d ?? ''));

app.whenReady().then(async () => {
  const started = await updater.start(); // resolves the active bundle, plans the boot
  console.log(
    `[ota] booting ${started.mode}${started.updateId ? ` (${started.updateId})` : ''}${started.probation ? ' — PROBATION' : ''}`,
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
  await win.loadURL(started.url); // app://bundle/index.html

  const check = await updater.checkForRendererUpdate();
  if (check.status === 'update-available') {
    await updater.downloadRendererUpdate();
    await updater.activateOnNextLaunch();
    console.log('[ota] staged — restart to apply');
  }
});

app.on('window-all-closed', () => app.quit());
```

**`examples/my-app/renderer/index.html`**

```html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>my-app</title>
  </head>
  <body style="font-family: system-ui; margin: 3rem">
    <h1>my-app <span id="build">v1</span></h1>
    <p>Active update: <code id="active">…</code></p>
    <p id="health">waiting for health check…</p>
    <p id="staged"></p>
    <script src="./app.js"></script>
  </body>
</html>
```

**`examples/my-app/renderer/app.js`**

```js
(async () => {
  const versions = await window.electronOta.getVersions();
  document.getElementById('active').textContent = versions.activeUpdateId ?? 'embedded bundle';

  // THE line that makes updates safe: after your app's first meaningful
  // successful moment, declare it healthy. A staged update is only promoted
  // to "current" after this runs — no call, no promotion, automatic rollback.
  await window.electronOta.markHealthy();
  document.getElementById('health').textContent = '✓ healthy';

  window.electronOta.onUpdateStaged(
    (u) =>
      (document.getElementById('staged').textContent =
        `Update ${u.updateId} staged — restart to apply.`),
  );
})();
```

And a 25-line static file host, **`examples/my-app/serve-updates.mjs`** — this
is your "update server" (any web server or CDN plays this role in production):

```js
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const [root = 'updates-site', port = '8080'] = process.argv.slice(2);
const rootDir = path.resolve(root);
http
  .createServer((req, res) => {
    const file = path.join(rootDir, decodeURIComponent((req.url ?? '/').split('?')[0]));
    if (!file.startsWith(rootDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end('not found');
      return;
    }
    const size = fs.statSync(file).size;
    const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    const start = match ? Number(match[1]) : 0;
    res.writeHead(match ? 206 : 200, { 'content-length': size - start });
    fs.createReadStream(file, { start }).pipe(res);
    console.log(`${match ? 206 : 200} ${req.url}`);
  })
  .listen(Number(port), () => console.log(`serving ${rootDir} on http://localhost:${port}`));
```

Register the new workspace package:

```sh
pnpm install
```

## 2. Initialize electron-ota

```sh
cd examples/my-app
pnpm exec electron-ota init --project my-app --runtime runtime-1 \
  --renderer-dir renderer --public-url http://localhost:8080
```

This writes `electron-ota.config.json`, generates an **Ed25519 signing
keypair** (private key at `.electron-ota/keys/`, mode 600, gitignored
automatically), and prints the SDK snippet. Three things worth knowing now:

- **`runtime-1`** names your shell↔renderer contract. You'll bump it when
  main/preload/native code changes — that's the entire compatibility model.
  Read [the runtimeVersion guide](runtime-version.md) before your first real
  shell change.
- The **private key** signs updates; the **public key** (in the config, read
  by `main.cjs`) verifies them. Devices execute nothing you didn't sign.
- `publicUrl` is where installed apps will look for updates — your local
  static server for now.

## 3. First run — the embedded bundle

```sh
pnpm start
```

The window shows **my-app v1** running from the _embedded bundle_ (your
`renderer/` dir — in a packaged app this ships inside the installer as the
factory fallback). The console logs a failed update check — no server is
running yet, which is fine: offline apps just boot what they have.

## 4. Ship your first OTA update

Terminal 2 — start the update host:

```sh
pnpm serve:updates
```

Terminal 1 — change the renderer and publish:

```sh
sed -i '' 's/>v1</>v2</' renderer/index.html    # any edit; Linux: sed -i
pnpm exec electron-ota update --channel production --renderer-version 1.0.0-ui.2
```

The CLI zips `renderer/` deterministically, signs the manifest, verifies its
own signature the way an installed app would (a key mismatch fails the publish,
not your fleet), and writes the static tree to `updates-site/`.

Now run the app **twice**:

```sh
pnpm start   # run 1: checks, downloads, verifies, stages → "restart to apply"
pnpm start   # run 2: boots the update in PROBATION → renderer calls
             #        markHealthy() → [ota] promoted
```

Run 2's window shows **v2**. Check the state of the world:

```sh
pnpm exec electron-ota status
cat ~/Library/Application\ Support/my-app/electron-ota/state.json   # macOS
# Linux: ~/.config/my-app/…   Windows: %APPDATA%/my-app/…
```

`state.json` is the whole activation model: `current` points at your update,
`previous` at the embedded bundle. Updates never overwrite files — activation
is an atomic pointer swap, which is why rollback always works.

## 5. Ship a broken update — watch it roll back itself

Break the renderer so it renders but never declares itself healthy:

```sh
sed -i '' 's/>v2</>v3-broken</' renderer/index.html
echo 'throw new Error("boom");' > renderer/app.js
pnpm exec electron-ota update --channel production --renderer-version 1.0.0-ui.3
```

Run the app twice and then just watch — the recovery is automatic:

```sh
pnpm start   # stages v3; quit the window when you see "staged"
pnpm start   # boots v3 in PROBATION… and the app takes it from here:
             #   attempt 1: renderer throws, never calls markHealthy
             #              → watchdog (10s) fails the boot → app relaunches ITSELF
             #   attempt 2: same → maxBootAttempts (2) exhausted
             #   → [ota] rollback + blacklisted → boots v2, healthy again
```

(That self-relaunch is the default `probationFailureAction: 'relaunch'` — it
turns "white screen forever" into ~20 seconds of flicker followed by the last
good version.)

The app is back on **v2** with zero user action, and `state.json` now
blacklists the broken update — the server still offers v3, but this device
will refuse it forever (`status: blacklisted` on the next check). This
crash-loop → rollback → blacklist path is the product; it's also the most
heavily tested code in the repo.

## 6. Roll the channel back for everyone

Your device saved itself; now stop _other_ devices from ever seeing v3:

```sh
pnpm exec electron-ota rollback production            # → previous update (v2)
pnpm exec electron-ota status                         # history shows the rollback
# nuclear option — a SIGNED directive telling devices to abandon OTA state:
pnpm exec electron-ota rollback production --to embedded --reason "bad deploy"
```

Devices that had v3 _staged but not yet booted_ discard it on their next
launch (stale-pending protection). Restore service with
`pnpm exec electron-ota rollback production --to <v2-updateId>` (find the id
via `status`).

---

## 7. Plan real releases

You now know every mechanism. Here's the shape of a real release process:

**Channels.** `init` configures three: `development`, `preview`, `production`.
Point internal builds at `preview` (the `channel:` option in `main.cjs`), and
promote the _same signed update_ rather than rebuilding:

```sh
pnpm exec electron-ota update --channel preview --renderer-version 1.1.0-ui.1
# …test on preview builds…
pnpm exec electron-ota promote <updateId> --channel production
```

**Versioning convention.** `appVersion` (semver, the binary) and
`rendererVersion` (display string; `<appVersion>-ui.N` works well). Use
`--app-version-range ">=1.0.0 <2.0.0"` when an OTA needs a minimum binary.

**The decision tree for every change:**

| You changed…                                                      | Ship                                                                  |
| ----------------------------------------------------------------- | --------------------------------------------------------------------- |
| Renderer code/CSS/assets using only the existing preload bridge   | `electron-ota update` (minutes)                                       |
| main.cjs, preload, IPC channels, native modules, Electron version | Bump `runtimeVersion` → full binary → `electron-ota release-binary`   |
| Not sure                                                          | Treat it as a shell change — [runtime-version.md](runtime-version.md) |

The CLI backs this up: if your Electron version moved since the last publish
but `runtimeVersion` didn't, `update` prints a loud warning.

**Packaging for production.** Ship the renderer inside your installer as the
embedded fallback (electron-builder `extraResources` / forge `extraResource`
→ `embeddedBundlePath: path.join(process.resourcesPath, 'renderer')`) and
wire `binaryUpdates: electronUpdaterAdapter()` so out-of-date shells surface
`binary-update-required`. Complete configs: [examples/electron-builder](../../examples/electron-builder)
and [examples/electron-forge](../../examples/electron-forge). CI signs with
`ELECTRON_OTA_PRIVATE_KEY` (never commit the key file); `updates-site/`
deploys to any static host or CDN.

## 8. Optional: the cloud tier, still fully local

Everything above used static files. For **rollout percentages, adoption
metrics, and the dashboard**, run the server locally — same protocol, so your
app only changes its `updateUrl`:

```sh
# repo root, terminal 3 (embedded Postgres — no Docker needed):
DATA_DIR=/tmp/ota-data PORT=3000 ELECTRON_OTA_ADMIN_TOKEN=dev-admin-token \
DASHBOARD_DIR=apps/dashboard/dist node apps/cloud-api/dist/index.js
```

```sh
# in examples/my-app: add { "cloud": { "apiUrl": "http://localhost:3000" } }
# to electron-ota.config.json, then:
pnpm exec electron-ota login --token dev-admin-token
pnpm exec electron-ota cloud-setup
pnpm exec electron-ota update --channel production --rollout 10   # 10% canary!
pnpm exec electron-ota rollout production --percent 50
pnpm exec electron-ota status
```

Point `main.cjs`'s `updateUrl` at `http://localhost:3000/p/my-app`, and open
**http://localhost:3000** in a browser (sign in with `dev-admin-token`) for
the dashboard: channels, rollout slider, failure rates, and the rollback
button. `docker compose up` runs the same thing with real Postgres —
see [self-hosting.md](self-hosting.md).

## Using it outside this repo

Until the packages are on npmjs, **publish them to a local registry** and
install from there — the real `npm install` experience (bin linking, peer
deps, tarball contents), just pointed at localhost:

```sh
# in your electron-ota clone — terminal A:
pnpm registry:local        # Verdaccio on http://localhost:4873 (browse it!)
# terminal B:
pnpm publish:local         # publishes @electron-ota/* + electron-ota to it
```

Then in your own app, anywhere on your machine:

```sh
npm install --registry http://localhost:4873 @electron-ota/electron electron
npm install --registry http://localhost:4873 -D electron-ota
npx electron-ota init
```

Unknown packages (electron, react, anything) proxy through to npmjs
transparently, so the registry override is safe for the whole install. To
avoid repeating `--registry`, drop a `.npmrc` in your app:

```ini
registry=http://localhost:4873
```

Iterating on the packages themselves? Registries refuse to overwrite a
published version — after changing package code, either bump versions or
reset the local registry: `pnpm publish:local:reset` (wipes
`.verdaccio/storage`), restart it, republish.

<details>
<summary>Alternative: tarballs, no registry process</summary>

```sh
cd electron-ota && pnpm build
pnpm --filter @electron-ota/core --filter @electron-ota/electron --filter electron-ota pack --pack-destination /tmp/ota-pkgs
# in your app:
npm install /tmp/ota-pkgs/electron-ota-core-*.tgz /tmp/ota-pkgs/electron-ota-electron-*.tgz
npm install -D /tmp/ota-pkgs/electron-ota-0*.tgz
```

(`pnpm pack` rewrites `workspace:*` to real versions, so the tarballs are
self-consistent.)

</details>

Once published to npmjs for real, all of this becomes plain
`npm install @electron-ota/electron` + `npx electron-ota init`.

## Where to go next

- [The runtimeVersion guide](runtime-version.md) — read before your first shell change
- [Security model](security-model.md) — what signing does and doesn't protect
- [Self-hosting](self-hosting.md) · [Binary updates + MAS caveat](binary-updates.md)
- [examples/electron-vite](../../examples/electron-vite) — this tutorial with a real Vite renderer
- `pnpm --filter @electron-ota/e2e test:e2e` — 19 end-to-end scenarios, including everything you just did by hand
