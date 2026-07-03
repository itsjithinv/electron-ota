# electron-ota — Implementation Plan

Companion to [DESIGN.md](./DESIGN.md). Section references (§) point there.

Ordering principle: **the self-hosted static-mode loop end-to-end first** (Phases 0–3), because that is the OSS credibility milestone and it exercises every hard problem (signing, atomicity, rollback) without any server code. Cloud (4–5) and the binary adapter (6) layer on top without protocol changes.

Estimates assume one experienced developer full-time. Phases 4 and 5 can run in parallel with a second person.

---

## Phase 0 — Repo scaffolding (2–3 days)

Goal: a monorepo where `pnpm build && pnpm test` is green in CI and publishing works.

- [x] Init pnpm workspace + Turborepo; `packages/{core,electron,cli,server-contract}`, `apps/{cloud-api,dashboard}`, `examples/`, `docs/`
- [x] `tsconfig.base.json` (strict), tsup build config per package, Vitest per package
- [x] Changesets for versioning; npm scope `@electron-ota/*` (unclaimed as of 2026-07-04 — reserve names before first publish)
- [x] GitHub Actions: lint + format + typecheck + build + test on PR; release workflow via changesets (needs `NPM_TOKEN` secret)
- [x] ESLint + Prettier; dependency-direction lint rule (core imports nothing internal, §1)
- [x] LICENSE: **MIT**; README stub with positioning line
- [x] `git init`, initial commit

**Exit gate:** CI green on an empty-but-wired monorepo; `changeset version` produces a publishable dry run.

---

## Phase 1 — Protocol spec + `@electron-ota/core` (week 1–2)

Goal: every correctness-critical rule exists as a pure, unit-tested function. No Electron, no I/O.

### 1.1 Protocol spec

- [x] Write `docs/protocol.md` v1 from §2: update manifest, signature envelope, check response, directives, static-mode URL layout, protocolVersion rules (server supports N and N−1; clients ignore unknown fields)

### 1.2 Manifest + schemas

- [x] Zod schemas for update manifest, signature envelope, check response, directives (device-plane check-in/event schemas already in `server-contract`)
- [x] RFC 8785 (JCS) canonicalization — implemented in `core/src/canonical/jcs.ts`; tests cover RFC vectors, key-order invariance, and rejection of non-JSON values

### 1.3 Crypto

- [x] Ed25519 sign/verify over canonicalized manifest bytes (Node `crypto`, no native deps)
- [x] Key format: keyId (`key_` + sha256 prefix) + base64 raw keys; keypair generate/serialize helpers
- [x] sha256 helpers: buffer + **streaming** (`Sha256Stream`)

### 1.4 Compatibility gate

- [x] `isCompatible(manifest, { runtimeVersion, appVersion, platform, arch })` → `ok | runtime-incompatible | app-version-incompatible | platform-mismatch | arch-mismatch`
- [x] Exact-set match for runtime (§2.4); semver range for appVersion (fails closed on unparseable input)

### 1.5 State machine

- [x] Pure reducer for session states (§3): IDLE/CHECKING/UPDATE_AVAILABLE/DOWNLOADING/VERIFYING/STAGED/FAILED + persistent-slot transitions (BOOT_PENDING → PROMOTED | ROLLED_BACK)
- [x] Slot-transition functions over a `state.json`-shaped object: `stage()`, `beginProbation()`, `promote()`, `rollbackToPrevious()`, `rollbackToEmbedded()`, `discardPending()`, `blacklist()`, plus `planBoot()` (the §9.1 launch algorithm) and `isPendingStale()` (stale-pending protection) — pure, returning new state
- [x] Exhaustive transition tests incl. illegal-transition rejection and the crash-loop → blacklist scenario

### 1.6 Rollout

- [x] `bucket(deviceId, updateId) = sha256(deviceId ‖ updateId) mod 100`; tested for determinism, uniformity, and monotonic inclusion

