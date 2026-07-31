import fs from 'node:fs/promises';
import path from 'node:path';

import {
  createInitialSlotState,
  generateSigningKeyPair,
  sha256Hex,
  signManifest,
  signRollbackDirective,
  type SlotState,
  type UpdateManifest,
} from '@electron-ota/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { bundleDir, downloadFile, otaPaths, type OtaPaths } from '../src/paths';
import type { FetchLike } from '../src/source/http-source';
import { repairBootTarget } from '../src/storage/gc';
import { StateStore } from '../src/storage/state-store';
import { createElectronOtaUpdater, isBundleUrl } from '../src/updater';
import { silentLogger } from '../src/util/logger';
import { tmpdir } from './helpers';
import { buildZip } from './zip-fixtures';

afterEach(() => {
  vi.restoreAllMocks();
});

const keys = generateSigningKeyPair();
const trustedKeys = [{ keyId: keys.keyId, publicKey: keys.publicKey }];
const NOW = '2026-07-04T12:00:00.000Z';

function makeManifest(overrides: Partial<UpdateManifest> = {}): UpdateManifest {
  return {
    protocolVersion: 1,
    updateId: 'update_1',
    projectId: 'proj-1',
    sequence: 42,
    rendererVersion: '1.1.0',
    runtimeCompatibility: { runtimeVersions: ['runtime-7'] },
    channel: 'production',
    entrypoint: 'index.html',
    bundle: {
      url: 'https://cdn.example.com/update_1.zip',
      sha256: 'a'.repeat(64),
      size: 1024,
    },
    createdAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
  } as UpdateManifest;
}

function signedUpdateResponse(manifest: UpdateManifest): unknown {
  return {
    type: 'update',
    manifest,
    signature: signManifest(manifest, { keyId: keys.keyId, privateKey: keys.privateKey }),
  };
}

function signedRollbackResponse(
  parameters: { issuedAt: string; expiresAt: string },
  overrides: { projectId?: string; channel?: string } = {},
): unknown {
  const directive = {
    type: 'rollBackToEmbedded' as const,
    projectId: overrides.projectId ?? 'proj-1',
    channel: overrides.channel ?? 'production',
    reason: 'bad release',
    parameters,
  };
  return {
    ...directive,
    signature: signRollbackDirective(directive, {
      keyId: keys.keyId,
      privateKey: keys.privateKey,
    }),
  };
}

interface Harness {
  // The Updater class is not exported; tests reach private state via `any`
  // (there is no in-process Electron to drive the full start() path).
  updater: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  paths: OtaPaths;
}

