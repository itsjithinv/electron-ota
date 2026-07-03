# Binary updates & the electron-updater adapter

electron-ota ships renderers. It deliberately does **not** ship installers —
electron-updater has a decade of NSIS/Squirrel/notarization edge cases that
would be reckless to rebuild. The integration is a two-method seam:

```ts
import { autoUpdater } from 'electron-updater';
import { createElectronOtaUpdater, electronUpdaterAdapter } from '@electron-ota/electron';

const updater = createElectronOtaUpdater({
  // …
  binaryUpdates: electronUpdaterAdapter(autoUpdater), // or electronUpdaterAdapter() to lazy-require
});
```

`electron-updater` is an **optional peer dependency** — apps that never ship
shell changes (or use a different binary pipeline) skip it entirely, and any
object with `checkForBinaryUpdate(): Promise<{available, version?}>` works as
a custom adapter.

## The flow

When `checkForRendererUpdate()` finds an OTA the installed shell cannot run
(`runtime-incompatible` or `app-version-incompatible`), and an adapter is
configured, the SDK asks it whether a binary update exists:

```ts
const check = await updater.checkForRendererUpdate();
if (check.status === 'binary-update-required') {
  // check.reason: why the OTA was rejected; check.binary.version: what's available
  // Hand off to your electron-updater UX:
  await binaryAdapter.downloadBinaryUpdate?.();
  // …dialog…
  binaryAdapter.quitAndInstall?.();
}
```

The adapter is consulted, never trusted with renderer updates: nothing is
staged from an incompatible OTA regardless of what the adapter says, and the
SDK sets `autoDownload = false` on electron-updater — downloading a binary
stays an explicit app decision.

After the binary installs, the new shell boots with a new `runtimeVersion`;
the SDK purges stored OTAs that don't support it and the embedded bundle of
the new binary takes over as the fallback. Register the mapping so operators
can see which binary unlocks which runtime line:

```sh
electron-ota release-binary --version 3.5.0 --runtime runtime-8 \
  --platform darwin --arch arm64 --url https://downloads.acme.dev/Acme-3.5.0.dmg
```

(Metadata only — installers live wherever your electron-updater feed points.)

## Mac App Store caveat

MAS builds are the exception to everything above:

- App Review guideline 2.4.5(ii) and the `com.apple.security.app-sandbox`
  world forbid downloaded code that meaningfully changes app behavior.
  Interpreted-content carve-outs (2.5.2) are narrow. **Shipping renderer OTAs
  in a MAS build is an App Review risk you accept knowingly, or avoid.**
- electron-updater does not update MAS builds either — MAS apps update
  through the store, full stop.
- Practical pattern: gate the whole updater on the build flavor
  (`if (!process.mas) { createElectronOtaUpdater(…) }`), keep MAS on the
  store cadence, and let your direct-download channel enjoy OTA velocity.
