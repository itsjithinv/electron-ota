# Getting started with electron-ota

This guide takes you from an empty folder to a real Electron app that:

- ships its UI (the **renderer**) as signed, over-the-air updates,
- health-checks every update and **rolls itself back automatically** if it's broken,
- can be rolled back **for your whole fleet** with one command,
- runs entirely on files you control — no account, no cloud service, no
  certificates — with an optional hosted tier if you later want rollout
  percentages, adoption metrics, and a dashboard.

Every command below is shown for **npm**, **yarn**, and **pnpm**. Pick one and
stick with it for the whole app.

Time: ~30 minutes. You need **Node.js ≥ 20**.

> **Status note.** `electron-ota` packages are pre-alpha and not yet published
> to npmjs.org. Step 1 below sets up a local package registry so every
> `npm install` / `yarn add` / `pnpm add` command works exactly as it will once
> the packages go public — you're learning the real workflow, not a
> throwaway one. When the packages ship to npmjs, skip step 1 entirely and
> everything else in this guide is unchanged.

---

## 0. What you're actually building (read this first)

electron-ota splits your app into two parts with different update paths:

- **The shell** — your compiled Electron binary: `main.js`, the preload
  script, native modules, the Electron version itself. It updates through a
  normal installer (electron-builder, electron-forge, whatever you already
  use).
- **The renderer** — your UI: HTML/CSS/JS, React/Vue/whatever framework,
  assets. This is what electron-ota updates **over the air**, in minutes,
  without an installer or app-store review.

The two are linked by an opaque string called `runtimeVersion` (e.g.
`runtime-1`). It names the contract between shell and renderer — the preload
bridge, IPC channels, native APIs. As long as the renderer only uses that
existing contract, it can be swapped freely. The moment a renderer needs
something new from the shell, that's a shell change, not a renderer OTA. This
one idea is the entire safety model; [runtime-version.md](runtime-version.md)
covers it in depth and is worth reading before your first real release.

Every OTA update is:

1. **Zipped** from your renderer's build output,
2. **Signed** with an Ed25519 private key that never leaves your machine/CI,
3. **Published** to a plain static file tree (or the optional cloud API),
4. **Downloaded, hash-verified, and signature-verified** by the app before
   anything runs,
5. **Staged**, then activated on next launch via an atomic pointer swap — no
   file is ever overwritten in place,
6. Booted in **probation**: your renderer must call `markHealthy()`, or after
   a couple of failed launches the app automatically reverts to the last good
   version and blacklists the broken update on that device.

Nothing about this requires a server: a directory of static files serves the
whole protocol. The optional cloud API adds percentage rollouts, fleet-wide
adoption/failure metrics, and a dashboard, but it can never sign code — it's a
convenience layer, not a trust boundary. More on that split in
[Self-hosting](self-hosting.md) and [Security model](security-model.md).

---

## 1. Get the packages onto your machine

Because the packages aren't on npmjs yet, run a local registry once (it also
transparently proxies every other package to the real npm registry, so this
is safe to leave running while you build your app).

In a clone of this repo:

```sh
git clone <this-repo> electron-ota-src && cd electron-ota-src
pnpm install
pnpm build              # builds core, SDK, CLI, server, dashboard
pnpm registry:local     # starts Verdaccio on http://localhost:4873 — leave this running
```

In a second terminal, from the same clone:

```sh
pnpm publish:local      # publishes @electron-ota/* to it
```

Browse `http://localhost:4873` to confirm `@electron-ota/cli`, `@electron-ota/core`,
and `@electron-ota/electron` are listed. You won't touch this clone again —
from here on you work in your own app directory, anywhere on disk.

