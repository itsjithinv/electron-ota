# @electron-ota/core

Pure protocol logic for [electron-ota](https://github.com/itsjithinv/electron-ota):
manifests, signing, compatibility, the update state machine, and rollout
bucketing. No Electron, no I/O, no clock — just deterministic functions and
[Zod](https://zod.dev) schemas that every other package builds on.

## Install

```sh
npm install @electron-ota/core
```

## What's inside

- **Canonicalization** — JCS (RFC 8785) canonical JSON so a manifest hashes and
  signs identically everywhere (`canonicalize`, `canonicalBytes`).
- **Crypto** — Ed25519 keypair generation, key-id derivation, sign/verify, and
  streaming SHA-256 (`generateSigningKeyPair`, `signBytes`, `verifyBytes`,
  `sha256Hex`, `Sha256Stream`).
- **Schemas** — the wire protocol: update manifests, signature envelopes, check
  responses, runtime compatibility, and the `PROTOCOL_VERSION` constant.
- **State machine & bucketing** — the client-side update lifecycle and
  deterministic rollout bucketing.

```ts
import {
  generateSigningKeyPair,
  signBytes,
  canonicalBytes,
  updateManifestSchema,
} from '@electron-ota/core';

const { privateKey } = generateSigningKeyPair();
const manifest = updateManifestSchema.parse(rawManifest);
const signature = signBytes(canonicalBytes(manifest), privateKey);
```

## License

MIT
