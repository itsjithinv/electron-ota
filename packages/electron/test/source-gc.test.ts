import fs from 'node:fs/promises';
import path from 'node:path';

import { createInitialSlotState, type SlotState } from '@electron-ota/core';
import { describe, expect, it } from 'vitest';

import { otaPaths, updateDir, updateManifestFile } from '../src/paths';
import { createHttpManifestSource } from '../src/source/http-source';
import { collectGarbage, purgeIncompatibleUpdates } from '../src/storage/gc';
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
