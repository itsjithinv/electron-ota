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

### Deploying the tree: upload order matters

The CLI writes the tree locally in a safe order (bundle first, channel
pointer last), but a naive `aws s3 sync` re-uploads in **arbitrary order**.
If the channel `manifest.json` lands before the `u/<id>/bundle.zip` it points
at, every device that checks during that window gets a signed manifest whose
bundle 404s — a fleet-wide burst of failed update checks in the middle of
each deploy.

The recommended path is the built-in ordered sync:

```sh
electron-ota sync s3://my-bucket/updates          # AWS credentials from the standard chain
electron-ota sync s3://ota/updates --endpoint https://minio.internal --force-path-style
electron-ota sync s3://my-bucket/updates --dry-run   # print the phased plan only
```

It uploads in three phases with a hard barrier between them:

1. **immutable content** — everything under `u/` and `binaries/`, with
   `Cache-Control: public, max-age=31536000, immutable` on `u/` artifacts
   (they never change once published; let your CDN cache them forever)
2. **channel pointers** — every `<channel>/<platform>/<arch>/<runtime>/manifest.json`,
   with `Cache-Control: no-cache` (devices must revalidate pointers on every check)
3. **`index.json`** — the CLI's publish history, last (also no-cache)

If phase 1 fails, nothing device-visible changed. Unchanged files are skipped
(ETag/MD5 comparison). `sync` never deletes remote objects — the tree is
immutable and pruning old updates is a separate GC decision, not a deploy
side effect.

**Manual fallback for other hosts** (rsync, plain aws-cli, anything else):
reproduce the same two-phase split yourself — immutable content first,
pointers after:

```sh
# 1. immutable artifacts first (exclude the pointer files and index)
aws s3 sync updates-site "s3://bucket/updates" \
  --exclude "*" --include "u/*" --include "binaries/*" \
  --cache-control "public, max-age=31536000, immutable"

# 2. then the channel pointers (everything except u/, binaries/, index.json)
aws s3 sync updates-site "s3://bucket/updates" \
  --exclude "u/*" --exclude "binaries/*" --exclude "index.json" \
  --cache-control "no-cache"

# 3. index.json last (CLI-only history; devices never read it)
aws s3 cp updates-site/index.json "s3://bucket/updates/index.json" \
  --cache-control "no-cache"
```

The same order applies with `rsync` to an nginx docroot: sync `u/` (and
`binaries/`) first, the pointer manifests second. Keep the cache-control
split however you serve it: immutable for `u/`, no-cache for the pointers —
a CDN that caches a channel pointer past a rollback keeps serving the bad
update.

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
(blobs + embedded db), `DASHBOARD_DIR`, `ELECTRON_OTA_ADMIN_TOKEN`,
`BLOB_BACKEND` (`fs` default, or `s3` — see below).

### Blob storage: local disk or S3

`BLOB_BACKEND=fs` (default) keeps bundles under `DATA_DIR/blobs` and the API
serves them itself with Range support and immutable caching headers.

`BLOB_BACKEND=s3` moves bundles to any S3-compatible store:

```sh
BLOB_BACKEND=s3
S3_BUCKET=acme-ota-bundles          # required
S3_REGION=us-east-1
S3_ENDPOINT=https://minio.internal  # optional: MinIO / Cloudflare R2
S3_FORCE_PATH_STYLE=1               # optional: path-style addressing (MinIO)
S3_PREFIX=ota                       # optional: key prefix inside the bucket
S3_PUBLIC_BASE_URL=https://cdn.acme.dev  # optional: CDN / public bucket
```

Credentials come from the standard AWS SDK chain (env vars, instance role,
`~/.aws`). With S3, `POST .../updates` answers with a **presigned PUT URL**
(`requiresCompletion: true`); after uploading, the client calls
`POST .../updates/:updateId/bundle/complete` and the server streams the stored
object back through a hasher to verify the declared sha256 + size before the
update can be finalized. Set `S3_PUBLIC_BASE_URL` and device bundle downloads
become 302 redirects to your CDN instead of proxying through the API.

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

Device telemetry (`POST /api/v1/events`) is authenticated per project: the
create-project response includes an `ingestToken` (shown once — put it in your
app's updater config), and `POST /api/v1/projects/:slug/ingest-token/rotate`
mints a replacement. Projects created before ingest tokens existed keep
accepting unauthenticated events until you rotate a token in. The endpoint is
also rate-limited per IP (60 requests/minute).

Scale notes: put a CDN in front of `/p/` (manifests send ETags; bundles are
immutable and carry `Cache-Control: immutable` + a strong sha256 ETag), or
switch to `BLOB_BACKEND=s3` with `S3_PUBLIC_BASE_URL` so devices download
bundles straight from your CDN/bucket and the API only answers manifest
checks.
