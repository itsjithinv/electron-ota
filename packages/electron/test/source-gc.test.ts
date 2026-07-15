import fs from 'node:fs/promises';
import path from 'node:path';

import { createInitialSlotState, type SlotState } from '@electron-ota/core';
import { describe, expect, it } from 'vitest';

import { bundleDir, otaPaths, updateDir, updateManifestFile } from '../src/paths';
import { createHttpManifestSource } from '../src/source/http-source';
import {
  collectGarbage,
  purgeIncompatibleUpdates,
  repairBootTarget,
  verifyStoredUpdate,
} from '../src/storage/gc';
import { silentLogger } from '../src/util/logger';
import { tmpdir } from './helpers';

describe('createHttpManifestSource', () => {
  it('builds the static-layout URL and returns raw JSON', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const source = createHttpManifestSource({
      updateUrl: 'https://updates.example.com/myapp/',
      channel: 'production',
      runtimeVersion: 'runtime-7',
      platform: 'darwin',
      arch: 'arm64',
      logger: silentLogger,
      fetchImpl: async (url, init) => {
        calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
        return new Response(JSON.stringify({ type: 'noUpdate' }), {
          status: 200,
          headers: { etag: '"v1"' },
        });
      },
    });

    const result = await source.fetchCheckResponse();
    expect(calls[0]?.url).toBe(
      'https://updates.example.com/myapp/production/darwin/arm64/runtime-7/manifest.json',
    );
    expect(result.raw).toEqual({ type: 'noUpdate' });
  });

  it('sends If-None-Match and reuses the cached body on 304', async () => {
    let requestCount = 0;
    let lastIfNoneMatch: string | undefined;
    const source = createHttpManifestSource({
      updateUrl: 'https://u.example.com',
      channel: 'production',
      runtimeVersion: 'runtime-7',
      platform: 'linux',
      arch: 'x64',
      logger: silentLogger,
      fetchImpl: async (_url, init) => {
        requestCount += 1;
        lastIfNoneMatch = (init?.headers as Record<string, string>)['if-none-match'];
        if (requestCount === 1) {
          return new Response(JSON.stringify({ type: 'noUpdate' }), {
            status: 200,
            headers: { etag: '"abc"' },
          });
        }
        return new Response(null, { status: 304 });
      },
    });

    const first = await source.fetchCheckResponse();
    const second = await source.fetchCheckResponse();
    expect(lastIfNoneMatch).toBe('"abc"');
    expect(second.raw).toEqual(first.raw);
  });

  it('throws on HTTP errors', async () => {
    const source = createHttpManifestSource({
      updateUrl: 'https://u.example.com',
      channel: 'production',
      runtimeVersion: 'runtime-7',
      platform: 'linux',
      arch: 'x64',
      logger: silentLogger,
      fetchImpl: async () => new Response('missing', { status: 404 }),
    });
    await expect(source.fetchCheckResponse()).rejects.toThrow(/HTTP 404/);
  });
});

async function seedUpdate(
  root: string,
  updateId: string,
  runtimeVersions: string[] = ['runtime-7'],
): Promise<void> {
  const paths = otaPaths(root);
  await fs.mkdir(path.join(updateDir(paths, updateId), 'bundle'), { recursive: true });
  await fs.writeFile(
    updateManifestFile(paths, updateId),
    JSON.stringify({ manifest: { runtimeCompatibility: { runtimeVersions } } }),
  );
}

function stateWith(partial: Partial<SlotState>): SlotState {
  return {
    ...createInitialSlotState({ runtimeVersion: 'runtime-7', channel: 'production' }),
    ...partial,
  };
}

