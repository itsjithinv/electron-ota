# @electron-ota/server-contract

Shared API types and [Zod](https://zod.dev) schemas for the
[electron-ota](https://github.com/itsjithinv/electron-ota) device and management
planes. The cloud API, the CLI's cloud mode, and the dashboard all build against
these schemas so client and server never drift.

## Install

```sh
npm install @electron-ota/server-contract
```

## What's inside

- **Device plane** — the manifest check request/response contract a device uses
  to poll for updates.
- **Management plane** — the API surface for publishing releases, promoting and
  rolling back channels, and inspecting deploy history.
- Re-exports the wire schemas from [`@electron-ota/core`](https://www.npmjs.com/package/@electron-ota/core)
  (`checkResponseSchema`, `updateManifestSchema`, `signatureEnvelopeSchema`) plus
  server-specific ones like `projectSlugSchema`.

```ts
import { projectSlugSchema } from '@electron-ota/server-contract';

const slug = projectSlugSchema.parse('my-app'); // lowercase, digits, hyphens
```

## License

MIT