**Exit gate:** 100% of §2/§3/§9.3 logic covered by unit tests; a manifest signed by a test key round-trips sign → serialize → parse → verify. **This package is where correctness lives — do not start Phase 2 until it's solid.**

---

## Phase 2 — `@electron-ota/electron` SDK (week 2–4) ← the product

Goal: a real Electron app can check, download, stage, activate, health-check, and auto-roll-back — against a local static manifest dir, no server.

### 2.1 Storage

- [x] Layout under `userData/electron-ota/` (§4); `state.json` read with corrupt-file fallback → embedded (corrupt file quarantined as `state.json.corrupt-<ts>`)
- [x] Atomic write: temp → fsync → rename (+ best-effort dir fsync); schemaVersion field + migration stub that fails closed
- [x] Single-instance lock (pid-liveness stale detection) before any mutation; GC of unreferenced `updates/<id>` dirs and orphaned downloads
- [x] Purge stored updates incompatible with current `runtimeVersion` on boot (binary-update-crossed-OTA case, §11); channel switches also discard pending

### 2.2 Download + verify

- [x] Resumable download to `downloads/<id>.zip.partial` (Range requests, clean restart when the server ignores Range), streaming sha256
- [x] Free-disk check (≥2× bundle size) via fs.statfs before download (fails open if statfs unsupported)
- [x] Zip extraction with path-traversal + symlink rejection (§11 Security, yauzl strictFileNames + our own validation); retry-with-backoff on EBUSY/EPERM (Windows AV)
- [x] Verify order: sha256 (streamed) → signature (re-verified over raw manifest) → compat gate re-check → extract → write `pending` slot (in `activateOnNextLaunch()`) (STAGED)

### 2.3 Serving

- [x] Privileged `app://bundle/…` protocol handler; resolves active bundle **once at `start()`** (§11 multi-window); canonicalized paths confined to bundle dir; lstat refuses symlinks/non-regular files at serve time
- [x] Embedded-bundle fallback resolution (`embeddedBundlePath`); slots pointing at vanished update dirs self-repair to embedded

### 2.4 Health + rollback

- [x] Boot sequence exactly per §9.1 pseudocode (`planBoot()` from core) — bootAttempts persisted **before** loading pending code
- [x] Watchdog: `healthCheckTimeoutMs`, renderer crash/`render-process-gone` hooks; probation failure relaunches (or quits, configurable)
- [x] `markHealthy()` → promote; opt-in weak fallback via `promoteOnDidFinishLoad` (off by default, documented as weak)
- [x] Blacklist enforcement: never re-stage a blacklisted updateId even if offered (checked at check time AND in `stage()`)
- [x] `rollbackToPrevious()`, `rollbackToEmbedded()`, `discardPending()` manual escape hatches; stale-pending protection on every start (network check with offline-tolerant policy)

### 2.5 Public API + bridge

- [x] `createElectronOtaUpdater(opts)` per §6; `start()`, `checkForRendererUpdate()`, `downloadRendererUpdate()`, `activateOnNextLaunch()`, `restartToApply()`, `getState()`, typed events incl. `blacklisted`/`pending-discarded`
- [x] `@electron-ota/electron/preload` → `exposeOtaBridge()`: `markHealthy`, `onUpdateStaged`, `getVersions` — nothing else
- [x] Handle `rollBackToEmbedded` directive from check response (at check time and during the start-time stale-pending check)

### 2.6 Integration test harness (non-negotiable)

- [x] Throwaway Electron app + Playwright (`e2e/`), manifests served from an in-memory static server with Range support and mutable routes
- [x] Scenarios (15 tests): happy path; **crashing bundle → auto-rollback after N boots + blacklist**; broken obfuscated bundle rolls back; obfuscated single-file bundle updates; tampered zip rejected; bad signature rejected; unknown key rejected; runtime-/app-version-/platform-incompatible rejected; connection cut mid-download resumes via Range; corrupt `state.json` boots embedded; developer rollback discards stale pending (no blacklist); manual rollbackToPrevious; getVersions bridge
- [x] CI job on Linux (xvfb) — macOS + Windows runners are the agreed follow-up once Linux is proven stable

