import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
  createInitialSessionState,
  discardPending,
  isBlacklisted,
  isCompatible,
  isPendingStale,
  planBoot,
  promote,
  rollbackToEmbedded as slotRollbackToEmbedded,
  rollbackToPrevious as slotRollbackToPrevious,
  sessionReducer,
  stage,
  verifyCheckResponse,
  verifyManifestSignature,
  type CheckResponse,
  type SessionEvent,
  type SessionState,
  type SignatureEnvelope,
  type SlotState,
  type UpdateManifest,
} from '@electron-ota/core';

import {
  IPC_GET_VERSIONS,
  IPC_MARK_HEALTHY,
  IPC_UPDATE_STAGED,
  type OtaVersions,
} from './bridge/channels';
import { downloadBundle, DownloadError } from './download/download';
import { extractZipSafely } from './download/extract';
import { UpdaterEventEmitter, type UpdaterEventName, type UpdaterEvents } from './events';
import { EventReporter } from './events-reporter';
import { resolveOptions, type ElectronOtaUpdaterOptions, type ResolvedOptions } from './options';
import {
  bundleDir,
  downloadFile,
  otaPaths,
  updateDir,
  updateManifestFile,
  type OtaPaths,
} from './paths';
import { createBundleProtocolHandler } from './serve/protocol';
import { createHttpManifestSource, type ManifestSource } from './source/http-source';
import {
  collectGarbage,
  purgeIncompatibleUpdates,
  readStoredManifest,
  storedUpdateExists,
} from './storage/gc';
import { MutationLock } from './storage/lock';
import { StateStore } from './storage/state-store';
import { writeFileAtomic } from './util/atomic';
import { createFileLogger, silentLogger, type Logger } from './util/logger';

// Electron is a peer dependency loaded lazily so this module stays importable
// (and unit-testable) in plain Node. The type-only import adds no runtime dep.
import type * as ElectronNamespace from 'electron';
type ElectronApi = typeof ElectronNamespace;

const requireModule = createRequire(import.meta.url);
function getElectron(): ElectronApi {
  return requireModule('electron') as ElectronApi;
}

export type CheckResult =
  | { status: 'update-available'; manifest: UpdateManifest }
  | { status: 'up-to-date' }
  | { status: 'staged'; manifest: UpdateManifest }
  | { status: 'incompatible'; reason: string; manifest: UpdateManifest }
  | {
      status: 'binary-update-required';
      reason: string;
      manifest: UpdateManifest;
      binary: { version?: string };
    }
  | { status: 'blacklisted'; updateId: string }
  | { status: 'rolled-back-by-directive' }
  | { status: 'error'; code: string; message: string };

export interface StartResult {
  /** URL to pass to `BrowserWindow.loadURL()`. */
  url: string;
  mode: 'embedded' | 'update';
  updateId: string | null;
  /** True when a pending update is booting under the health watchdog. */
  probation: boolean;
}

export interface UpdaterState {
  session: SessionState;
  slots: SlotState;
  active: { mode: 'embedded' | 'update'; updateId: string | null; probation: boolean } | null;
}

export interface ElectronOtaUpdater {
  start(): Promise<StartResult>;
  checkForRendererUpdate(): Promise<CheckResult>;
  downloadRendererUpdate(): Promise<void>;
  activateOnNextLaunch(): Promise<void>;
  restartToApply(): void;
  getState(): UpdaterState;
  markHealthy(): Promise<{ promoted: boolean }>;
  rollbackToPrevious(reason?: string): Promise<void>;
  rollbackToEmbedded(reason?: string): Promise<void>;
  discardPending(reason?: string): Promise<void>;
  on<E extends UpdaterEventName>(event: E, listener: UpdaterEvents[E]): () => void;
  off<E extends UpdaterEventName>(event: E, listener: UpdaterEvents[E]): void;
  /** Release locks/timers. Called automatically on app quit. */
  dispose(): Promise<void>;
}

class Updater implements ElectronOtaUpdater {
  private readonly opts: ResolvedOptions;
  private readonly emitter = new UpdaterEventEmitter();
  private logger: Logger = silentLogger;
  private paths!: OtaPaths;
  private store!: StateStore;
  private lock!: MutationLock;
  private source!: ManifestSource;

