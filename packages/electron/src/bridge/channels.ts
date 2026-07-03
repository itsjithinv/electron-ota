/** IPC channel names shared by the main-process bridge and the preload script. */
export const IPC_MARK_HEALTHY = 'electron-ota:mark-healthy';
export const IPC_GET_VERSIONS = 'electron-ota:get-versions';
export const IPC_UPDATE_STAGED = 'electron-ota:update-staged';

export interface OtaVersions {
  appVersion: string;
  runtimeVersion: string;
  channel: string;
  rendererVersion: string;
  activeUpdateId: string | null;
  probation: boolean;
}

export interface StagedNotification {
  updateId: string;
  rendererVersion: string;
}

/** Shape exposed on `window.electronOta` by the preload bridge. */
export interface ElectronOtaBridge {
  markHealthy(): Promise<{ promoted: boolean }>;
  getVersions(): Promise<OtaVersions>;
  onUpdateStaged(callback: (update: StagedNotification) => void): () => void;
}