async function makeUpdater(
  options: {
    slots?: Partial<SlotState>;
    started?: {
      url: string;
      mode: 'embedded' | 'update';
      updateId: string | null;
      probation: boolean;
    };
    response?: unknown;
    fetchImpl?: FetchLike;
  } = {},
): Promise<Harness> {
  const dir = await tmpdir();
  const paths = otaPaths(dir);
  await fs.mkdir(paths.root, { recursive: true });

  const updater = createElectronOtaUpdater({
    appVersion: '1.0.0',
    runtimeVersion: 'runtime-7',
    channel: 'production',
    projectId: 'proj-1',
    updateUrl: 'https://updates.example.com',
    publicKey: trustedKeys,
    embeddedBundlePath: path.join(dir, 'embedded'),
    registerScheme: false,
    now: () => new Date(NOW),
    ...(options.fetchImpl !== undefined && { fetchImpl: options.fetchImpl }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any;

  updater.paths = paths;
  updater.logger = silentLogger;
  updater.store = new StateStore({
    stateFile: paths.stateFile,
    runtimeVersion: 'runtime-7',
    channel: 'production',
    logger: silentLogger,
  });
  updater.slots = {
    ...createInitialSlotState({ runtimeVersion: 'runtime-7', channel: 'production' }),
    ...options.slots,
  };
  updater.started = options.started ?? {
    url: 'app://bundle/index.html',
    mode: 'embedded',
    updateId: null,
    probation: false,
  };
  if (options.response !== undefined) {
    updater.source = {
      fetchCheckResponse: async () => ({
        raw: options.response,
        manifestUrl: 'https://updates.example.com/production/darwin/arm64/runtime-7/manifest.json',
      }),
    };
  }
  return { updater, paths };
}

function pendingRef(updateId: string) {
  return {
    updateId,
    rendererVersion: '1.1.0',
    bootAttempts: 1,
    lastKnownDeploymentId: null,
    lastVerifiedAt: NOW,
  };
}

describe('markHealthy', () => {
  it('promotes the pending update that actually booted this session', async () => {
    const { updater } = await makeUpdater({
      slots: { pending: pendingRef('update_A') },
      started: {
        url: 'app://bundle/index.html',
        mode: 'update',
        updateId: 'update_A',
        probation: true,
      },
    });

    expect(await updater.markHealthy()).toEqual({ promoted: true });
    expect(updater.slots.current).toEqual({
      type: 'update',
      updateId: 'update_A',
      rendererVersion: '1.1.0',
    });
    expect(updater.slots.pending).toBeNull();
  });

  it('does NOT promote a pending update that never booted', async () => {
    // Regression: app booted pending A under probation; a background check
    // staged B as pending. markHealthy() must not promote B — it never ran,
    // and after promotion it would boot with no probation at all.
    const { updater, paths } = await makeUpdater({
      slots: { pending: pendingRef('update_B') },
      started: {
        url: 'app://bundle/index.html',
        mode: 'update',
        updateId: 'update_A',
        probation: true,
      },
    });

    expect(await updater.markHealthy()).toEqual({ promoted: false });
    expect(updater.slots.pending?.updateId).toBe('update_B'); // untouched
    expect(updater.slots.current).toEqual({ type: 'embedded' });
    // Probation is not settled by the refusal — the watchdog still owns A's fate.
    expect(updater.probationSettled).toBe(false);
    // Nothing was persisted.
    await expect(fs.access(paths.stateFile)).rejects.toThrow();
  });
});

describe('checkForRendererUpdate policy enforcement', () => {
  it('rejects a validly-signed manifest for another channel', async () => {
    const { updater } = await makeUpdater({
      response: signedUpdateResponse(makeManifest({ channel: 'beta' })),
    });
    const result = await updater.checkForRendererUpdate();
    expect(result).toMatchObject({ status: 'error', code: 'channel-mismatch' });
  });

  it('rejects a validly-signed manifest for another project', async () => {
    const { updater } = await makeUpdater({
      response: signedUpdateResponse(makeManifest({ projectId: 'other-app' })),
    });
    const result = await updater.checkForRendererUpdate();
    expect(result).toMatchObject({ status: 'error', code: 'project-mismatch' });
  });

  it('rejects a manifest older than the last accepted sequence', async () => {
    const { updater } = await makeUpdater({
      slots: { lastAcceptedSequence: 100 },
      response: signedUpdateResponse(makeManifest({ sequence: 42 })),
    });
    const result = await updater.checkForRendererUpdate();
    expect(result).toMatchObject({ status: 'error', code: 'stale-sequence' });
  });

  it('still accepts an equal-sequence manifest (same deployment re-offered)', async () => {
    const { updater } = await makeUpdater({
      slots: { lastAcceptedSequence: 42 },
      response: signedUpdateResponse(makeManifest({ sequence: 42 })),
    });
    const result = await updater.checkForRendererUpdate();
    expect(result).toMatchObject({ status: 'update-available' });
  });

  it('applies a rollback directive and persists its issuedAt watermark', async () => {
    const issuedAt = '2026-07-04T10:00:00.000Z';
    const { updater, paths } = await makeUpdater({
      slots: { current: { type: 'update', updateId: 'update_X', rendererVersion: '1.0.1' } },
      response: signedRollbackResponse({ issuedAt, expiresAt: '2026-07-05T00:00:00.000Z' }),
    });

    const result = await updater.checkForRendererUpdate();
    expect(result).toEqual({ status: 'rolled-back-by-directive' });
    expect(updater.slots.current).toEqual({ type: 'embedded' });
    expect(updater.slots.lastDirectiveIssuedAt).toBe(issuedAt);
    const onDisk = JSON.parse(await fs.readFile(paths.stateFile, 'utf8')) as SlotState;
    expect(onDisk.lastDirectiveIssuedAt).toBe(issuedAt);
  });

  it('refuses to replay an already-applied rollback directive', async () => {
    const issuedAt = '2026-07-04T10:00:00.000Z';
    const { updater } = await makeUpdater({
      slots: {
        current: { type: 'update', updateId: 'update_X', rendererVersion: '1.0.1' },
        lastDirectiveIssuedAt: issuedAt,
      },
      response: signedRollbackResponse({ issuedAt, expiresAt: '2026-07-05T00:00:00.000Z' }),
    });
    const result = await updater.checkForRendererUpdate();
    expect(result).toMatchObject({ status: 'error', code: 'directive-replayed' });
    expect(updater.slots.current).toMatchObject({ type: 'update', updateId: 'update_X' });
  });

  it('refuses an expired rollback directive', async () => {
    const { updater } = await makeUpdater({
      slots: { current: { type: 'update', updateId: 'update_X', rendererVersion: '1.0.1' } },
      response: signedRollbackResponse({
        issuedAt: '2026-07-01T00:00:00.000Z',
        expiresAt: '2026-07-02T00:00:00.000Z', // before the harness "now"
      }),
    });
    const result = await updater.checkForRendererUpdate();
    expect(result).toMatchObject({ status: 'error', code: 'directive-expired' });
    expect(updater.slots.current).toMatchObject({ type: 'update', updateId: 'update_X' });
  });
});

describe('activateOnNextLaunch', () => {
  it('persists the accepted sequence together with the stage transition', async () => {
    const { updater, paths } = await makeUpdater();
    const manifest = makeManifest();
    const signature = signManifest(manifest, { keyId: keys.keyId, privateKey: keys.privateKey });
    updater.candidate = {
      rawManifest: manifest,
      manifest,
      signature,
      manifestUrl: 'https://updates.example.com/manifest.json',
    };
    updater.readyToStage = manifest.updateId;
    updater.session = { status: 'verifying', manifest, signature, bytesDownloaded: 0, error: null };

    const result = await updater.activateOnNextLaunch();
    expect(result).toMatchObject({ status: 'staged', manifest: { updateId: 'update_1' } });
    expect(updater.slots.pending?.updateId).toBe('update_1');
    expect(updater.slots.lastAcceptedSequence).toBe(42);
    const onDisk = JSON.parse(await fs.readFile(paths.stateFile, 'utf8')) as SlotState;
    expect(onDisk.lastAcceptedSequence).toBe(42);
    expect(onDisk.pending?.updateId).toBe('update_1');

    // A repeat call after staging is a harmless no-op, not an illegal
    // session transition throw.
    await expect(updater.activateOnNextLaunch()).resolves.toMatchObject({ status: 'staged' });
    expect(updater.session.status).toBe('staged');
  });
});

/**
 * fetchImpl for the BUNDLE url: honours Range requests; optionally streams
 * only `stallFirstAfter` bytes on the first request and then hangs forever
 * (a silently dead connection — the shape cancelDownload() exists for).
 */
function bundleFetch(
  zip: Buffer,
  options?: { stallFirstAfter?: number },
): { fetchImpl: FetchLike; requests: { range: string | null }[] } {
  const requests: { range: string | null }[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const range = headers['range'] ?? null;
    requests.push({ range });
    let start = 0;
    let status = 200;
    const match = range ? /^bytes=(\d+)-$/.exec(range) : null;
    if (match) {
      start = Number(match[1]);
      status = 206;
    }
    const slice = zip.subarray(start);
    if (requests.length === 1 && options?.stallFirstAfter !== undefined) {
      const head = slice.subarray(0, options.stallFirstAfter);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(head));
            // never closes — the connection just goes silent
          },
        }),
        { status },
      );
    }
    return new Response(new Uint8Array(slice), { status });
  };
  return { fetchImpl, requests };
}