Point your package manager at the local registry for your new app (do this
inside your app's folder once you create it in the next step):

```ini
# .npmrc, in your app's directory
registry=http://localhost:4873
```

`npm` and `pnpm` both read this file automatically. For Yarn Classic, either
add the same `.npmrc` (it's honored) or run
`yarn config set registry http://localhost:4873` inside the project.

## 2. Create your Electron app

```sh
mkdir my-app && cd my-app
```

<table><tr><th>npm</th><th>yarn</th><th>pnpm</th></tr>
<tr><td>

```sh
npm init -y
npm install -D electron
```

</td><td>

```sh
yarn init -y
yarn add -D electron
```

</td><td>

```sh
pnpm init
pnpm add -D electron
```

</td></tr></table>

Edit `package.json`:

```json
{
  "name": "my-app",
  "version": "1.0.0",
  "private": true,
  "main": "main.js",
  "scripts": {
    "start": "electron ."
  }
}
```

Create the smallest possible main process, `main.js`:

```js
const { app, BrowserWindow } = require('electron');

app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 800, height: 600 });
  win.loadFile('renderer/index.html');
});

app.on('window-all-closed', () => app.quit());
```

And a renderer, `renderer/index.html`:

```html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>my-app</title>
  </head>
  <body style="font-family: system-ui; margin: 3rem">
    <h1>my-app v1</h1>
  </body>
</html>
```

```sh
npm start   # or: yarn start / pnpm start
```

You should see a plain Electron window. This is a normal, un-OTA'd Electron
app — everything from here adds electron-ota on top of it without changing
this baseline.

## 3. Install electron-ota

You need two packages: the Electron SDK (runtime dependency — it runs inside
your shipped app) and the CLI (dev dependency — it only runs on your machine
and in CI).

<table><tr><th>npm</th><th>yarn</th><th>pnpm</th></tr>
<tr><td>

```sh
npm install @electron-ota/electron
npm install -D @electron-ota/cli
```

</td><td>

```sh
yarn add @electron-ota/electron
yarn add -D @electron-ota/cli
```

</td><td>

```sh
pnpm add @electron-ota/electron
pnpm add -D @electron-ota/cli
```

</td></tr></table>

`@electron-ota/cli` installs an `electron-ota` binary in `node_modules/.bin` — run
it with `npx electron-ota` (npm), `yarn electron-ota`, or
`pnpm exec electron-ota`.

## 4. Initialize electron-ota

```sh
npx electron-ota init --project my-app --runtime runtime-1 \
  --renderer-dir renderer --public-url http://localhost:8080
```

<details><summary>yarn / pnpm equivalents</summary>

```sh
yarn electron-ota init --project my-app --runtime runtime-1 \
  --renderer-dir renderer --public-url http://localhost:8080

pnpm exec electron-ota init --project my-app --runtime runtime-1 \
  --renderer-dir renderer --public-url http://localhost:8080
```

</details>

This single command does three things:

1. **Generates an Ed25519 signing keypair.** The private key is written to
   `.electron-ota/keys/` with file mode `600` and is auto-added to
   `.gitignore` — it must never be committed. The public key goes into your
   config so the app can verify updates.
2. **Writes `electron-ota.config.json`** — project slug, `runtimeVersion`,
   where your renderer build lives, where the CLI writes the update files
   (`updates-site/` by default), and the public URL your app will fetch
   updates from.
3. **Prints the SDK snippet** you need for `main.js` (see next step).

Open `electron-ota.config.json` — it's plain JSON you're expected to read and
edit, not a black box:

```jsonc
{
  "project": "my-app",
  "runtimeVersion": "runtime-1",
  "renderer": { "dir": "renderer", "entrypoint": "index.html" },
  "publicUrl": "http://localhost:8080",
  "static": { "out": "updates-site" },
  "keys": { "keyId": "…", "publicKey": "…", "privateKeyFile": ".electron-ota/keys/…" },
}
```

## 5. Wire the SDK into your main process

Replace `main.js`:

```js
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { createElectronOtaUpdater } = require('@electron-ota/electron');

// Config written by `electron-ota init`: runtimeVersion, public key, update URL.
const ota = JSON.parse(fs.readFileSync(path.join(__dirname, 'electron-ota.config.json'), 'utf8'));

// Must be created BEFORE app is ready — it registers a privileged app://
// scheme that Electron only accepts pre-ready.
const updater = createElectronOtaUpdater({
  appVersion: app.getVersion(),
  runtimeVersion: ota.runtimeVersion,
  channel: 'production',
  updateUrl: ota.publicUrl,
  publicKey: ota.keys.publicKey,
  // In a packaged app this becomes: path.join(process.resourcesPath, 'renderer')
  // — see "Packaging for production" below. For now, the source folder
  // doubles as the embedded (factory-fallback) bundle.
  embeddedBundlePath: path.join(__dirname, 'renderer'),
  healthCheckTimeoutMs: 10_000, // give the update 10s to call markHealthy()
  maxBootAttempts: 2, // 2 failed boots -> auto rollback + blacklist
});

// Optional but recommended: log every lifecycle event while you're learning it.
for (const e of ['update-available', 'staged', 'promoted', 'rollback', 'blacklisted', 'failed']) {
  updater.on(e, (d) => console.log(`[ota] ${e}`, d ?? ''));
}

app.whenReady().then(async () => {
  // Resolves which bundle is currently active (embedded, or a staged/promoted
  // OTA) and returns the app:// URL to load it from.
  const started = await updater.start();
  console.log(`[ota] booting ${started.mode}${started.probation ? ' — PROBATION' : ''}`);

  const win = new BrowserWindow({
    width: 800,
    height: 600,
    webPreferences: {
      // The preload exposes exactly three functions to the renderer:
      // markHealthy(), onUpdateStaged(), getVersions(). It cannot install,
      // stage, or roll back anything — the renderer can only *signal*.
      preload: require.resolve('@electron-ota/electron/preload'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadURL(started.url); // e.g. app://bundle/index.html

  // Ask the update server if a newer renderer exists for this channel + runtime.
  const check = await updater.checkForRendererUpdate();
  if (check.status === 'update-available') {
    await updater.downloadRendererUpdate(); // streamed + sha256-verified as it downloads
    await updater.activateOnNextLaunch(); // staged; takes effect on the NEXT app launch
    console.log('[ota] staged — restart to apply');
  }
});

app.on('window-all-closed', () => app.quit());
```

And update the renderer, `renderer/index.html`:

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

`renderer/app.js`:

```js
(async () => {
  const versions = await window.electronOta.getVersions();
  document.getElementById('active').textContent = versions.activeUpdateId ?? 'embedded bundle';

  // THE line that makes OTA safe. Call this only after your app has proven
  // it actually works — e.g. after your first successful API call or render.
  // A staged update is promoted from "pending" to "current" only after this
  // runs; skip it (or throw before it runs) and the app rolls itself back.
  await window.electronOta.markHealthy();
  document.getElementById('health').textContent = '✓ healthy';

  window.electronOta.onUpdateStaged(
    (u) =>
      (document.getElementById('staged').textContent =
        `Update ${u.updateId} staged — restart to apply.`),
  );
})();
```

## 6. First run — the embedded bundle

```sh
npm start
```

The window shows **my-app v1**, running from the **embedded bundle** — the
`renderer/` folder on disk right now, which is exactly what ships inside your
installer later as the factory-fallback copy. The console prints a failed
update check, which is expected: no update server is running yet, and an
offline app just boots what it already has. That's not an error state — it's
the whole point of shipping an embedded bundle.

## 7. Stand up an update host (your "no cloud" option)

electron-ota's default, no-account tier is a **plain directory of static
files**. Any web server, object storage bucket, or CDN that can serve files
over HTTP works — S3+CloudFront, nginx, Cloudflare Pages, GitHub Pages, a
Node `http.createServer`. There is no vendor lock-in and no service to sign
up for. Security never depends on the host serving these files: every byte is
already signed and hash-verified on your machine before it's written there,
so the host only needs to serve bytes reliably — it is not a trust boundary.

For local testing, a 25-line file server is enough. Create
`serve-updates.mjs`:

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
  })
  .listen(Number(port), () => console.log(`serving ${rootDir} on http://localhost:${port}`));
