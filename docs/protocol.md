# electron-ota Protocol Specification

**Protocol version: 1** · Status: draft (pre-alpha)

This document is the normative contract between electron-ota clients (the
`@electron-ota/electron` SDK), publishers (the `electron-ota` CLI), and update
servers (static file hosts, the electron-ota cloud, or any third-party
implementation). The reference implementation of every rule here lives in
[`@electron-ota/core`](../packages/core).

The key words MUST, MUST NOT, SHOULD, and MAY are to be interpreted as in RFC 2119.

---

## 1. Concepts

- **Runtime version** — an opaque string (e.g. `runtime-7`) naming the
  contract between the Electron shell and the renderer: Electron version,
  preload bridge API, privileged IPC channels, native modules. It is NOT
  semver and MUST be compared by exact string equality. Publishers MUST bump
  it whenever any of those change.
- **Update** — an immutable, signed renderer bundle plus its manifest,
  identified by `updateId`.
- **Channel** — a named stream of updates (`production`, `preview`, …). A
  device follows exactly one channel.
- **Deployment** — the act of making an update active for a channel
  (cloud mode) or writing it into the channel's static manifest (static mode).
- **Bundle** — an opaque zip of renderer files. Servers and clients MUST NOT
  parse or transform its contents; minified, tree-shaken, code-split, and
  obfuscated output are all equally valid bytes.

## 2. Update manifest

```jsonc
{
  "protocolVersion": 1,
  "updateId": "update_123",
  "projectId": "acme-desktop",
  "sequence": 1751623200000,
  "rendererVersion": "3.4.2-ui.9",
  "runtimeCompatibility": {
    "runtimeVersions": ["runtime-7"],
    "appVersionRange": ">=3.4.0 <3.5.0",
  },
  "channel": "production",
  "platforms": ["darwin", "win32", "linux"],
  "arches": ["x64", "arm64"],
  "entrypoint": "index.html",
  "bundle": {
    "url": "https://updates.example.com/projects/app/u/update_123/bundle.zip",
    "sha256": "9f2b4c…64 lowercase hex…",
    "size": 1234567,
  },
  "createdAt": "2026-07-04T10:00:00.000Z",
  "metadata": {},
}
```

Field rules:

