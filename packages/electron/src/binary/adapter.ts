import { createRequire } from 'node:module';

/**
 * The seam between renderer OTA and full binary updates.
 *
 * electron-ota deliberately does NOT implement installer download/install —
 * electron-updater (and friends) have years of platform edge cases baked in.
 * Instead, when the compatibility gate rejects a renderer OTA because the
 * installed shell is too old (`runtime-incompatible` /
 * `app-version-incompatible`), the SDK consults this adapter and surfaces
 * `binary-update-required` so the app can hand off to its binary updater.
 */

export interface BinaryUpdateResult {
  available: boolean;
  /** Version of the available binary update, when known. */
  version?: string;
}

export interface BinaryUpdateAdapter {
  checkForBinaryUpdate(): Promise<BinaryUpdateResult>;
  /** Optional: pre-download the installer. */
  downloadBinaryUpdate?(): Promise<void>;
  /** Optional: quit and run the installer. */
  quitAndInstall?(): void;
}

/**
 * Minimal structural view of electron-updater's AppUpdater — declared here so
 * the adapter works without electron-updater installed (it is an optional
 * peer; only apps that opt into binary updates need it).
 */
export interface ElectronUpdaterLike {
  checkForUpdates(): Promise<{
    isUpdateAvailable?: boolean;
    updateInfo?: { version?: string };
  } | null>;
  downloadUpdate?(): Promise<unknown>;
  quitAndInstall?(...args: unknown[]): void;
  autoDownload?: boolean;
}

/**
 * Wraps electron-updater's autoUpdater behind the BinaryUpdateAdapter
 * interface. Pass your configured instance:
 *
 *   import { autoUpdater } from 'electron-updater';
 *   createElectronOtaUpdater({ ..., binaryUpdates: electronUpdaterAdapter(autoUpdater) });
 *
 * Calling it with no argument lazy-requires 'electron-updater' (which must
 * then be installed in your app).
 */
export function electronUpdaterAdapter(instance?: ElectronUpdaterLike): BinaryUpdateAdapter {
  let updater = instance ?? null;
  const resolve = (): ElectronUpdaterLike => {
    if (updater) return updater;
    try {
      // Lazy so this module loads without the optional peer installed.
      const requireModule = createRequire(import.meta.url);
      const mod = requireModule('electron-updater') as { autoUpdater: ElectronUpdaterLike };
      updater = mod.autoUpdater;
    } catch (error) {
      throw new Error(
        `electronUpdaterAdapter: electron-updater is not installed (${String(error)}). ` +
          'Add it to your app or pass your own updater instance.',
      );
    }
    return updater;
  };

  return {
    async checkForBinaryUpdate(): Promise<BinaryUpdateResult> {
      const au = resolve();
      // The OTA SDK only wants to KNOW; downloading is a separate decision.
      if (au.autoDownload !== undefined) au.autoDownload = false;
      const result = await au.checkForUpdates();
      // electron-updater populates updateInfo on EVERY check (even "you are
      // current"); isUpdateAvailable is the actual availability signal.
      if (result?.isUpdateAvailable !== true) return { available: false };
      const version = result.updateInfo?.version;
      return { available: true, ...(version !== undefined && { version }) };
    },
    async downloadBinaryUpdate(): Promise<void> {
      await resolve().downloadUpdate?.();
    },
    quitAndInstall(): void {
      resolve().quitAndInstall?.();
    },
  };
}
