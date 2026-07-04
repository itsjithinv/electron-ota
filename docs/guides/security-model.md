# Security model

What electron-ota promises, how, and where the edges are.

## The core invariant

**Only code signed by your publisher key ever executes.** The signing key
lives in your CI (or a dev machine file, 0600, gitignored) — never in the app,
never on the update server.

- Manifests are signed with **Ed25519** over **RFC 8785 (JCS)** canonical JSON;
  apps pin the public key(s) at build time.
- The bundle's **sha256 is inside the signed manifest** and verified while the
  bytes stream in; the signature is re-verified again immediately before
  staging. Hash or signature mismatch → artifact deleted, nothing staged.
- Compatibility is gated at check time and re-gated at stage time.

Consequences worth spelling out:

| If this is compromised…      | …the attacker can                                             | …but cannot                                                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Your update server / CDN     | withhold updates (freeze at the current version)              | execute anything you didn't sign, alter any bundle byte, forge a rollback directive, replay an OLD signed update as a downgrade, or cross-serve another channel/project's updates |
| The dashboard / an API token | repoint channels at older **signed** updates, change rollouts | make devices run unsigned code, roll back to embedded (needs a signed directive — CLI only)                                                                                       |
| Your **private key**         | ship arbitrary code to your fleet                             | — this is game over; see rotation below                                                                                                                                           |

Replay/downgrade protection is layered. Every signed manifest carries a
monotonic per-channel `sequence`; devices persist the highest sequence they
have accepted and refuse anything lower, so a stale cache or hijacked host
cannot serve last year's renderer back to the fleet. Manifests are pinned to
their `channel` and `projectId`, so a signing key shared across apps or
channels cannot be leveraged to cross-serve updates. Rollback directives are
scoped the same way, carry an `expiresAt`, and are one-shot per device (the
applied `issuedAt` is persisted). Devices additionally never re-stage a
**blacklisted** updateId, and the cloud API serves only the active
deployment. What a compromised host can still do is _withhold_ updates —
freezing is detectable only through fleet adoption metrics, so watch them
during incidents. Still protect write access to a static host as you would a
deploy pipeline.

## Renderer confinement

OTA-delivered code is renderer code, full stop:

- The updater **cannot ship main or preload code** — bundles are served to
  windows via `app://bundle` and never `require`d, and the preload bridge
  exposes only `markHealthy` / `onUpdateStaged` / `getVersions`. Renderer code
  cannot install, stage, or roll back anything.
- Hostile-archive defenses: zip entries with traversal/absolute/backslash
  paths or symlinks are rejected at extraction; the `app://` handler
  re-confines every request path and refuses symlinks at serve time.
- Run renderers with `contextIsolation: true`, `nodeIntegration: false` (the
  examples do). OTA content has whatever privileges you grant renderers —
  grant none.
- **Never put secrets in a renderer bundle.** Anything shipped by OTA sits
  world-readable in `userData`.

## Key management

- `electron-ota init` generates the keypair; the CLI **refuses** to sign with
  a world-readable or git-tracked key file; CI uses `ELECTRON_OTA_PRIVATE_KEY`.
- The cloud server verifies uploads against **registered** public keys — it
  stores and serves but can never mint (it holds no private key).
- Rotation (`electron-ota keys rotate`): ship a binary embedding BOTH keys →
  publish with the new key → drop the old key from the app later. Compromised
  key = rotate immediately + `rollback --to embedded` on every channel (the
  directive is signed with the NEW key, which old installs won't trust until
  they take the binary update — this is why rotation hygiene matters _before_
  an incident).

### Signing key storage backends

The private seed that signs OTA manifests and rollback directives can come from
one of three backends, selected by `keys.signer` in `electron-ota.config.json`.
Absent → `local` (fully backward compatible with existing configs):

- **`local`** (default) — the seed is loaded from `keys.privateKeyFile` on disk,
  or, when set, from the `ELECTRON_OTA_PRIVATE_KEY` env var (the CI path). The
  world-readable and git-tracked refusals described above apply. The env var
  always wins, even when a different backend is configured — so a repo can carry
  a `secrets-manager` config and still be overridden by exporting the seed in CI.

- **`secrets-manager`** — the same base64 seed is fetched from **AWS Secrets
  Manager** by `secretId` (region/endpoint via the standard AWS env chain plus
  optional `region`/`endpoint` overrides), then signing happens locally. This
  backend requires the AWS SDK, which the CLI does **not** bundle (most users
  never use it, and it is large): install it in your project first —
  `pnpm add @aws-sdk/client-secretsmanager`. It is loaded lazily, so the
  default `local` path never touches AWS.

  ```jsonc
  "keys": {
    "keyId": "...", "publicKey": "...", "privateKeyFile": "...",
    "signer": {
      "backend": "secrets-manager",
      "secretId": "desktop/electron-ota/signing-key",
      "region": "ap-south-1"          // optional
    }
  }
  ```

  **Caveat — this is not remote/HSM signing.** The seed is materialized in the
  CLI process's memory at sign time (fetched once, cached for the process
  lifetime) and the actual Ed25519 signing runs on the host. Same cryptographic
  exposure as a key file — it just keeps the key off disk and behind IAM +
  CloudTrail audit. A future KMS/Vault backend would keep the seed inside the
  HSM and never expose it to this process; the `Signer` interface is shaped so
  such a backend can be added without assuming a fetchable local seed.

> This key signs **OTA manifests** only. It is entirely separate from the OS
> code-signing identities (Windows Authenticode, Apple Developer ID) that sign
> the shell installer / app bundle. Those live in your platform build pipeline,
> not here.

## Health & rollback as a safety property

Boot attempts are persisted **before** pending code runs; promotion requires a
positive `markHealthy()`; N failed boots → automatic rollback + blacklist. A
signed-but-broken update therefore has a bounded blast radius: at most
`maxBootAttempts` failed launches per device, then automatic recovery — no
user action, no reinstall, no support ticket.