| Field                                  | Rules                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocolVersion`                      | integer; this spec defines `1`                                                                                                                                                                                                                                                                                                                                                                             |
| `updateId`                             | `[A-Za-z0-9][A-Za-z0-9._-]*`, ≤128 chars. Doubles as an on-disk directory name; anything else MUST be rejected. Windows reserved device names (`CON`, `NUL`, `COM1`…, with or without extension) and names ending in `.` MUST also be rejected — the same rules apply to `channel` and each `runtimeVersions` entry, and bundle paths additionally reject `:` (drive letters, NTFS alternate data streams) |
| `projectId`                            | ≤64 chars; names the application. One signing key often signs several projects — clients MUST reject manifests whose `projectId` is not their own                                                                                                                                                                                                                                                          |
| `sequence`                             | non-negative integer, publisher-assigned, monotonically increasing per channel. Clients MUST remember the highest accepted `sequence` and reject anything lower — this is the downgrade/replay guard. Equal is allowed (same deployment re-offered). Rollbacks re-sign the target manifest with a fresh, higher sequence                                                                                   |
| `rendererVersion`                      | informational display string                                                                                                                                                                                                                                                                                                                                                                               |
| `runtimeCompatibility.runtimeVersions` | non-empty array; device runtime MUST be a member (exact match)                                                                                                                                                                                                                                                                                                                                             |
| `runtimeCompatibility.appVersionRange` | optional semver range over the installed app version; evaluated with prerelease versions included; unparseable range or version MUST fail closed                                                                                                                                                                                                                                                           |
| `channel`                              | same charset as `updateId`                                                                                                                                                                                                                                                                                                                                                                                 |
| `platforms`, `arches`                  | optional allow-lists; omitted means universal                                                                                                                                                                                                                                                                                                                                                              |
| `entrypoint`                           | relative path inside the bundle; MUST NOT contain `..`, `\\`, empty or absolute segments                                                                                                                                                                                                                                                                                                                   |
| `bundle.url`                           | MUST be `https:`; plain `http:` is allowed only for loopback hosts (local development). `file:`, `data:` and everything else MUST be rejected                                                                                                                                                                                                                                                              |
| `bundle.sha256`                        | 64 lowercase hex chars; hash of the exact zip bytes                                                                                                                                                                                                                                                                                                                                                        |
| `createdAt`                            | ISO 8601; informational only — clients MUST NOT make security decisions from client-local time                                                                                                                                                                                                                                                                                                             |
| `metadata`                             | free-form; covered by the signature but never interpreted                                                                                                                                                                                                                                                                                                                                                  |

Manifests are **immutable**: once published under an `updateId`, the manifest
and bundle bytes MUST never change.

## 3. Signatures

- Algorithm: **Ed25519**. Keys are transported as base64 of the raw 32-byte
  public key. Key identifier: `key_` + first 16 hex chars of
  sha256(raw public key), or any publisher-chosen stable string.
- Payloads are canonicalized with **RFC 8785 (JCS)** and signed as UTF-8 bytes.
- The signature travels beside the payload in an envelope, never inside it:

```jsonc
{ "keyId": "key_1", "algorithm": "ed25519", "signature": "base64…" }
```

Verification rules (client side):

1. Verify over the payload **as received** — including fields unknown to the
   client. Schema validation happens after, and unknown fields are then
   ignored. (Stripping first would break signatures from newer servers.)
2. The `keyId` MUST resolve to a key in the app's embedded trust set;
   otherwise reject (`unknown-key`).
3. An update MUST NOT be staged unless both the manifest signature and the
   bundle `sha256` verify.
4. The private key belongs to the publisher (CI). Servers — including the
   electron-ota cloud — store and relay signed manifests; they MUST be able
   to operate without ever holding a private key.

Key rotation: apps SHOULD embed a list of trusted keys. Publishers add the new
key via a binary update, publish signed-by-new-key OTAs once adoption allows,
then retire the old key.

## 4. Check request

Cloud mode:

```
GET /api/v1/manifest?project=<slug>&channel=<name>&runtimeVersion=<rv>
    &platform=<darwin|win32|linux>&arch=<x64|arm64|ia32|armv7l>
    &appVersion=<semver>&currentUpdateId=<id?>&deviceId=<opaque>
```

`deviceId` is a client-generated random UUID, stored locally, carrying no PII.
Servers use it only for rollout bucketing and adoption counting. Servers
SHOULD support `ETag`/`If-None-Match` with `304 Not Modified`.

Static mode: the client issues a plain `GET` to the manifest URL (§7); all
filtering that a server would do (runtime, platform, arch) happens client-side
via the compatibility gate, which runs in every mode anyway.

## 5. Check response

Exactly one of:

```jsonc
// A. An update is available for this device
{ "type": "update", "manifest": { … §2 … }, "signature": { … §3 … } }

// B. Nothing applicable
{ "type": "noUpdate" }

