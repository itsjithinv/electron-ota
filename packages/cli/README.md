# @electron-ota/cli

Command-line tool for [electron-ota](https://github.com/itsjithinv/electron-ota) —
an over-the-air update system for Electron renderer bundles. Sign, publish,
promote, and roll back renderer updates from your terminal or CI.

The package installs an `electron-ota` binary (that's the command you run).

## Install

```sh
npm install -g @electron-ota/cli
electron-ota --help

# or as a dev dependency in a project
npm install -D @electron-ota/cli
npx electron-ota --help
```

## Commands

| Command                       | What it does                                            |
| ----------------------------- | ------------------------------------------------------- |
| `electron-ota init`           | Scaffold config and generate an Ed25519 signing keypair |
| `electron-ota keys`           | Manage signing keys                                     |
| `electron-ota update`         | Build, sign, and publish a renderer OTA bundle          |
| `electron-ota status`         | Show channel / release status                           |
| `electron-ota deploys`        | Inspect deploy history                                  |
| `electron-ota release-binary` | Publish a full-shell (binary) release                   |
| `electron-ota cloud`          | Manage cloud-mode projects                              |

Run any command with `--help` for its full options.

## Quick start

```sh
electron-ota init                          # config + signing keypair
electron-ota update --channel production    # sign + publish a renderer OTA
electron-ota rollback production            # undo a bad deploy, fleet-wide
```

See the [getting-started guide](https://github.com/itsjithinv/electron-ota/blob/main/docs/guides/getting-started.md)
for an end-to-end walkthrough.

## License

MIT
