// @electron-ota/electron — Electron main-process SDK.
//
// Phase 2 of docs/PLAN.md. This is a placeholder so the workspace builds;
// the real SDK (storage, download, app:// serving, health/rollback) lands next.

export type {
  UpdateManifest,
  SignatureEnvelope,
  CheckResponse,
  SlotState,
  CompatibilityResult,
} from '@electron-ota/core';

export interface ElectronOtaUpdaterOptions {
  appVersion: string;
  runtimeVersion: string;
  channel: string;
  updateUrl: string;
  publicKeys: { keyId: string; publicKey: string }[];
  currentRendererVersion?: string;
  embeddedBundlePath?: string;
  checkOnLaunch?: boolean;
  autoDownload?: boolean;
  healthCheckTimeoutMs?: number;
  maxBootFailures?: number;
}

export function createElectronOtaUpdater(_options: ElectronOtaUpdaterOptions): never {
  throw new Error(
    '@electron-ota/electron is not implemented yet (Phase 2 of docs/PLAN.md). ' +
      'Track progress at https://github.com/electron-ota/electron-ota',
  );
}