// C. Directive: abandon OTA state and return to the embedded bundle
{
  "type": "rollBackToEmbedded",
  "projectId": "acme-desktop",
  "channel": "production",
  "reason": "bad-deploy",
  "parameters": {
    "issuedAt": "2026-07-04T10:00:00.000Z",
    "expiresAt": "2026-07-06T10:00:00.000Z",
  },
  "signature": { … §3, over the response minus `signature` … }
}
```

- `update.signature` covers the manifest only, so `{manifest, signature}`
  pairs can be stored and relayed independently.
- Directives MUST be signed (a hijacked CDN must not be able to mass-rollback
  a fleet). `noUpdate` carries no signature: it grants nothing.
- Directives are **scoped and perishable**. Clients MUST reject a directive
  whose `projectId` or `channel` is not their own, or whose `expiresAt` has
  passed. Clients MUST persist the `issuedAt` of the last directive they
  applied and reject any directive with `issuedAt` at or before it — an
  applied directive can never be replayed, and that check needs no
  trustworthy local clock. Issuers SHOULD keep expiry windows short (hours to
  days) and re-issue if an incident outlasts the window.
- Clients MUST treat an unknown `type` as `noUpdate` (forward compatibility).

## 6. Client obligations

A conforming client MUST:

1. Run the compatibility gate (§2 rules, reference: `isCompatible`) at check
   time AND again after download, before staging — even when the server
   already filtered.
2. Verify bundle sha256 (streaming during download is fine) and manifest
   signature before extraction; extract with path-traversal and symlink
   rejection; never execute unverified bytes.
3. Stage into an immutable per-update directory; activation is a pointer
   switch, never an overwrite of live files.
4. Persist a boot-attempt counter BEFORE loading a pending bundle; promote
   only after an explicit health signal; after N failed boots, roll back and
   blacklist the `updateId`. Blacklisted updates MUST never be staged again,
   even if offered.
5. Enforce stale-pending protection: before activating a pending update, if a
   fresh check shows its `updateId` is no longer active for the channel,
   discard it (without blacklisting). When offline, the pending update MAY be
   activated iff it was active at the last successful check.
6. Never allow OTA content to modify main-process or preload code.
7. Pin scope and freshness: reject validly-signed manifests whose `channel`
   or `projectId` differ from the client's own configuration, and manifests
   whose `sequence` is lower than the highest the device has accepted
   (persisted alongside slot state). A stale cache or hijacked host replaying
   an old signed manifest MUST NOT be able to downgrade or freeze a device.

## 7. Static-mode URL layout

Any static file host works. The CLI writes:

```
/<project>/<channel>/<platform>/<arch>/<runtimeVersion>/manifest.json   ← check response (§5)
/<project>/u/<updateId>/bundle.zip
/<project>/u/<updateId>/manifest.json                                   ← signed manifest (audit/re-fetch)
```

Publishing = writing new files under `/u/<updateId>/` (immutable), then
atomically replacing the channel `manifest.json`. Rollback = replacing the
channel `manifest.json` with the older update's check response, or with a
signed `rollBackToEmbedded` directive.

Rollout percentages are a cloud-mode feature: a static file cannot stop a
rollout deterministically, so static mode MUST NOT pretend to support them.

## 8. Rollout bucketing (cloud mode)

```
bucket(deviceId, updateId) = uint64_be(sha256(utf8(deviceId) ‖ utf8(updateId))[0..8)) mod 100
serve iff bucket < rolloutPercentage
```

Deterministic per (device, update): a device's answer never flips while a
percentage only increases, and no device is first in line for every rollout.

## 9. Events (cloud mode, optional)

`POST /api/v1/events` with a batch (≤100) of:

```jsonc
{
  "deviceId": "…",
  "project": "…",
  "channel": "production",
  "updateId": "update_123",
  "type": "health_ok",
  "timestamp": "2026-07-04T10:00:00.000Z",
  "details": {},
}
```

Types: `check`, `download_start`, `download_complete`, `staged`, `promoted`,
`health_ok`, `boot_failure`, `rolled_back`, `verify_failure`,
`pending_discarded`, plus the binary (full-app) funnel:
`binary_update_available`, `binary_download_start`, `binary_downloaded`,
`binary_install_started`. Fire-and-forget; a client MUST NOT block updates on
event delivery.

Servers SHOULD require a per-project ingest token (sent as the
`x-ota-ingest-token` header) so third parties cannot forge fleet health
signals, and SHOULD rate-limit the endpoint. The token authenticates writers
of _telemetry only_ — it grants nothing on the update path.

## 10. Versioning rules

- Every manifest and check response carries `protocolVersion`.
- Servers MUST support protocol N and N−1 concurrently.
- Clients MUST ignore unknown fields (after signature verification, §3.1) and
  MUST reject a `protocolVersion` they do not implement.
- Breaking changes (e.g. per-asset manifests replacing the single `bundle`)
  increment `protocolVersion`.