describe('collectGarbage', () => {
  it('removes unreferenced update dirs and keeps referenced ones', async () => {
    const root = await tmpdir();
    const paths = otaPaths(root);
    await seedUpdate(root, 'update_current');
    await seedUpdate(root, 'update_orphan');
    await fs.mkdir(paths.downloadsDir, { recursive: true });
    await fs.writeFile(path.join(paths.downloadsDir, 'update_orphan.zip.partial'), 'x');

    const state = stateWith({
      current: { type: 'update', updateId: 'update_current', rendererVersion: '1' },
    });
    const deleted = await collectGarbage(paths, state, silentLogger);
    expect(deleted).toEqual(['update_orphan']);
    expect(await fs.readdir(paths.updatesDir)).toEqual(['update_current']);
    expect(await fs.readdir(paths.downloadsDir)).toEqual([]);
  });

  it('never deletes a protected update dir even when no slot references it', async () => {
    // Regression: after rollbackToPrevious()/discardPending() while running
    // update X, no slot references X anymore — but the protocol handler is
    // still serving its files this session.
    const root = await tmpdir();
    const paths = otaPaths(root);
    await seedUpdate(root, 'update_booted');
    await seedUpdate(root, 'update_orphan');

    const state = stateWith({ current: { type: 'embedded' } });
    const deleted = await collectGarbage(paths, state, silentLogger, ['update_booted']);
    expect(deleted).toEqual(['update_orphan']);
    expect(await fs.readdir(paths.updatesDir)).toEqual(['update_booted']);
  });

  it('never deletes in-flight partial downloads for protected update ids', async () => {
    // Regression: markHealthy()-triggered GC used to delete the .zip.partial
    // of a download still streaming for a not-yet-staged update.
    const root = await tmpdir();
    const paths = otaPaths(root);
    await fs.mkdir(paths.downloadsDir, { recursive: true });
    await fs.writeFile(path.join(paths.downloadsDir, 'update_inflight.zip.partial'), 'x');
    await fs.writeFile(path.join(paths.downloadsDir, 'update_stale.zip.partial'), 'x');

    await collectGarbage(paths, stateWith({}), silentLogger, ['update_inflight']);
    expect(await fs.readdir(paths.downloadsDir)).toEqual(['update_inflight.zip.partial']);
  });
});

/** Seeds a fully intact update: bundle dir, entrypoint file, manifest. */
async function seedIntactUpdate(
  root: string,
  updateId: string,
  entrypoint = 'index.html',
): Promise<void> {
  const paths = otaPaths(root);
  await fs.mkdir(bundleDir(paths, updateId), { recursive: true });
  await fs.writeFile(path.join(bundleDir(paths, updateId), entrypoint), '<html></html>');
  await fs.writeFile(
    updateManifestFile(paths, updateId),
    JSON.stringify({
      manifest: { entrypoint, runtimeCompatibility: { runtimeVersions: ['runtime-7'] } },
    }),
  );
}

function currentRef(updateId: string) {
  return { type: 'update' as const, updateId, rendererVersion: '1.1' };
}

function pendingRef(updateId: string) {
  return {
    updateId,
    rendererVersion: '1.1',
    bootAttempts: 1,
    lastKnownDeploymentId: null,
    lastVerifiedAt: null,
  };
}

describe('verifyStoredUpdate', () => {
  it('accepts an intact update and rejects missing dir / missing entrypoint', async () => {
    const root = await tmpdir();
    const paths = otaPaths(root);
    await seedIntactUpdate(root, 'update_ok', 'main.html');
    expect(await verifyStoredUpdate(paths, 'update_ok')).toBe(true);
    expect(await verifyStoredUpdate(paths, 'update_missing')).toBe(false);

    await fs.rm(path.join(bundleDir(paths, 'update_ok'), 'main.html'));
    expect(await verifyStoredUpdate(paths, 'update_ok')).toBe(false);
  });
});