function downloadableManifest(zip: Buffer): UpdateManifest {
  return makeManifest({
    bundle: {
      url: 'https://cdn.example.com/update_1.zip',
      sha256: sha256Hex(zip),
      size: zip.length,
    },
  });
}

describe('downloadRendererUpdate: cancellation, busy results, transient renames', () => {
  it('cancelDownload settles the download, keeps the partial, and the session recovers', async () => {
    const zip = await buildZip({ 'index.html': `<html>${'v2'.repeat(4096)}</html>` });
    const { fetchImpl, requests } = bundleFetch(zip, {
      stallFirstAfter: Math.floor(zip.length / 2),
    });
    const manifest = downloadableManifest(zip);
    const { updater, paths } = await makeUpdater({
      response: signedUpdateResponse(manifest),
      fetchImpl,
    });

    expect(await updater.checkForRendererUpdate()).toMatchObject({ status: 'update-available' });

    const firstChunk = new Promise<void>((resolve) => updater.on('downloading', () => resolve()));
    const download = updater.downloadRendererUpdate() as Promise<unknown>;
    await firstChunk;

    // Concurrent public API calls while downloading: busy results, not throws.
    await expect(updater.checkForRendererUpdate()).resolves.toEqual({
      status: 'busy',
      code: 'download-in-progress',
    });
    await expect(updater.downloadRendererUpdate()).resolves.toEqual({
      status: 'busy',
      code: 'download-in-progress',
    });

    await new Promise((resolve) => setTimeout(resolve, 30)); // let the chunk flush to disk
    expect(updater.cancelDownload()).toBe(true);
    await expect(download).rejects.toMatchObject({ name: 'DownloadError', code: 'aborted' });

    // Existing failure conventions: session out of `downloading`, GC
    // protection dropped, nothing left to cancel.
    expect(updater.session.status).toBe('failed');
    expect(updater.inflightDownloads.size).toBe(0);
    expect(updater.cancelDownload()).toBe(false);

    // The .partial survived for resume.
    const partial = downloadFile(paths, 'update_1');
    expect((await fs.stat(partial)).size).toBeGreaterThan(0);

    // A later check returns a real result, and the re-download resumes the
    // partial (Range request) and completes.
    expect(await updater.checkForRendererUpdate()).toMatchObject({ status: 'update-available' });
    await expect(updater.downloadRendererUpdate()).resolves.toMatchObject({
      status: 'downloaded',
      manifest: { updateId: 'update_1' },
    });
    expect(requests[1]?.range).toMatch(/^bytes=\d+-$/);
    expect(updater.readyToStage).toBe('update_1');
    await expect(
      fs.access(path.join(bundleDir(paths, 'update_1'), 'index.html')),
    ).resolves.toBeUndefined();
  });

  it('returns busy instead of throwing for checks in every in-flight session state', async () => {
    const { updater } = await makeUpdater();
    const base = { manifest: null, signature: null, bytesDownloaded: 0, error: null };
    updater.session = { ...base, status: 'checking' };
    await expect(updater.checkForRendererUpdate()).resolves.toEqual({
      status: 'busy',
      code: 'check-in-progress',
    });
    updater.session = { ...base, status: 'downloading' };
    await expect(updater.checkForRendererUpdate()).resolves.toEqual({
      status: 'busy',
      code: 'download-in-progress',
    });
    // The post-download window: downloaded but not yet activated.
    updater.session = { ...base, status: 'verifying' };
    await expect(updater.checkForRendererUpdate()).resolves.toEqual({
      status: 'busy',
      code: 'verify-in-progress',
    });
  });

  it('retries the bundle.partial → bundle rename through transient EPERM (antivirus)', async () => {
    const zip = await buildZip({ 'index.html': '<html>v2</html>' });
    const { fetchImpl } = bundleFetch(zip);
    const { updater, paths } = await makeUpdater({
      response: signedUpdateResponse(downloadableManifest(zip)),
      fetchImpl,
    });
    expect(await updater.checkForRendererUpdate()).toMatchObject({ status: 'update-available' });

    const realRename = fs.rename;
    let failures = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (src, dest) => {
      if (String(src).endsWith('bundle.partial') && failures < 2) {
        failures += 1;
        throw Object.assign(new Error('EPERM: file locked by antivirus scan'), { code: 'EPERM' });
      }
      return realRename(src, dest);
    });

    await expect(updater.downloadRendererUpdate()).resolves.toMatchObject({
      status: 'downloaded',
    });
    expect(failures).toBe(2);
    await expect(
      fs.access(path.join(bundleDir(paths, 'update_1'), 'index.html')),
    ).resolves.toBeUndefined();
  });
});

