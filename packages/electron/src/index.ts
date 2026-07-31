// @electron-ota/electron — Electron main-process SDK for renderer OTA updates.
//
// Correctness-sensitive logic (schemas, signing, compatibility, state
// machines, planBoot) lives in @electron-ota/core; this package is
// orchestration and I/O around it.

export {
  createElectronOtaUpdater,
  type ElectronOtaUpdater,
  type BusyCode,
  type CheckResult,
  type DownloadResult,
  type ActivateResult,
  type ActivateNowResult,
  type StartResult,
  type UpdaterState,
} from './updater';

export type { ElectronOtaUpdaterOptions } from './options';
export {
  electronUpdaterAdapter,
  type BinaryUpdateAdapter,
  type BinaryUpdateResult,
  type ElectronUpdaterLike,
} from './binary/adapter';
export type { UpdaterEvents, UpdaterEventName } from './events';
export type { Logger } from './util/logger';
export type { FetchLike } from './source/http-source';
export type { ElectronOtaBridge, OtaVersions, StagedNotification } from './bridge/channels';

// Re-exported so app code can reuse protocol types without another import.
export type {
  UpdateManifest,
  SignatureEnvelope,
  CheckResponse,
  SlotState,
  CompatibilityResult,
  PublicKeyEntry,
} from '@electron-ota/core';