```

```json
// add to package.json "scripts"
"serve:updates": "node serve-updates.mjs updates-site 8080"
```

In production, skip this script entirely — just deploy the `updates-site/`
folder (produced in the next step) to whatever static host you already use,
and keep `publicUrl` in `electron-ota.config.json` pointed at it. That's the
entire self-hosting story for the static tier; see
[self-hosting.md](self-hosting.md) for the exact directory layout it writes.

Start it, in a second terminal:

```sh
npm run serve:updates
```

## 8. Ship your first OTA update

Change the renderer, then publish:

```sh
sed -i '' 's/>v1</>v2</' renderer/index.html   # macOS; Linux: sed -i 's/.../'
npx electron-ota update --channel production --renderer-version 1.0.0-ui.2
```

What this command does, in order:

1. **Zips** the `renderer/` directory deterministically (same input bytes →
   same zip bytes, so builds are reproducible).
2. **Signs** the manifest (which embeds the zip's sha256) with your private
   key, using Ed25519 over RFC 8785 canonical JSON.
3. **Verifies its own signature** the same way an installed app would — a key
   mismatch fails the publish on your machine, not silently in your fleet.
4. **Writes the static tree** to `updates-site/` — the channel manifest, the
   immutable per-update artifact, and the CLI's own history index (see
   [self-hosting.md](self-hosting.md) for the exact layout).

Now run the app **twice**:

```sh
npm start   # run 1: checks -> finds v2 -> downloads -> verifies -> stages ("restart to apply")
npm start   # run 2: boots v2 in PROBATION -> renderer calls markHealthy() -> [ota] promoted
```

Run 2's window shows **v2**. Inspect what happened:

```sh
npx electron-ota status
cat ~/Library/Application\ Support/my-app/electron-ota/state.json   # macOS
# Linux:   ~/.config/my-app/electron-ota/state.json
# Windows: %APPDATA%/my-app/electron-ota/state.json
```

`state.json` is the entire activation model in one file: `current` points at
the active bundle, `previous` at the one before it (initially the embedded
bundle). Updates are never edited or overwritten in place — activation is an
atomic pointer swap over immutable, already-verified directories, which is
exactly why rollback always works and can never leave you with a half-applied
update.

## 9. Ship a broken update — watch it roll back on its own

This is the property that makes OTA safe to ship without a review process:
break the renderer so it loads but never reports itself healthy.

```sh
sed -i '' 's/>v2</>v3-broken</' renderer/index.html
echo 'throw new Error("boom");' > renderer/app.js
npx electron-ota update --channel production --renderer-version 1.0.0-ui.3
```

Run the app twice and watch the console — recovery is automatic, no user
action required:

```sh
npm start   # stages v3; quit the window once you see "staged"
npm start   # boots v3 in PROBATION, and from here the SDK drives itself:
            #   attempt 1: renderer throws before calling markHealthy()
            #              -> the 10s watchdog times out -> the app relaunches itself
            #   attempt 2: same failure -> maxBootAttempts (2) exhausted
            #   -> [ota] rollback, then [ota] blacklisted -> boots v2, healthy again
