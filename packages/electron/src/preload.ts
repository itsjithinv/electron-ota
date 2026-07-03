/**
 * Preload entry: `@electron-ota/electron/preload`.
 *
 * Point your BrowserWindow's `preload` at this file (or call
 * `exposeOtaBridge()` from your own preload). It exposes exactly three
 * capabilities to renderer code — a health signal, a staged-update
 * notification, and version info. Deliberately NOT exposed: filesystem
 * access, download/stage/activate, rollback, or anything else that would let
 * OTA-delivered renderer code influence what gets installed.
 */
import { contextBridge, ipcRenderer } from 'electron';

import {
  IPC_GET_VERSIONS,
  IPC_MARK_HEALTHY,
  IPC_UPDATE_STAGED,
  type ElectronOtaBridge,
  type StagedNotification,
} from './bridge/channels';

export function createBridge(): ElectronOtaBridge {
  return {
    markHealthy: () => ipcRenderer.invoke(IPC_MARK_HEALTHY) as Promise<{ promoted: boolean }>,
    getVersions: () => ipcRenderer.invoke(IPC_GET_VERSIONS),
    onUpdateStaged: (callback: (update: StagedNotification) => void) => {
      const listener = (_event: unknown, update: StagedNotification) => callback(update);
      ipcRenderer.on(IPC_UPDATE_STAGED, listener);
      return () => ipcRenderer.removeListener(IPC_UPDATE_STAGED, listener);
    },
  };
}

export function exposeOtaBridge(): void {
  const bridge = createBridge();
  try {
    contextBridge.exposeInMainWorld('electronOta', bridge);
  } catch {
    // contextIsolation is disabled — strongly discouraged for apps running
    // OTA content, but the bridge still works.
    (globalThis as Record<string, unknown>)['electronOta'] = bridge;
  }
}

// This entry exists solely to be used as a preload script, so it exposes on load.
exposeOtaBridge();