**Exit gate:** all harness scenarios green on 3 OSes. The crashing-bundle-rollback test is the definition of "safe" in the tagline.

---

## Phase 3 — CLI + static mode (week 4–5) ← OSS launchable

Goal: `init` → build renderer → `update --static-out` → host on any static server → real app updates itself. Full loop, zero cloud.

- [x] `init`: scaffold `electron-ota.config.json`, generate keypair (0600, gitignored), print SDK snippet
- [x] `keys generate|rotate` (rotate retires the old public key and prints the 3-step binary-update dance)
- [x] Deterministic zip (sorted entries, fixed mtimes/modes — identical input ⇒ identical sha256, tested)
- [x] `update`: zip → hash → manifest → sign (key file or `ELECTRON_OTA_PRIVATE_KEY`) → write static tree (§2.5 layout); publish is refused if the signed response fails verification against the configured public key
- [x] `rollback <channel>` (static): previous update by default, `--to <updateId>`, `--to embedded`/`--directive rollback-to-embedded` (signed directive); plus `promote`, `channel list`, `status` over the tree's `index.json`
- [x] Key-hygiene guards: refuse world-readable or git-tracked private keys; group-readable warns
- [x] `examples/electron-vite` wired end-to-end (Vite renderer, self-configuring main, broken-build rollback demo); README quickstart from it; the full loop is also a machine check (`e2e/tests/cli-static.spec.ts`)
- [ ] Publish `0.1.0-alpha` of core/electron/cli (needs the GitHub repo + npm scope — see Phase 0 notes)

**Exit gate:** a stranger can follow the quickstart on a fresh machine: ship an update, then ship a deliberately broken one and watch it roll back.

---

## Phase 4 — Cloud API (week 5–7)

Goal: managed hosting with channels, rollout percentages, and adoption metrics. Protocol unchanged.

- [x] `server-contract`: device + management plane schemas frozen (§7)
- [x] Fastify app; Drizzle over node-postgres (production) or embedded PGlite (zero-config self-host + tests); idempotent DDL migration at boot. Deliberate cut vs §8: no organizations/users yet — project-scoped API tokens + admin token
- [x] Blob storage behind a `BlobStore` interface: filesystem impl (API serves bundles with Range support). S3/MinIO impl is a follow-up behind the same interface
- [x] Device plane serves the SAME static URL layout (`/p/<project>/…/manifest.json`) with dynamic answers: rollout bucketing via core, ETag/304, device check-in upserts; `POST /api/v1/events` batched ingest (partitioning deferred until volume demands)
- [x] Management plane: projects, keys, tokens, updates create → upload → `finalize` (server re-verifies sha256 + signature against REGISTERED keys), deployments (promote = insert + supersede, immutable history), rollout PATCH, rollback (incl. signed rollBackToEmbedded directives — the server never signs), releases, stats
- [x] Auth: bearer tokens (sha256-hashed, project-scoped or admin); `devices` upsert from checks; `update_stats` incremental aggregation from events
- [x] CLI cloud mode (auto-routes when config has `cloud.apiUrl`): `login --token`, `cloud-setup`, `update` (create→upload→sign→finalize→deploy `--rollout`), `promote`, `rollout`, `rollback` (incl. signed `--to embedded`), `status` (device-code login deferred)
- [x] SDK: anonymous deviceId (userData file), check-time query enrichment (deviceId/appVersion/currentUpdateId), fire-and-forget event reporting auto-enabled for /p/<slug> updateUrls, disabled on static hosts; ETag already honored
- [x] Docker Compose (postgres + api, fs blob volume; config validated); ETag/304 covered by tests — formal load test deferred

**Exit gate: MET.** `e2e/tests/cloud.spec.ts` runs the full loop against a real cloud-api process (CLI publish → app updates → telemetry → cloud rollback directive); the 10% rollout test serves 60–140 of 1000 simulated devices deterministically and widens monotonically (`apps/cloud-api/test/device.test.ts`).