```

The self-relaunch is the default `probationFailureAction: 'relaunch'` —
roughly 20 seconds of visible flicker, then the last known-good version, with
zero support ticket. Set `probationFailureAction: 'quit'` if you'd rather
handle the relaunch yourself.

The device is back on **v2**, and `state.json` now blacklists v3's updateId:
the server will still offer v3 to other devices, but _this_ device refuses it
forever (`electron-ota status` / a future check will show `blacklisted`).
Crash-loop → automatic rollback → blacklist is the core safety guarantee of
this project, and it's the most heavily tested code path in the repo.

## 10. Roll the channel back for everyone

An individual device recovers on its own (step 9). To stop _other_ devices
from ever receiving v3:

```sh
npx electron-ota rollback production              # -> previous update (v2)
npx electron-ota status                            # history now shows the rollback

# the "nuclear option" — a SIGNED directive telling every device to abandon
# all OTA state and boot the binary's embedded bundle:
npx electron-ota rollback production --to embedded --reason "bad deploy"
```

Any device that had v3 staged but hadn't booted it yet discards it on its
next launch (stale-pending protection). To restore service on a specific
version rather than the embedded fallback:
`electron-ota rollback production --to <updateId>` (find the id via
`electron-ota status`).

---

## 11. Runtime versioning — read before your first real shell change

You've now exercised the entire mechanism using only renderer changes. Before
you touch `main.js`, the preload script, or Electron itself, read
[runtime-version.md](runtime-version.md) in full — it's short, and it's the
one concept that keeps this system safe.

The short version — the decision every change forces:

| You changed…                                                                                                                                   | Ship                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| React/Vue/whatever components, CSS, assets, copy, logic using only the _existing_ preload bridge                                               | `electron-ota update` (an OTA, minutes)                                                                |
| `main.js`, the preload bridge (any added/removed/changed function), IPC channels or their payload shapes, native modules, the Electron version | Bump `runtimeVersion` in `electron-ota.config.json`, rebuild the binary, `electron-ota release-binary` |
| Not sure                                                                                                                                       | Treat it as a shell change                                                                             |

The reason this matters: a renderer OTA that calls a preload function which
doesn't exist in older installed shells will crash for every device that
hasn't updated the shell yet — and the signature will still be valid, because
signing proves _who_ published the bytes, not that they're compatible with
what's installed. `runtimeVersion` is checked by exact string match, at check
time and again right before staging, specifically to catch this. The CLI adds
one guardrail: if your project's Electron version changed since the last
publish but `runtimeVersion` didn't, `electron-ota update` prints a loud
warning — it's a warning, not a gate, because only you know whether the
preload contract actually changed.

**Versioning convention:** `appVersion` is your app's real semver (the
binary). `rendererVersion` is a display string — `<appVersion>-ui.N` works
well and is what this guide used above. Use
`--app-version-range ">=1.0.0 <2.0.0"` on `electron-ota update` when an OTA
should require a minimum installed app version.

**Channels.** `electron-ota init` doesn't create channels for you — a channel
is just a name you pass to `--channel`. A common pattern is `development`,
`preview`, `production`: point internal builds at `preview`, verify, then
promote the _same signed artifact_ to `production` rather than rebuilding it:

```sh
npx electron-ota update --channel preview --renderer-version 1.1.0-ui.1
# …test on preview builds…
npx electron-ota promote <updateId> --channel production
```

## 12. Packaging for production

Ship the renderer inside your installer as the embedded fallback bundle —
this is what a device boots on first install, before it has ever fetched an
OTA, and what it falls back to if all staged updates are blacklisted.

- **electron-builder**: add the renderer to `extraResources`.
- **electron-forge**: add it via `extraResource`.

Either way, point `embeddedBundlePath` at the packaged location instead of
your source folder:

```js
embeddedBundlePath: path.join(process.resourcesPath, 'renderer'),
```

Complete, working configs: [examples/electron-builder](../../examples/electron-builder)
and [examples/electron-forge](../../examples/electron-forge).

For CI, set the private key as a secret environment variable
(`ELECTRON_OTA_PRIVATE_KEY`) rather than committing the key file — the CLI
reads it from there automatically when the key file isn't present. Never
commit `.electron-ota/keys/`.

**If your shell itself changes** (bumping `runtimeVersion`), you also want
binary updates for the installer — electron-ota deliberately does not
reimplement that; it hands off to `electron-updater` via a two-line adapter:

```ts
import { autoUpdater } from 'electron-updater';
import { createElectronOtaUpdater, electronUpdaterAdapter } from '@electron-ota/electron';