  private session: SessionState = createInitialSessionState();
  private slots: SlotState | null = null;
  private started: StartResult | null = null;

  /** Raw manifest + envelope from the last successful check — needed for stage-time re-verification. */
  private candidate: {
    rawManifest: unknown;
    manifest: UpdateManifest;
    signature: SignatureEnvelope;
    manifestUrl: string;
  } | null = null;
  private readyToStage: string | null = null;

  private watchdogTimer: NodeJS.Timeout | null = null;
  private probationSettled = false;
  private disposed = false;

  private deviceId: string | null = null;
  private reporter: EventReporter | null = null;

  constructor(rawOptions: ElectronOtaUpdaterOptions) {
    this.opts = resolveOptions(rawOptions);
    if (this.opts.registerScheme) this.registerPrivilegedScheme();
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<StartResult> {
    if (this.started) return this.started;
    const electron = getElectron();
    await electron.app.whenReady();

    const storageRoot = this.opts.storageDir ?? electron.app.getPath('userData');
    this.paths = otaPaths(storageRoot);
    await fs.mkdir(this.paths.updatesDir, { recursive: true });
    await fs.mkdir(this.paths.downloadsDir, { recursive: true });
    this.logger = createFileLogger(this.paths.logsDir, this.opts.logger);

    this.lock = new MutationLock(path.join(this.paths.locksDir, 'updater.lock'));
    await this.lock.acquire();
    electron.app.once('will-quit', () => void this.dispose());

    this.store = new StateStore({
      stateFile: this.paths.stateFile,
      runtimeVersion: this.opts.runtimeVersion,
      channel: this.opts.channel,
      logger: this.logger,
      now: this.opts.now,
    });
    this.source = createHttpManifestSource({
      updateUrl: this.opts.updateUrl,
      channel: this.opts.channel,
      runtimeVersion: this.opts.runtimeVersion,
      platform: process.platform,
      arch: process.arch,
      logger: this.logger,
      ...(this.opts.fetchImpl !== undefined && { fetchImpl: this.opts.fetchImpl }),
    });

    // Anonymous random device id — rollout bucketing + adoption counting only.
    this.deviceId = await this.loadOrCreateDeviceId();
    this.reporter = new EventReporter({
      updateUrl: this.opts.updateUrl,
      project: this.opts.project,
      channel: this.opts.channel,
      deviceId: this.deviceId,
      fetchImpl: this.opts.fetchImpl,
      logger: this.logger,
      now: this.opts.now,
    });

    const loaded = await this.store.load();
    let state = loaded.state;
    if (loaded.source !== 'disk') {
      this.logger.info('state initialized', { source: loaded.source });
    }

    // A channel switch invalidates a pending update staged for the old channel.
    if (state.channel !== this.opts.channel) {
      this.logger.info('channel changed', { from: state.channel, to: this.opts.channel });
      if (state.pending) state = discardPending(state);
      state = { ...state, channel: this.opts.channel };
    }

    // Binary update changed the runtime → drop incompatible stored updates.
    state = await purgeIncompatibleUpdates(
      this.paths,
      state,
      this.opts.runtimeVersion,
      this.logger,
    );

    // Stale-pending protection (docs/protocol.md §6.5).
    state = await this.applyStalePendingProtection(state);

    // The launch decision. planBoot() increments bootAttempts for a pending
    // update; persisting BEFORE any pending code loads is what makes
    // crash-loop detection survive hard crashes.
    const plan = planBoot(state, {
      maxBootAttempts: this.opts.maxBootAttempts,
      timestamp: this.opts.now().toISOString(),
    });
    state = plan.state;

    // Repair: a slot pointing at an update whose files vanished (user wiped
    // dirs, antivirus quarantine) must not brick the app.
    if (
      plan.boot.type === 'update' &&
      !(await storedUpdateExists(this.paths, plan.boot.updateId))
    ) {
      this.logger.error('active update files missing; repairing to embedded', {
        updateId: plan.boot.updateId,
      });
      if (state.pending?.updateId === plan.boot.updateId) state = discardPending(state);
      if (state.current.type === 'update' && state.current.updateId === plan.boot.updateId) {
        state = { ...state, current: { type: 'embedded' } };
      }
      await this.persist(state);
      return this.finishStart(electron, { type: 'embedded' }, false);
    }

    await this.persist(state);
    if (plan.discardedPending) {
      this.emit('blacklisted', {
        updateId: plan.discardedPending.updateId,
        reason: plan.discardedPending.reason,
      });
      this.emit('rollback', {
        reason: plan.discardedPending.reason,
        updateId: plan.discardedPending.updateId,
      });
      this.reporter?.report('rolled_back', plan.discardedPending.updateId, {
        reason: plan.discardedPending.reason,
      });
    }

    return this.finishStart(electron, plan.boot, plan.probation);
  }

  private async finishStart(
    electron: ElectronApi,
    boot: SlotState['current'],
    probation: boolean,
  ): Promise<StartResult> {
    const bundleRoot =
      boot.type === 'update' ? bundleDir(this.paths, boot.updateId) : this.opts.embeddedBundlePath;
    const entrypoint =
      boot.type === 'update'
        ? ((await readStoredManifest(this.paths, boot.updateId))?.entrypoint ?? 'index.html')
        : this.opts.embeddedEntrypoint;

    const handler = createBundleProtocolHandler({
      bundleRoot,
      host: this.opts.protocolHost,
      logger: this.logger,
    });
    if (electron.protocol.isProtocolHandled(this.opts.protocolScheme)) {
      electron.protocol.unhandle(this.opts.protocolScheme);
    }
    electron.protocol.handle(this.opts.protocolScheme, handler);

    this.installIpcBridge(electron);
    if (probation) this.armProbationWatchdog(electron);

    await collectGarbage(this.paths, this.mustSlots(), this.logger);

    this.started = {
      url: `${this.opts.protocolScheme}://${this.opts.protocolHost}/${entrypoint}`,
      mode: boot.type,
      updateId: boot.type === 'update' ? boot.updateId : null,
      probation,
    };
    this.logger.info('started', { ...this.started });
    return this.started;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.disarmWatchdog();
    await this.lock?.release().catch(() => undefined);
  }

  // ------------------------------------------------------------------- check

  async checkForRendererUpdate(): Promise<CheckResult> {
    this.assertStarted();
    this.dispatch({ type: 'CHECK_STARTED' });
    this.emit('checking');

    let verified:
      { ok: true; response: CheckResponse } | { ok: false; reason: string; message?: string };
    let rawManifest: unknown = null;
    let manifestUrl = '';
    try {
      const fetched = await this.source.fetchCheckResponse({ query: this.checkQuery() });
      manifestUrl = fetched.manifestUrl;
      rawManifest = (fetched.raw as { manifest?: unknown } | null)?.manifest ?? null;
      verified = verifyCheckResponse(fetched.raw, this.opts.publicKeys);
    } catch (error) {
      return this.checkFailed('network-error', String(error));
    }
    if (!verified.ok) {
      return this.checkFailed(verified.reason, verified.message ?? 'check response rejected');
    }

    const response = verified.response;
    if (response.type === 'noUpdate') {
      return this.checkNoUpdate('server reports no update');
    }
    if (response.type === 'rollBackToEmbedded') {
      this.logger.warn('server directive: roll back to embedded', { reason: response.reason });
      await this.applyRollbackToEmbedded(response.reason ?? 'server-directive');
      this.dispatch({ type: 'CHECK_COMPLETED_NO_UPDATE' });
      return { status: 'rolled-back-by-directive' };
    }

    const { manifest, signature } = response;
    const slots = this.mustSlots();

    if (isBlacklisted(slots, manifest.updateId)) {
      this.checkNoUpdate(`update ${manifest.updateId} is blacklisted on this device`);
      return { status: 'blacklisted', updateId: manifest.updateId };
    }
    if (slots.current.type === 'update' && slots.current.updateId === manifest.updateId) {
      return this.checkNoUpdate('already running this update');
    }
    if (slots.pending?.updateId === manifest.updateId) {
      this.checkNoUpdate('update already staged');
      return { status: 'staged', manifest };
    }

    const compat = isCompatible(manifest, this.compatTarget());
    if (!compat.compatible) {
      this.checkNoUpdate(compat.message);
      // A renderer update exists but this shell cannot run it — the fix is a
      // full binary update. Ask the adapter (if configured) whether one exists.
      if (
        this.opts.binaryUpdates &&
        (compat.reason === 'runtime-incompatible' || compat.reason === 'app-version-incompatible')
      ) {
        try {
          const binary = await this.opts.binaryUpdates.checkForBinaryUpdate();
          if (binary.available) {
            this.logger.info('binary update required and available', {
              reason: compat.reason,
              version: binary.version,
            });
            this.emit('binary-update-required', {
              reason: compat.reason,
              ...(binary.version !== undefined && { version: binary.version }),
            });
            return {
              status: 'binary-update-required',
              reason: compat.reason,
              manifest,
              binary: { ...(binary.version !== undefined && { version: binary.version }) },
            };
          }
        } catch (error) {
          this.logger.warn('binary update adapter failed', { error: String(error) });
        }
      }
      return { status: 'incompatible', reason: compat.reason, manifest };
    }

    this.candidate = { rawManifest, manifest, signature, manifestUrl };
    this.readyToStage = null;
    this.dispatch({ type: 'CHECK_COMPLETED_UPDATE', manifest, signature });
    this.emit('update-available', manifest);
    return { status: 'update-available', manifest };
  }

  // ---------------------------------------------------------------- download

  async downloadRendererUpdate(): Promise<void> {
    this.assertStarted();
    const candidate = this.candidate;
    if (this.session.status !== 'update-available' || !candidate) {
      throw new Error(
        'downloadRendererUpdate: no update available (call checkForRendererUpdate first)',
      );
    }
    const { manifest } = candidate;
    const dest = downloadFile(this.paths, manifest.updateId);

    this.dispatch({ type: 'DOWNLOAD_STARTED' });
    this.reporter?.report('download_start', manifest.updateId);
    try {
      const bundleUrl = new URL(manifest.bundle.url, candidate.manifestUrl).toString();
      await downloadBundle({
        url: bundleUrl,
        expectedSha256: manifest.bundle.sha256,
        expectedSize: manifest.bundle.size,
        destFile: dest,
        logger: this.logger,
        ...(this.opts.fetchImpl !== undefined && { fetchImpl: this.opts.fetchImpl }),
        onProgress: (bytesDownloaded, totalBytes) => {
          this.dispatch({ type: 'DOWNLOAD_PROGRESS', bytesDownloaded });
          this.emit('downloading', { bytesDownloaded, totalBytes });
        },
      });
    } catch (error) {
      const code = error instanceof DownloadError ? error.code : 'download-error';
      this.dispatch({ type: 'DOWNLOAD_FAILED', error: { code, message: String(error) } });
      this.emit('failed', { code, message: String(error) });
      throw error;
    }

    // sha256 verified during streaming (order step 1). Now: signature (2),
    // compatibility re-check (3), extract (4). Slot write happens in
    // activateOnNextLaunch() (5).
    this.dispatch({ type: 'DOWNLOAD_COMPLETED' });
    this.emit('verifying', { updateId: manifest.updateId });
    try {
      const signatureVerdict = verifyManifestSignature(
        candidate.rawManifest,
        candidate.signature,
        this.opts.publicKeys,
      );
      if (!signatureVerdict.ok) {
        throw new Error(`manifest signature rejected at stage time: ${signatureVerdict.reason}`);
      }
      const compat = isCompatible(manifest, this.compatTarget());
      if (!compat.compatible) {
        throw new Error(`compatibility re-check failed: ${compat.message}`);
      }

      const dir = updateDir(this.paths, manifest.updateId);
      const finalBundleDir = bundleDir(this.paths, manifest.updateId);
      const tmpBundleDir = path.join(dir, 'bundle.partial');
      await fs.rm(dir, { recursive: true, force: true });
      await extractZipSafely(dest, tmpBundleDir);
      await fs.rename(tmpBundleDir, finalBundleDir);
      await writeFileAtomic(
        updateManifestFile(this.paths, manifest.updateId),
        `${JSON.stringify({ manifest: candidate.rawManifest, signature: candidate.signature }, null, 2)}\n`,
      );
      await fs.rm(dest, { force: true });
    } catch (error) {
      await fs
        .rm(updateDir(this.paths, manifest.updateId), { recursive: true, force: true })
        .catch(() => undefined);
      const code = 'verify-failed';
      this.dispatch({ type: 'VERIFY_FAILED', error: { code, message: String(error) } });
      this.emit('failed', { code, message: String(error) });
      this.reporter?.report('verify_failure', manifest.updateId, { message: String(error) });
      throw error;
    }

    this.readyToStage = manifest.updateId;
    this.reporter?.report('download_complete', manifest.updateId);
    this.logger.info('update downloaded and verified', { updateId: manifest.updateId });
  }

  // ---------------------------------------------------------------- activate

  async activateOnNextLaunch(): Promise<void> {
    this.assertStarted();
    const candidate = this.candidate;
    if (!candidate || this.readyToStage !== candidate.manifest.updateId) {
      throw new Error(
        'activateOnNextLaunch: no verified update (call downloadRendererUpdate first)',
      );
    }
    const { manifest } = candidate;

    const state = stage(this.mustSlots(), {
      updateId: manifest.updateId,
      rendererVersion: manifest.rendererVersion,
      verifiedAt: this.opts.now().toISOString(),
    });
    await this.persist(state);
    this.dispatch({ type: 'STAGED' });
    this.emit('staged', manifest);
    this.reporter?.report('staged', manifest.updateId);
    this.notifyRenderersStaged(manifest);
    this.logger.info('update staged for next launch', { updateId: manifest.updateId });
  }

  restartToApply(): void {
    const electron = getElectron();
    electron.app.relaunch();
    electron.app.exit(0);
  }

  // ------------------------------------------------------------------ health

  async markHealthy(): Promise<{ promoted: boolean }> {
    const slots = this.mustSlots();
    if (!this.started?.probation || this.probationSettled || !slots.pending) {
      return { promoted: false };
    }
    this.probationSettled = true;
    this.disarmWatchdog();

    const promotedState = promote(slots);
    await this.persist(promotedState);
    const current = promotedState.current as {
      updateId: string;
      rendererVersion: string;
      type: 'update';
    };
    this.emit('promoted', { updateId: current.updateId, rendererVersion: current.rendererVersion });
    this.reporter?.report('promoted', current.updateId);
    this.reporter?.report('health_ok', current.updateId);
    this.logger.info('update promoted after health check', { updateId: current.updateId });
    await collectGarbage(this.paths, promotedState, this.logger);
    return { promoted: true };
  }

  private armProbationWatchdog(electron: ElectronApi): void {
    this.probationSettled = false;
    this.watchdogTimer = setTimeout(() => {
      void this.failProbation('health-check-timeout');
    }, this.opts.healthCheckTimeoutMs);
    this.watchdogTimer.unref?.();

    electron.app.on('web-contents-created', (_event, webContents) => {
      webContents.on('render-process-gone', (_e, details) => {
        void this.failProbation(`render-process-gone:${details.reason}`);
      });
      if (this.opts.promoteOnDidFinishLoad) {
        webContents.once('did-finish-load', () => void this.markHealthy());
      }
    });
    // Windows created before start() resolved (uncommon) are not watched for
    // crashes; the watchdog timeout still covers them.
  }

  /**
   * The pending update stays pending — planBoot() on the next launch retries
   * or rolls back based on the already-persisted bootAttempts. Failing fast
   * here (relaunch/quit) is what turns "white screen forever" into "one more
   * boot, then automatic rollback".
   */
  private async failProbation(reason: string): Promise<void> {
    if (!this.started?.probation || this.probationSettled) return;
    this.probationSettled = true;
    this.disarmWatchdog();
    this.logger.error('probation failed', { reason, action: this.opts.probationFailureAction });
    this.emit('failed', { code: 'probation-failed', message: reason });
    this.reporter?.report('boot_failure', this.mustSlots().pending?.updateId, { reason });

    const electron = getElectron();
    await this.dispose();
    if (this.opts.probationFailureAction === 'relaunch') electron.app.relaunch();
    electron.app.exit(0);
  }

  private disarmWatchdog(): void {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  // --------------------------------------------------------------- rollbacks

  async rollbackToPrevious(reason = 'manual-rollback'): Promise<void> {
    this.assertStarted();
    const state = slotRollbackToPrevious(this.mustSlots(), {
      reason,
      timestamp: this.opts.now().toISOString(),
    });
    const demoted = this.mustSlots().current;
    await this.persist(state);
    this.emit('rollback', {
      reason,
      ...(demoted.type === 'update' && { updateId: demoted.updateId }),
    });
    await collectGarbage(this.paths, state, this.logger);
    this.logger.info('rolled back to previous; restart to take effect', { reason });
  }

  async rollbackToEmbedded(reason = 'manual-rollback'): Promise<void> {
    this.assertStarted();
    await this.applyRollbackToEmbedded(reason);
  }

  async discardPending(reason = 'manual-discard'): Promise<void> {
    this.assertStarted();
    const pending = this.mustSlots().pending;
    if (!pending) return;
    const state = discardPending(this.mustSlots());
    await this.persist(state);
    this.emit('pending-discarded', { updateId: pending.updateId, reason });
    await collectGarbage(this.paths, state, this.logger);
  }

  private async applyRollbackToEmbedded(reason: string): Promise<void> {
    const before = this.mustSlots();
    const state = slotRollbackToEmbedded(before, {
      reason,
      timestamp: this.opts.now().toISOString(),
    });
    await this.persist(state);
    this.emit('rollback', {
      reason,
      ...(before.current.type === 'update' && { updateId: before.current.updateId }),
    });
    await collectGarbage(this.paths, state, this.logger);
    this.logger.info('rolled back to embedded; restart to take effect', { reason });
  }

  // ------------------------------------------------------------------- state

  getState(): UpdaterState {
    return {
      session: this.session,
      slots: this.mustSlots(),
      active: this.started
        ? {
            mode: this.started.mode,
            updateId: this.started.updateId,
            probation: this.started.probation,
          }
        : null,
    };
  }

  on<E extends UpdaterEventName>(event: E, listener: UpdaterEvents[E]): () => void {
    return this.emitter.on(event, listener);
  }

  off<E extends UpdaterEventName>(event: E, listener: UpdaterEvents[E]): void {
    this.emitter.off(event, listener);
  }

  // ----------------------------------------------------------------- private

  /**
   * Before activating a pending update, ask the channel whether it is still
   * active. Offline policy: the update was verified as active at stage time
   * (lastVerifiedAt), so with no fresh information it MAY activate — a
   * developer rollback cannot reach devices that never come online anyway.
   */
  private async applyStalePendingProtection(state: SlotState): Promise<SlotState> {
    if (!state.pending) return state;
    let activeIds: string[] | null = null;
    try {
      const fetched = await this.source.fetchCheckResponse({
        timeoutMs: this.opts.stalePendingCheckTimeoutMs,
        query: this.checkQuery(state),
      });
      const verified = verifyCheckResponse(fetched.raw, this.opts.publicKeys);
      if (verified.ok) {
        if (verified.response.type === 'update') activeIds = [verified.response.manifest.updateId];
        else if (verified.response.type === 'noUpdate') activeIds = [];
        else {
          // rollBackToEmbedded directive outranks any pending update.
          this.logger.warn('rollback directive received during stale-pending check');
          let next = discardPending(state);
          next = slotRollbackToEmbedded(next, {
            reason: 'server-directive',
            timestamp: this.opts.now().toISOString(),
          });
          this.emit('rollback', { reason: 'server-directive' });
          return next;
        }
      }
    } catch (error) {
      this.logger.info('stale-pending check skipped (offline?)', { error: String(error) });
    }

    if (activeIds !== null && isPendingStale(state, activeIds)) {
      const updateId = state.pending.updateId;
      this.logger.warn('pending update no longer active for channel; discarding', { updateId });
      const next = discardPending(state); // stale ≠ broken: no blacklist
      this.emit('pending-discarded', { updateId, reason: 'no-longer-active' });
      this.reporter?.report('pending_discarded', updateId, { reason: 'no-longer-active' });
      return next;
    }
    return state;
  }

  private installIpcBridge(electron: ElectronApi): void {
    electron.ipcMain.removeHandler(IPC_MARK_HEALTHY);
    electron.ipcMain.removeHandler(IPC_GET_VERSIONS);
    electron.ipcMain.handle(IPC_MARK_HEALTHY, () => this.markHealthy());
    electron.ipcMain.handle(IPC_GET_VERSIONS, (): OtaVersions => {
      const slots = this.mustSlots();
      return {
        appVersion: this.opts.appVersion,
        runtimeVersion: this.opts.runtimeVersion,
        channel: this.opts.channel,
        rendererVersion:
          this.started?.mode === 'update' && this.started.updateId
            ? this.rendererVersionOf(this.started.updateId, slots)
            : this.opts.currentRendererVersion,
        activeUpdateId: this.started?.updateId ?? null,
        probation: this.started?.probation ?? false,
      };
    });
  }

  private rendererVersionOf(updateId: string, slots: SlotState): string {
    if (slots.pending?.updateId === updateId) return slots.pending.rendererVersion;
    if (slots.current.type === 'update' && slots.current.updateId === updateId) {
      return slots.current.rendererVersion;
    }
    return this.opts.currentRendererVersion;
  }

  private notifyRenderersStaged(manifest: UpdateManifest): void {
    try {
      const electron = getElectron();
      for (const wc of electron.webContents.getAllWebContents()) {
        wc.send(IPC_UPDATE_STAGED, {
          updateId: manifest.updateId,
          rendererVersion: manifest.rendererVersion,
        });
      }
    } catch {
      /* no renderer to notify */
    }
  }

  private registerPrivilegedScheme(): void {
    try {
      const electron = getElectron();
      electron.protocol.registerSchemesAsPrivileged([
        {
          scheme: this.opts.protocolScheme,
          privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false },
        },
      ]);
    } catch (error) {
      // Already past app-ready (or the app registered schemes itself):
      // protocol.handle still works, some web-platform features may not.
      (this.opts.logger ?? silentLogger).warn?.(
        `electron-ota: could not register privileged scheme: ${String(error)}`,
      );
    }
  }

  /** Device enrichment sent with manifest checks (harmless on static hosts). */
  private checkQuery(state?: SlotState): Record<string, string> {
    const slots = state ?? this.slots;
    const query: Record<string, string> = { appVersion: this.opts.appVersion };
    if (this.deviceId) query['deviceId'] = this.deviceId;
    if (slots?.current.type === 'update') query['currentUpdateId'] = slots.current.updateId;
    return query;
  }

  private async loadOrCreateDeviceId(): Promise<string> {
    const file = path.join(this.paths.root, 'device-id');
    try {
      const existing = (await fs.readFile(file, 'utf8')).trim();
      if (existing.length > 0) return existing;
    } catch {
      /* first run */
    }
    const deviceId = randomUUID();
    await writeFileAtomic(file, `${deviceId}\n`);
    return deviceId;
  }

  private compatTarget() {
    return {
      runtimeVersion: this.opts.runtimeVersion,
      appVersion: this.opts.appVersion,
      platform: process.platform,
      arch: process.arch,
    };
  }

  private checkFailed(code: string, message: string): CheckResult {
    this.dispatch({ type: 'CHECK_FAILED', error: { code, message } });
    this.emit('failed', { code, message });
    return { status: 'error', code, message };
  }

  private checkNoUpdate(reason: string): CheckResult {
    this.dispatch({ type: 'CHECK_COMPLETED_NO_UPDATE' });
    this.emit('no-update', { reason });
    return { status: 'up-to-date' };
  }

  private dispatch(event: SessionEvent): void {
    this.session = sessionReducer(this.session, event);
  }

  private emit<E extends UpdaterEventName>(event: E, ...args: Parameters<UpdaterEvents[E]>): void {
    this.emitter.emit(
      event,
      (error) => this.logger.warn('event listener threw', { event, error: String(error) }),
      ...args,
    );
  }

  private async persist(state: SlotState): Promise<void> {
    await this.store.save(state);
    this.slots = state;
  }

  private mustSlots(): SlotState {
    if (!this.slots) throw new Error('updater not started — call start() first');
    return this.slots;
  }

  private assertStarted(): void {
    if (!this.started) throw new Error('updater not started — call start() first');
  }
}

/**
 * Create the OTA updater. Call BEFORE `app.whenReady()` so the privileged
 * `app://` scheme can be registered, then `await updater.start()` and load
 * the returned URL into your window.
 */
export function createElectronOtaUpdater(options: ElectronOtaUpdaterOptions): ElectronOtaUpdater {
  return new Updater(options);
}