---

## Phase 5 — Dashboard (week 7–9, parallelizable with 4 after contract freeze)

- [x] Auth (paste bearer token — admin or project-scoped, validated against the API) + project switcher
- [x] Channels view: active deployment per runtime line, rollout slider with apply, immutable deployment history timeline with actor + reason
- [x] Update detail: adoption, downloads/promoted/healthy/boot-failure/rollback counters, failure rate, device breakdown by platform/arch/appVersion
- [x] **Rollback button** (confirm dialog, required reason → recorded in deployment history). Rollback-to-embedded stays CLI-only by design: it needs a publisher-signed directive the dashboard cannot mint
- [x] Devices table (channel filter); failing-updates view sorted by boot-failure rate

**Exit gate: MET.** `e2e/tests/dashboard.spec.ts` runs the drill in a real browser against a real cloud-api: broken update to preview at 10%, ~4/40 simulated devices report boot failures, the failing-updates panel surfaces it, rollout slider pauses at 0%, the Rollback button (with required reason) repoints the channel, and the whole fleet is served v1 again. The dashboard is a Vite+React SPA served by cloud-api itself (`DASHBOARD_DIR`), so one container ships API + UI.

---

## Phase 6 — Binary adapter + launch polish (week 9–10)

- [x] `BinaryUpdateAdapter` interface + `electronUpdaterAdapter()` (electron-updater is an OPTIONAL peer, lazy-required or injected; structural typing so no hard dep)
- [x] SDK flow: `runtime-incompatible`/`app-version-incompatible` → consult adapter → `binary-update-required` result + event (nothing is ever staged from an incompatible OTA; adapter autoDownload forced off); covered by unit tests + an e2e scenario with a fake adapter
- [x] `release-binary` CLI (cloud → POST /releases, static → tree index.json; metadata only — installers stay with CI)
- [x] `examples/electron-builder` (extraResources + electronUpdaterAdapter), `examples/electron-forge` (extraResource), `examples/nx-monorepo` (workspace layout guide). Heavy packager deps are install-instructions, not workspace deps — configs are the integration
- [x] Docs (markdown-first; a site generator can wrap these later): quickstart (examples/electron-vite), protocol spec, **runtimeVersion guide** (docs/guides/runtime-version.md — §11's #1 failure mode), security model, self-hosting guide, binary-updates guide incl. MAS caveat
- [x] CLI warning on publish (both modes): Electron version changed since last publish but `runtimeVersion` didn't (tracked in `.electron-ota/publish-state.json`; warning, not a gate)
- [x] `0.1.0` staged as a changeset (version/publish deliberately deferred — run the release workflow when the GitHub repo + npm scope are ready); announcement post is yours to write

---

## Cross-cutting

**Testing pyramid:** core = exhaustive unit tests (Phase 1 gate); electron = Playwright harness on 3 OSes (Phase 2 gate); cloud = API integration tests against real Postgres in CI; one smoke E2E (CLI → compose stack → example app) nightly.

**Definition of done per phase:** exit gate met, tests in CI, docs for shipped surface written, changeset added.

**Deliberately deferred (do not slip in):** per-asset differential updates (design zip manifest so `bundle` → `assets[]` in protocolVersion 2), cloud builds, billing/multi-tenant hardening, fleet auto-rollback (ship behind flag, off), installer hosting.

**Risk-driven sequencing notes:**

- Phase 1 before 2 strictly — debugging crypto/state logic inside Electron integration tests is misery; do it in pure unit tests.
- The Phase 2 harness is scoped work, not an afterthought — budget ~30% of the phase for it.
- Freeze `server-contract` at start of Phase 4 so dashboard work can begin against mocks.
- If timeline slips, cut Phase 5 scope (dashboard) before touching Phase 2/3 quality — a CLI-only cloud is launchable; an unsafe rollback path is not.