const updater = createElectronOtaUpdater({
  // …the same options as before…
  binaryUpdates: electronUpdaterAdapter(autoUpdater),
});
```

When a renderer OTA is rejected because the installed shell's runtime is
incompatible, `checkForRendererUpdate()` returns
`{ status: 'binary-update-required', … }` and your app hands off to your
normal electron-updater UX. Full details, including the Mac App Store caveat
(App Review forbids OTA'd renderer code in MAS builds — gate the updater on
`process.mas`), are in [binary-updates.md](binary-updates.md).

## 13. If you never want the cloud tier

Nothing above required it, and nothing about it is required later either.
The static-file tier gives you: channels, signed updates, per-device
health-check and automatic rollback, and fleet-wide rollback/promote/history
via the CLI. What you give up without the cloud API is exactly two things:
**percentage-based rollouts** (a static file can't bucket devices) and
**fleet-wide adoption/failure metrics** (nothing is reporting home to
aggregate). If you don't need a rollout slider or a dashboard, you are done —
keep using `electron-ota update` / `promote` / `rollback` against your static
host indefinitely. [self-hosting.md](self-hosting.md) documents the exact
static directory layout if you want to script around it yourself (e.g. wiring
it into your own CI deploy step to S3 or a CDN).

## 14. Optional: the cloud tier, still fully self-hosted

If you later want rollout percentages, adoption metrics, or the dashboard's
rollback button, you run the API yourself — it's one container, not a managed
service, and it still can't sign anything (see
[security-model.md](security-model.md) for exactly what it can and can't do
if compromised).

```sh
# in the electron-ota-src clone from step 1, terminal 3 (embedded Postgres — no Docker needed):
DATA_DIR=/tmp/ota-data PORT=3000 ELECTRON_OTA_ADMIN_TOKEN=dev-admin-token \
DASHBOARD_DIR=apps/dashboard/dist node apps/cloud-api/dist/index.js
```

In your app's `electron-ota.config.json`, add a `cloud` block, then re-run the
same CLI commands you already know — the CLI detects `cloud` in the config
and switches to talking to the API instead of writing static files:

```jsonc
{ "cloud": { "apiUrl": "http://localhost:3000" } }
```

```sh
npx electron-ota login --token dev-admin-token
npx electron-ota cloud-setup                 # creates the project, registers your signing key
npx electron-ota update --channel production --rollout 10   # 10% canary
npx electron-ota rollout production --percent 50
npx electron-ota status
```

Point `main.js`'s `updateUrl` at `http://localhost:3000/p/my-app`, and open
`http://localhost:3000` in a browser (sign in with `dev-admin-token`) for the
dashboard — channels, a rollout slider, failure rates, and the rollback
button. `docker compose up` runs the same API against a real Postgres
instance for anything beyond local testing; see
[self-hosting.md](self-hosting.md) for environment variables and scaling
notes (CDN in front of `/p/`, moving blobs to S3).

The wire protocol is identical between tiers, so moving from static files to
the cloud API later — or back — is only ever an `updateUrl` and config
change, never a rewrite.

## Where to go next

- [The runtimeVersion guide](runtime-version.md) — read before your first shell change
- [Security model](security-model.md) — what signing does and doesn't protect
- [Self-hosting](self-hosting.md) — static files or one container, environment variables
- [Binary updates + electron-updater adapter](binary-updates.md) — incl. the Mac App Store caveat
- [examples/electron-vite](../../examples/electron-vite) — this same walkthrough with a real Vite renderer
- [examples/nx-monorepo](../../examples/nx-monorepo) — multiple apps sharing one `runtimeVersion` policy
- `pnpm --filter @electron-ota/e2e test:e2e` (in the source clone) — 19 end-to-end scenarios covering everything above, automated
