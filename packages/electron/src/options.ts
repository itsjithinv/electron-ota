import { deriveKeyId, type PublicKeyEntry } from '@electron-ota/core';

import type { BinaryUpdateAdapter } from './binary/adapter';
import type { FetchLike } from './source/http-source';
import type { Logger } from './util/logger';

export interface ElectronOtaUpdaterOptions {
  /** Installed app version (usually `app.getVersion()`). */
  appVersion: string;
  /** Opaque shell/renderer contract name, e.g. 'runtime-7'. */
  runtimeVersion: string;
  /** Channel this install follows, e.g. 'production'. */
  channel: string;
  /** Base URL of the update site (static host, or a cloud host's /p/<project>). */
  updateUrl: string;
  /**
   * Project slug for device telemetry. Defaults to deriving it from a
   * /p/<slug> updateUrl; static hosts have neither, and event reporting
   * stays disabled.
   */
  project?: string;
  /**
   * The projectId this install accepts updates for. STRONGLY RECOMMENDED:
   * one signing key often signs several projects (shared CI), and this is
   * what stops a validly-signed manifest for app X from being applied to
   * app Y. When unset, cross-project pinning is disabled (a one-time warning
   * is logged at start()).
   */
  projectId?: string;
  /**
   * Trusted Ed25519 public key(s), base64 raw. A bare string derives its
   * keyId automatically; pass entries to control keyIds / trust several keys.
   */
  publicKey: string | PublicKeyEntry[];
  /**
   * Optional ingest token sent as the `x-ota-ingest-token` header on device
   * telemetry event POSTs. Set it when the events endpoint requires one.
   */
  ingestToken?: string;
  /** Renderer version shipped inside the embedded bundle (display only). */
  currentRendererVersion?: string;
  /** Absolute path of the embedded (factory fallback) renderer directory. */
  embeddedBundlePath: string;
  /** Entrypoint inside the embedded bundle. Default 'index.html'. */
  embeddedEntrypoint?: string;
  /** Probation watchdog: how long a pending update has to call markHealthy(). Default 30_000. */
  healthCheckTimeoutMs?: number;
  /** Boot attempts before a pending update is rolled back + blacklisted. Default 2. */
  maxBootAttempts?: number;
  /**
   * What to do when a probation boot fails while running: 'relaunch' restarts
   * the app so planBoot() can retry/rollback (default); 'quit' just exits and
   * relies on the next manual launch. There is intentionally no 'ignore'.
   */
  probationFailureAction?: 'relaunch' | 'quit';
  /**
   * Weak health signal: promote when the window finishes loading instead of
   * waiting for an explicit markHealthy(). Off by default — a renderer can
   * paint and still be broken. Prefer calling markHealthy() after your app's
   * first meaningful successful action.
   */
  promoteOnDidFinishLoad?: boolean;
  /** Budget for the stale-pending network check during start(). Default 3_000. */
  stalePendingCheckTimeoutMs?: number;
  /**
   * Bundle-download stall watchdog: if no bytes arrive for this long the
   * download aborts with a clear error instead of hanging forever (silent
   * proxies, antivirus-strangled sockets). The `.partial` file is kept, so
   * the next downloadRendererUpdate() resumes where it stopped.
   * Default 30_000.
   */
  downloadStallTimeoutMs?: number;
  /**
   * Hard ceiling on the total *decompressed* size of a renderer bundle, in
   * bytes. Bundle extraction refuses to write past this — both up front from
   * the zip's declared sizes and, authoritatively, from the actual bytes
   * streamed out — so a signed-but-pathological or buggy bundle (a small zip
   * that inflates to tens of gigabytes) can never fill the user's disk and
   * corrupt a live database mid-write. Signing does not protect against this:
   * it is hostile/broken *content*, and the publisher key could be its source.
   *
   * When unset the cap is derived per-bundle as `max(500 MB, 20× the
   * compressed zip size)` — generous for a real renderer bundle, while 20×
   * still trips well below any zip-bomb ratio. Set an explicit number to
   * override (e.g. a stricter fixed cap for a known-small renderer).
   */
  maxDecompressedBytes?: number;
  /**
   * Optional full-binary-update integration (e.g. electronUpdaterAdapter()).
   * Consulted when a renderer OTA is rejected because the installed shell is
   * too old; never used for renderer updates themselves.
   */
  binaryUpdates?: BinaryUpdateAdapter;
  /**
   * Register the privileged scheme automatically at create time (must happen
   * before app ready). Set false if your app calls
   * `protocol.registerSchemesAsPrivileged` itself — note Electron replaces
   * the whole list on each call, so exactly one place must own it.
   */
  registerScheme?: boolean;
  /** Scheme/host of the bundle protocol. Default app://bundle. */
  protocolScheme?: string;
  protocolHost?: string;
  /**
   * Decides whether a webContents URL belongs to the renderer bundle. Probation
   * health and crash signals are only honoured for URLs that pass — DevTools,
   * splash windows and PDF viewers must never settle probation.
   *
   * Defaults to matching `<protocolScheme>://<protocolHost>`. Override it when
   * the app loads the bundle itself instead of through the protocol handler
   * (e.g. `loadFile()` on the staged directory to keep a `file://` origin, so
   * existing localStorage/IndexedDB survive) — otherwise no URL matches and
   * crash detection silently stops working.
   */
  bundleUrlPredicate?: (url: string) => boolean;
  logger?: Logger;
  /** Injectable for tests. */
  fetchImpl?: FetchLike;
  /** Override the storage root (defaults to Electron's userData path). */
  storageDir?: string;
  now?: () => Date;
}