describe('boot-time repair', () => {
  it('a corrupted current update can be re-offered and re-staged after repair', async () => {
    const manifest = makeManifest(); // update_1, sequence 42
    const { updater, paths } = await makeUpdater({
      slots: {
        current: { type: 'update', updateId: 'update_1', rendererVersion: '1.1.0' },
        lastAcceptedSequence: 42,
      },
      response: signedUpdateResponse(manifest),
    });

    // update_1's files are gone (quarantine/corruption) — repair moves it out
    // of `current` without blacklisting.
    const repair = await repairBootTarget(
      paths,
      updater.slots,
      updater.slots.current,
      silentLogger,
    );
    expect(repair.corrupted).toEqual([{ updateId: 'update_1', slot: 'current' }]);
    expect(repair.state.blacklisted).toEqual([]);
    updater.slots = repair.state;

    // The same update (equal sequence) is re-offered by the next check...
    const check = await updater.checkForRendererUpdate();
    expect(check).toMatchObject({
      status: 'update-available',
      manifest: { updateId: 'update_1' },
    });

    // ...and re-stages without tripping stage()'s "already current" guard.
    updater.readyToStage = 'update_1';
    updater.session = {
      status: 'verifying',
      manifest,
      signature: signManifest(manifest, { keyId: keys.keyId, privateKey: keys.privateKey }),
      bytesDownloaded: 0,
      error: null,
    };
    await expect(updater.activateOnNextLaunch()).resolves.toMatchObject({ status: 'staged' });
    expect(updater.slots.pending?.updateId).toBe('update_1');
  });
});