describe('repairBootTarget', () => {
  it('is a no-op for an intact boot target', async () => {
    const root = await tmpdir();
    const paths = otaPaths(root);
    await seedIntactUpdate(root, 'update_A');
    const state = stateWith({ current: currentRef('update_A') });

    const repair = await repairBootTarget(paths, state, state.current, silentLogger);
    expect(repair.corrupted).toEqual([]);
    expect(repair.state).toBe(state);
    expect(repair.boot).toEqual(currentRef('update_A'));
  });

  it('corrupt current falls back to an intact previous and cleans the junk dir', async () => {
    const root = await tmpdir();
    const paths = otaPaths(root);
    await seedIntactUpdate(root, 'update_bad');
    await seedIntactUpdate(root, 'update_prev');
    // Corrupt the current update: entrypoint quarantined by antivirus.
    await fs.rm(path.join(bundleDir(paths, 'update_bad'), 'index.html'));
    const state = stateWith({
      current: currentRef('update_bad'),
      previous: currentRef('update_prev'),
    });

    const repair = await repairBootTarget(paths, state, state.current, silentLogger);
    expect(repair.corrupted).toEqual([{ updateId: 'update_bad', slot: 'current' }]);
    expect(repair.boot).toEqual(currentRef('update_prev'));
    expect(repair.state.current).toEqual(currentRef('update_prev'));
    expect(repair.state.previous).toBeNull();
    expect(repair.state.blacklisted).toEqual([]); // corruption is not a bad release
    // Corrupt directory deleted so the store holds no junk.
    await expect(fs.access(updateDir(paths, 'update_bad'))).rejects.toThrow();
    // The intact fallback is untouched.
    expect(await verifyStoredUpdate(paths, 'update_prev')).toBe(true);
  });

  it('corrupt current with no previous falls back to embedded', async () => {
    const root = await tmpdir();
    const paths = otaPaths(root);
    const state = stateWith({ current: currentRef('update_gone') }); // dir never existed

    const repair = await repairBootTarget(paths, state, state.current, silentLogger);
    expect(repair.boot).toEqual({ type: 'embedded' });
    expect(repair.state.current).toEqual({ type: 'embedded' });
    expect(repair.state.blacklisted).toEqual([]);
  });

  it('corrupt current with a corrupt previous walks down to embedded', async () => {
    const root = await tmpdir();
    const paths = otaPaths(root);
    await seedIntactUpdate(root, 'update_bad');
    await fs.rm(path.join(bundleDir(paths, 'update_bad'), 'index.html'));
    const state = stateWith({
      current: currentRef('update_bad'),
      previous: currentRef('update_also_gone'),
    });

    const repair = await repairBootTarget(paths, state, state.current, silentLogger);
    expect(repair.corrupted.map((c) => c.updateId)).toEqual(['update_bad', 'update_also_gone']);
    expect(repair.boot).toEqual({ type: 'embedded' });
    expect(repair.state.blacklisted).toEqual([]);
  });

  it('corrupt pending is discarded WITHOUT blacklist and boots the fallback', async () => {
    const root = await tmpdir();
    const paths = otaPaths(root);
    await seedIntactUpdate(root, 'update_pending');
    await seedIntactUpdate(root, 'update_current');
    await fs.rm(path.join(bundleDir(paths, 'update_pending'), 'index.html'));
    const state = stateWith({
      current: currentRef('update_current'),
      pending: pendingRef('update_pending'),
    });

    // planBoot would have chosen the pending update.
    const repair = await repairBootTarget(
      paths,
      state,
      { type: 'update', updateId: 'update_pending', rendererVersion: '1.1' },
      silentLogger,
    );
    expect(repair.corrupted).toEqual([{ updateId: 'update_pending', slot: 'pending' }]);
    expect(repair.state.pending).toBeNull();
    expect(repair.state.blacklisted).toEqual([]); // NOT blacklisted
    expect(repair.boot).toEqual(currentRef('update_current'));
    await expect(fs.access(updateDir(paths, 'update_pending'))).rejects.toThrow();
  });
});

describe('purgeIncompatibleUpdates', () => {
  it('is a no-op when the runtime is unchanged', async () => {
    const root = await tmpdir();
    const state = stateWith({});
    const next = await purgeIncompatibleUpdates(otaPaths(root), state, 'runtime-7', silentLogger);
    expect(next).toBe(state);
  });

  it('drops slots pointing at updates built for the old runtime', async () => {
    const root = await tmpdir();
    await seedUpdate(root, 'update_old', ['runtime-7']);
    await seedUpdate(root, 'update_multi', ['runtime-7', 'runtime-8']);
    const state = stateWith({
      current: { type: 'update', updateId: 'update_old', rendererVersion: '1' },
      previous: { type: 'update', updateId: 'update_multi', rendererVersion: '0.9' },
      pending: {
        updateId: 'update_old',
        rendererVersion: '1.1',
        bootAttempts: 0,
        lastKnownDeploymentId: null,
        lastVerifiedAt: null,
      },
    });

    const next = await purgeIncompatibleUpdates(otaPaths(root), state, 'runtime-8', silentLogger);
    expect(next.runtimeVersion).toBe('runtime-8');
    expect(next.current).toEqual({ type: 'embedded' }); // update_old incompatible
    expect(next.previous).toEqual({
      type: 'update',
      updateId: 'update_multi',
      rendererVersion: '0.9',
    }); // still compatible
    expect(next.pending).toBeNull();
  });
});
