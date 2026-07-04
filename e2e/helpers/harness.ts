import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateSigningKeyPair, type SigningKeyPair, type SlotState } from '@electron-ota/core';
import { _electron, type ElectronApplication } from 'playwright';

import { StaticUpdateServer } from './server';
import {
  publishUpdate,
  writeEmbeddedBundle,
  type PublishOptions,
  type PublishedUpdate,
} from './publish';

const require_ = createRequire(import.meta.url);
const electronBinary = require_('electron') as unknown as string;
const appMain = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app', 'main.cjs');

export interface HarnessConfigOverrides {
  maxBootAttempts?: number;
  healthCheckTimeoutMs?: number;
  appVersion?: string;
  runtimeVersion?: string;
  publicKey?: string;
  /** Point the app at a different update host (e.g. a cloud-api /p/<slug>). */
  updateUrl?: string;
  /** Wire a fake binary adapter reporting this version as available. */
  fakeBinaryVersion?: string;
}

/**
 * One "installed app": a userData dir, an embedded bundle, a signing keypair,
 * and a static update server — shared across as many launches as a scenario
 * needs, exactly like a real install surviving restarts.
 */
export class Harness {
  readonly channel = 'production';
  readonly runtimeVersion: string;
  userData!: string;
  embeddedDir!: string;
  keys!: SigningKeyPair;
  server!: StaticUpdateServer;

  /** Mutable: tests may adjust (e.g. trust a CLI-generated key) before launch(). */
  readonly overrides: HarnessConfigOverrides;

  constructor(overrides: HarnessConfigOverrides = {}) {
    this.overrides = overrides;
    this.runtimeVersion = overrides.runtimeVersion ?? 'runtime-7';
  }

  async setUp(): Promise<void> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'electron-ota-e2e-'));
    this.userData = path.join(root, 'user-data');
    this.embeddedDir = path.join(root, 'embedded');
    await fs.mkdir(this.userData, { recursive: true });
    await writeEmbeddedBundle(this.embeddedDir);
    this.keys = generateSigningKeyPair();
    this.server = new StaticUpdateServer();
    await this.server.start();
  }

  async tearDown(): Promise<void> {
    await this.server.close();
    await fs.rm(path.dirname(this.userData), { recursive: true, force: true });
  }

  /** Publishes an update and points the channel manifest at it. */
  async publish(
    options: Partial<PublishOptions> & { updateId: string; label: string },
  ): Promise<PublishedUpdate> {
    const update = await publishUpdate({
      behavior: 'healthy',
      channel: this.channel,
      runtimeVersions: [this.runtimeVersion],
      serverUrl: this.server.url,
      keys: this.keys,
      ...options,
    });
    this.server.setBuffer(`/u/${update.manifest.updateId}/bundle.zip`, update.zip);
    this.serveCheckResponse(update.checkResponse);
    return update;
  }

  serveCheckResponse(response: unknown): void {
    this.server.setJson(
      this.server.channelManifestPath(this.channel, this.runtimeVersion),
      response,
    );
  }

  async launch(): Promise<ElectronApplication> {
    const config = {
      userData: this.userData,
      appVersion: this.overrides.appVersion ?? '3.4.2',
      runtimeVersion: this.runtimeVersion,
      channel: this.channel,
      updateUrl: this.overrides.updateUrl ?? this.server.url,
      publicKey: this.overrides.publicKey ?? this.keys.publicKey,
      embeddedBundlePath: this.embeddedDir,
      maxBootAttempts: this.overrides.maxBootAttempts ?? 2,
      healthCheckTimeoutMs: this.overrides.healthCheckTimeoutMs ?? 3000,
      ...(this.overrides.fakeBinaryVersion !== undefined && {
        fakeBinaryVersion: this.overrides.fakeBinaryVersion,
      }),
    };
    const app = await _electron.launch({
      executablePath: electronBinary,
      // Headless-Linux CI hardening (harmless on macOS/dev):
      // --no-sandbox — GitHub Actions runners lack the user namespaces / SUID
      //   sandbox Chromium needs;
      // --disable-gpu / --disable-software-rasterizer — no GPU under xvfb, so
      //   skip GPU init (its failures otherwise cascade into ERR_FAILED page
      //   loads of app://);
      // --disable-dev-shm-usage — the runner's small /dev/shm crashes renderers.
      args: [
        '--no-sandbox',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-dev-shm-usage',
        appMain,
      ],
      env: { ...process.env, OTA_TEST_CONFIG: JSON.stringify(config) },
    });
    // Forward the Electron process's stderr so CI logs surface the SDK's
    // failure reasons ([ota-app] …) instead of only the assertion diff.
    app.process().stderr?.on('data', (chunk: Buffer) => {
      process.stderr.write(`[electron] ${chunk.toString()}`);
    });
    return app;
  }

  /** Launch and wait until start() resolved inside the app. */
  async launchStarted(): Promise<ElectronApplication> {
    const app = await this.launch();
    await waitFor(async () => {
      const status = await app.evaluate(() => ({
        started: (globalThis as G).__started,
        error: (globalThis as G).__startError,
      }));
      if (status.error) throw new Error(`start() failed in app: ${status.error}`);
      return status.started !== null;
    });
    return app;
  }

  async readState(): Promise<SlotState> {
    const raw = await fs.readFile(path.join(this.userData, 'electron-ota', 'state.json'), 'utf8');
    return JSON.parse(raw) as SlotState;
  }

  async stateFileDir(): Promise<string[]> {
    return fs.readdir(path.join(this.userData, 'electron-ota'));
  }
}

type G = typeof globalThis & {
  __started: unknown;
  __startError: string | null;
  __events: { event: string; payload: unknown }[];
};

export async function waitFor(
  condition: () => Promise<boolean>,
  { timeoutMs = 20_000, intervalMs = 150 } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export function appClosed(app: ElectronApplication): Promise<void> {
  return new Promise((resolve) => app.on('close', () => resolve()));
}

/** Snapshot of the in-app updater event log. */
export function readEvents(
  app: ElectronApplication,
): Promise<{ event: string; payload: unknown }[]> {
  return app.evaluate(() => (globalThis as G).__events) as Promise<
    { event: string; payload: unknown }[]
  >;
}