describe('isBundleUrl', () => {
  it('accepts URLs under the bundle origin', () => {
    expect(isBundleUrl('app://bundle/index.html', 'app', 'bundle')).toBe(true);
    expect(isBundleUrl('app://bundle', 'app', 'bundle')).toBe(true);
    expect(isBundleUrl('app://bundle/', 'app', 'bundle')).toBe(true);
    expect(isBundleUrl('app://bundle/deep/route?x=1#frag', 'app', 'bundle')).toBe(true);
    expect(isBundleUrl('APP://BUNDLE/index.html', 'app', 'bundle')).toBe(true);
  });

  it('rejects everything else (DevTools, other hosts, prefix collisions)', () => {
    expect(isBundleUrl('devtools://devtools/bundled/inspector.html', 'app', 'bundle')).toBe(false);
    expect(isBundleUrl('chrome-extension://abc/page.html', 'app', 'bundle')).toBe(false);
    expect(isBundleUrl('https://bundle/index.html', 'app', 'bundle')).toBe(false);
    expect(isBundleUrl('app://bundles/index.html', 'app', 'bundle')).toBe(false); // host boundary
    expect(isBundleUrl('about:blank', 'app', 'bundle')).toBe(false);
    expect(isBundleUrl('', 'app', 'bundle')).toBe(false);
    expect(isBundleUrl(undefined, 'app', 'bundle')).toBe(false);
    expect(isBundleUrl(null, 'app', 'bundle')).toBe(false);
  });
});

