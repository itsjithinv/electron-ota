# electron-ota

> Deploy renderer updates to Electron apps safely. Use full app updates only when the shell changes.

`electron-ota` is an open-source over-the-air update system for Electron renderer bundles — think Expo Updates, but for Electron. Ship UI fixes in minutes through a signed, health-checked, auto-rolling-back OTA channel, and fall back to full binary updates (via your existing `electron-updater` setup) only when the Electron shell itself changes.

**Status: pre-alpha, under active development.** The protocol and APIs are not stable yet.

## Packages

| Package                                                     | Description                                                                                                                               |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [`@electron-ota/core`](packages/core)                       | Pure protocol logic: manifest schemas, JCS canonicalization, Ed25519 signing, compatibility gate, update state machine, rollout bucketing |
| [`@electron-ota/electron`](packages/electron)               | Electron main-process SDK: check, download, verify, stage, activate, health check, automatic rollback                                     |
| [`electron-ota`](packages/cli)                              | CLI: init, keys, update, promote, rollback, channel, release-binary                                                                       |
| [`@electron-ota/server-contract`](packages/server-contract) | Shared API types and schemas for the device and management planes                                                                         |

## Documentation

- [Design document](docs/DESIGN.md)
- [Implementation plan](docs/PLAN.md)
- [Protocol specification](docs/protocol.md)

## Development

```sh
pnpm install
pnpm build
pnpm test
```

## License

[MIT](LICENSE)
