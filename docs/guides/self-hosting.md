# Self-hosting guide

Two tiers. Both speak the identical wire protocol, so moving between them is
an `updateUrl` change in your app config — nothing else.

## Tier 1: static files (no server code at all)

`electron-ota update --channel production` writes a plain file tree:

```
updates-site/
├── production/<platform>/<arch>/<runtime>/manifest.json   # signed check response
├── u/<updateId>/bundle.zip                                # immutable artifacts
├── u/<updateId>/manifest.json
└── index.json                                             # CLI-only registry (history, promote/rollback)
```

Deploy it to **anything that serves files** — S3+CloudFront, nginx, GitHub
Pages, Cloudflare — and point apps' `updateUrl` at it. Publishing and rolling
back are atomic single-file swaps of the channel `manifest.json`, done by the
CLI. Security does not depend on the host: everything is signed client-side.

You get: channels, signed updates, device-side health/rollback, promote/
rollback/history via the CLI. You give up: rollout percentages and fleet
metrics (a static file can't bucket devices or count anything — the CLI is
honest about this rather than pretending).

## Tier 2: the cloud API (one container)

```sh
ELECTRON_OTA_ADMIN_TOKEN=$(openssl rand -hex 24) docker compose up --build
```

[docker-compose.yml](../../docker-compose.yml) runs Postgres + the API; the
image also serves the dashboard at `/`. Without `DATABASE_URL` the API runs on
embedded PGlite — `ELECTRON_OTA_ADMIN_TOKEN=x node dist/index.js` is a
complete single-process update server for small fleets.

Environment: `PORT`, `PUBLIC_URL` (the URL devices reach you on — it gets
embedded in bundle URLs), `DATABASE_URL` (optional Postgres), `DATA_DIR`
(blobs + embedded db), `DASHBOARD_DIR`, `ELECTRON_OTA_ADMIN_TOKEN`.

Wire the CLI and app:

```jsonc
// electron-ota.config.json
{ "cloud": { "apiUrl": "https://updates.acme.dev" } }
```

```ts
// app: updateUrl gains the project path
updateUrl: 'https://updates.acme.dev/p/acme-desktop';
```

```sh
electron-ota login --token <admin-or-project-token>
electron-ota cloud-setup            # create project + register signing key
electron-ota update --channel production --rollout 10
electron-ota rollout production --percent 50
electron-ota rollback production
```

You add: rollout percentages (deterministic per device), adoption + failure
metrics, the dashboard with its rollback button, immutable deployment history,
scoped API tokens. The server still can't sign anything — see the
[security model](security-model.md).

Scale notes: put a CDN in front of `/p/` (manifests send ETags; bundles are
immutable), and move blobs to S3 behind the `BlobStore` interface when disk
stops being the right answer (interface exists; S3 impl is a tracked
follow-up).