export interface ResolvedOptions {
  appVersion: string;
  runtimeVersion: string;
  channel: string;
  updateUrl: string;
  project: string | undefined;
  projectId: string | undefined;
  ingestToken: string | undefined;
  publicKeys: PublicKeyEntry[];
  currentRendererVersion: string;
  embeddedBundlePath: string;
  embeddedEntrypoint: string;
  healthCheckTimeoutMs: number;
  maxBootAttempts: number;
  probationFailureAction: 'relaunch' | 'quit';
  promoteOnDidFinishLoad: boolean;
  stalePendingCheckTimeoutMs: number;
  downloadStallTimeoutMs: number;
  maxDecompressedBytes: number | undefined;
  binaryUpdates: BinaryUpdateAdapter | undefined;
  registerScheme: boolean;
  protocolScheme: string;
  protocolHost: string;
  bundleUrlPredicate?: (url: string) => boolean;
  logger?: Logger;
  fetchImpl?: FetchLike;
  storageDir?: string;
  now: () => Date;
}

export function resolveOptions(options: ElectronOtaUpdaterOptions): ResolvedOptions {
  for (const field of [
    'appVersion',
    'runtimeVersion',
    'channel',
    'updateUrl',
    'embeddedBundlePath',
  ] as const) {
    if (!options[field]) throw new TypeError(`createElectronOtaUpdater: "${field}" is required`);
  }
  const publicKeys: PublicKeyEntry[] =
    typeof options.publicKey === 'string'
      ? [{ keyId: deriveKeyId(options.publicKey), publicKey: options.publicKey }]
      : options.publicKey;
  if (publicKeys.length === 0) {
    throw new TypeError('createElectronOtaUpdater: at least one trusted public key is required');
  }

  return {
    appVersion: options.appVersion,
    runtimeVersion: options.runtimeVersion,
    channel: options.channel,
    updateUrl: options.updateUrl,
    project: options.project,
    projectId: options.projectId,
    ingestToken: options.ingestToken,
    publicKeys,
    currentRendererVersion: options.currentRendererVersion ?? options.appVersion,
    embeddedBundlePath: options.embeddedBundlePath,
    embeddedEntrypoint: options.embeddedEntrypoint ?? 'index.html',
    healthCheckTimeoutMs: options.healthCheckTimeoutMs ?? 30_000,
    maxBootAttempts: options.maxBootAttempts ?? 2,
    probationFailureAction: options.probationFailureAction ?? 'relaunch',
    promoteOnDidFinishLoad: options.promoteOnDidFinishLoad ?? false,
    stalePendingCheckTimeoutMs: options.stalePendingCheckTimeoutMs ?? 3_000,
    downloadStallTimeoutMs: options.downloadStallTimeoutMs ?? 30_000,
    maxDecompressedBytes: options.maxDecompressedBytes,
    binaryUpdates: options.binaryUpdates,
    registerScheme: options.registerScheme ?? true,
    protocolScheme: options.protocolScheme ?? 'app',
    protocolHost: options.protocolHost ?? 'bundle',
    ...(options.bundleUrlPredicate !== undefined && {
      bundleUrlPredicate: options.bundleUrlPredicate,
    }),
    ...(options.logger !== undefined && { logger: options.logger }),
    ...(options.fetchImpl !== undefined && { fetchImpl: options.fetchImpl }),
    ...(options.storageDir !== undefined && { storageDir: options.storageDir }),
    now: options.now ?? (() => new Date()),
  };
}
