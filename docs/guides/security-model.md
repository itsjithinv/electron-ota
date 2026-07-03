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

| If this is compromised…      | …the attacker can                                                                 | …but cannot                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Your update server / CDN     | withhold updates, replay OLD signed updates, serve them to the wrong channel path | execute anything you didn't sign, alter any bundle byte, forge a rollback directive (those are signed too) |
| The dashboard / an API token | repoint channels at older **signed** updates, change rollouts                     | make devices run unsigned code, roll back to embedded (needs a signed directive — CLI only)                |
| Your **private key**         | ship arbitrary code to your fleet                                                 | — this is game over; see rotation below                                                                    |

Replay/downgrade limits: devices never re-stage a **blacklisted** updateId,
and the cloud API serves only the active deployment. A static host serves
whatever `manifest.json` says — protect write access to it as you would a
deploy pipeline. Signed manifest expiry is a considered follow-up
(docs/DESIGN.md "revisit" list).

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

## Health & rollback as a safety property

Boot attempts are persisted **before** pending code runs; promotion requires a
positive `markHealthy()`; N failed boots → automatic rollback + blacklist. A
signed-but-broken update therefore has a bounded blast radius: at most
`maxBootAttempts` failed launches per device, then automatic recovery — no
user action, no reinstall, no support ticket.