describe('activateNow', () => {
  /** Puts a real bundle dir + stored manifest on disk for `updateId`. */
  async function stageOnDisk(paths: OtaPaths, updateId: string, entrypoint = 'index.html') {
    const dir = bundleDir(paths, updateId);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, entrypoint), '<html></html>');
    await fs.writeFile(
      path.join(paths.updatesDir, updateId, 'manifest.json'),
      JSON.stringify({ manifest: makeManifest({ updateId, entrypoint }) }),
    );
  }

  it('re-seats the boot snapshot so markHealthy promotes the newly booted update', async () => {
    const { updater, paths } = await makeUpdater({
      slots: { pending: { ...pendingRef('update_B'), bootAttempts: 0 } },
      started: {
        url: 'app://bundle/index.html',
        mode: 'update',
        updateId: 'update_A',
        probation: false,
      },
    });
    await stageOnDisk(paths, 'update_B');

    const result = await updater.activateNow();

    expect(result.status).toBe('activated');
    expect(result.updateId).toBe('update_B');
    expect(result.bundlePath).toBe(bundleDir(paths, 'update_B'));
    // The boot snapshot must now describe update_B, not the outgoing update_A.
    expect(updater.started.updateId).toBe('update_B');
    expect(updater.started.probation).toBe(true);
    // bootAttempts is incremented and persisted BEFORE the caller loads it.
    expect(updater.slots.pending.bootAttempts).toBe(1);
    const onDisk = JSON.parse(await fs.readFile(paths.stateFile, 'utf8'));
    expect(onDisk.pending.bootAttempts).toBe(1);

    // Without the re-seat this would refuse to promote and the next launch
    // would roll back a healthy update.
    expect(await updater.markHealthy()).toEqual({ promoted: true });
    expect(updater.slots.current).toEqual({
      type: 'update',
      updateId: 'update_B',
      rendererVersion: '1.1.0',
    });
  });

  it('keeps the outgoing bundle GC-protected after the swap', async () => {
    const { updater, paths } = await makeUpdater({
      slots: { pending: { ...pendingRef('update_B'), bootAttempts: 0 } },
      started: {
        url: 'app://bundle/index.html',
        mode: 'update',
        updateId: 'update_A',
        probation: false,
      },
    });
    await stageOnDisk(paths, 'update_B');

    await updater.activateNow();

    // update_A's descriptors may still be held by the dying renderer.
    const protectedIds: Set<string> = updater.protectedUpdateIds();
    expect(protectedIds.has('update_A')).toBe(true);
    expect(protectedIds.has('update_B')).toBe(true);
  });

  it('rolls back instead of activating when boot attempts are exhausted', async () => {
    const { updater, paths } = await makeUpdater({
      slots: { pending: { ...pendingRef('update_B'), bootAttempts: 2 } },
      started: {
        url: 'app://bundle/index.html',
        mode: 'update',
        updateId: 'update_A',
        probation: false,
      },
    });
    await stageOnDisk(paths, 'update_B');

    const result = await updater.activateNow();

    expect(result).toEqual({
      status: 'rolled-back',
      updateId: 'update_B',
      reason: 'boot-failed',
    });
    expect(updater.slots.pending).toBeNull();
    expect(updater.slots.blacklisted.map((b: { updateId: string }) => b.updateId)).toContain(
      'update_B',
    );
  });

  it('is a no-op when the pending update is already the booted one', async () => {
    const { updater } = await makeUpdater({
      slots: { pending: pendingRef('update_A') },
      started: {
        url: 'app://bundle/index.html',
        mode: 'update',
        updateId: 'update_A',
        probation: true,
      },
    });

    expect(await updater.activateNow()).toEqual({
      status: 'already-active',
      updateId: 'update_A',
    });
  });

  it('throws when there is no pending update', async () => {
    const { updater } = await makeUpdater();
    await expect(updater.activateNow()).rejects.toThrow(/no pending update/);
  });
});

describe('bundleUrlPredicate', () => {
  it('lets a file:// host match its own bundle URLs', async () => {
    const { updater } = await makeUpdater();
    // Default predicate: app://bundle only.
    expect(updater.matchesBundleUrl('file:///Users/x/bundle/index.html')).toBe(false);

    updater.opts.bundleUrlPredicate = (url: string) => url.startsWith('file://');
    expect(updater.matchesBundleUrl('file:///Users/x/bundle/index.html')).toBe(true);
    expect(updater.matchesBundleUrl('devtools://devtools/inspector.html')).toBe(false);
    expect(updater.matchesBundleUrl(null)).toBe(false);
  });
});
