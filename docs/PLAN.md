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

- [ ] Layout under `userData/electron-ota/` (§4); `state.json` read with corrupt-file fallback → embedded
- [ ] Atomic write: temp → fsync → rename; schemaVersion field + migration stub
- [ ] Single-instance lock before any mutation; GC of unreferenced `updates/<id>` dirs
- [ ] Purge stored updates incompatible with current `runtimeVersion` on boot (binary-update-crossed-OTA case, §11)

### 2.2 Download + verify

- [ ] Resumable download to `downloads/<id>.zip.partial` (Range requests), streaming sha256
- [ ] Free-disk check (≥2× bundle size) before download
- [ ] Zip extraction with path-traversal + symlink rejection (§11 Security); retry-with-backoff on EBUSY (Windows AV)
- [ ] Verify order: sha256 → signature → compat gate re-check → extract → write `pending` slot (STAGED)

### 2.3 Serving

- [ ] Privileged `app://bundle/…` protocol handler; resolves active bundle **once at `start()`** (§11 multi-window); canonicalized paths confined to bundle dir
- [ ] Embedded-bundle fallback resolution (`embeddedBundlePath`)

### 2.4 Health + rollback

- [ ] Boot sequence exactly per §9.1 pseudocode — bootAttempts persisted **before** loading pending code
- [ ] Watchdog: `healthCheckTimeoutMs`, renderer crash/`render-process-gone` hooks
- [ ] `markHealthy()` → promote; fallback signal via `did-finish-load` (documented as weak)
- [ ] Blacklist enforcement: never re-stage a blacklisted updateId even if offered
- [ ] `rollbackToPrevious()` manual escape hatch

### 2.5 Public API + bridge

- [ ] `createElectronOtaUpdater(opts)` per §6; `start()`, `checkForRendererUpdate()`, `downloadRendererUpdate()`, `activateOnNextLaunch()`, `restartToApply()`, `getState()`, events
- [ ] `@electron-ota/electron/preload` → `exposeOtaBridge()`: `markHealthy`, `onUpdateStaged`, `getVersions` — nothing else
- [ ] Handle `rollBackToEmbedded` directive from check response

### 2.6 Integration test harness (non-negotiable)

- [ ] Throwaway Electron app + Playwright, manifests served from a local temp dir
- [ ] Scenarios: happy path (stage → restart → healthy → promoted); **crashing bundle → auto-rollback after N boots + blacklist**; tampered zip rejected; bad signature rejected; runtime-incompatible rejected; kill -9 mid-download resumes; corrupt `state.json` boots embedded
- [ ] Run in CI on macOS + Windows + Linux runners

**Exit gate:** all harness scenarios green on 3 OSes. The crashing-bundle-rollback test is the definition of "safe" in the tagline.

---

## Phase 3 — CLI + static mode (week 4–5) ← OSS launchable

Goal: `init` → build renderer → `update --static-out` → host on any static server → real app updates itself. Full loop, zero cloud.

- [ ] `init`: scaffold `electron-ota.config.json`, generate keypair, gitignore private key, print SDK snippet
- [ ] `keys generate|rotate`
- [ ] Deterministic zip (sorted entries, zeroed mtimes — identical input ⇒ identical sha256)
- [ ] `update`: zip → hash → manifest → sign (key file or `ELECTRON_OTA_PRIVATE_KEY`) → write static tree (§2.5 layout)
- [ ] `rollback <channel>` (static): rewrite channel `manifest.json` to previous update; `--directive rollback-to-embedded`
- [ ] Key-hygiene guards: refuse if key world-readable or tracked by git
- [ ] `examples/electron-vite` wired end-to-end; README quickstart from it
- [ ] Publish `0.1.0-alpha` of core/electron/cli

**Exit gate:** a stranger can follow the quickstart on a fresh machine: ship an update, then ship a deliberately broken one and watch it roll back.

---

## Phase 4 — Cloud API (week 5–7)

Goal: managed hosting with channels, rollout percentages, and adoption metrics. Protocol unchanged.

- [ ] `server-contract`: extract/extend zod schemas for both API planes (§7)
- [ ] Fastify app skeleton; Postgres via Drizzle; migrations for full §8 schema
- [ ] Blob storage behind an interface: S3 + MinIO (self-host story)
- [ ] Device plane: `GET /manifest` (rollout bucketing via core, ETag/304), `POST /events` (batched insert; `device_events` partitioned by month from day one)
- [ ] Management plane: projects, channels, updates create → presigned upload → `finalize` (server re-verifies sha256 + signature against registered public keys), deployments (promote = insert + supersede), rollout PATCH, rollback, releases, stats
- [ ] Auth: API tokens (hashed, scoped); `devices` upsert from checks; `update_stats` incremental aggregation
- [ ] CLI cloud mode: `login` (device-code), `update`, `promote`, `rollout`, `rollback`, `channel`, `list`, `status`
- [ ] SDK: send batched events fire-and-forget; honor ETag
- [ ] Docker Compose for self-hosting (api + postgres + minio); load-test manifest endpoint (target: cheap 304s)

**Exit gate:** example app runs against local compose stack; 10% rollout demonstrably serves ~10% of a simulated device fleet deterministically.

---

## Phase 5 — Dashboard (week 7–9, parallelizable with 4 after contract freeze)

- [ ] Auth + org/project switcher
- [ ] Channels view: active deployment, rollout slider, deployment history timeline
- [ ] Update detail: adoption %, health_ok vs boot_failures vs rollbacks, device breakdown by platform/arch/appVersion
- [ ] **Rollback button** (with confirm + reason field → deployment history)
- [ ] Devices table; failed-updates view sorted by failure rate

**Exit gate:** the bad-deploy drill — publish broken update to preview at 10%, watch failures appear, click Rollback — works live.

---

## Phase 6 — Binary adapter + launch polish (week 9–10)

- [ ] `BinaryUpdateAdapter` interface + `electron-updater` adapter (peer dep, §12)
- [ ] SDK flow: `runtime-incompatible` → consult adapter → surface `binary-update-required`
- [ ] `release-binary` CLI + `/releases` endpoint (metadata only)
- [ ] `examples/electron-builder`, `examples/electron-forge`, `examples/nx-monorepo`
- [ ] Docs site: quickstart, protocol spec, runtimeVersion guide (**the** doc — §11's #1 failure mode), security model, self-hosting guide, MAS caveat
- [ ] CLI warning: Electron version changed since last release but `runtimeVersion` didn't
- [ ] `0.1.0` release + announcement post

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
