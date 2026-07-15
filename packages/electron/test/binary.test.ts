import { describe, expect, it } from 'vitest';

import { electronUpdaterAdapter, type ElectronUpdaterLike } from '../src/binary/adapter';

function stubUpdater(overrides?: Partial<ElectronUpdaterLike>): ElectronUpdaterLike & {
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    autoDownload: true,
    async checkForUpdates() {
      calls.push('check');
      return { isUpdateAvailable: true, updateInfo: { version: '3.5.0' } };
    },
    async downloadUpdate() {
      calls.push('download');
      return [];
    },
    quitAndInstall() {
      calls.push('install');
    },
    ...overrides,
  };
}

describe('electronUpdaterAdapter', () => {
  it('maps checkForUpdates → BinaryUpdateResult and disables autoDownload', async () => {
    const stub = stubUpdater();
    const adapter = electronUpdaterAdapter(stub);
    const result = await adapter.checkForBinaryUpdate();
    expect(result).toEqual({ available: true, version: '3.5.0' });
    // The OTA SDK only asks; downloading stays an explicit app decision.
    expect(stub.autoDownload).toBe(false);
  });

  it('reports unavailable when electron-updater has nothing', async () => {
    const adapter = electronUpdaterAdapter(stubUpdater({ checkForUpdates: async () => null }));
    expect(await adapter.checkForBinaryUpdate()).toEqual({ available: false });
    const noVersion = electronUpdaterAdapter(stubUpdater({ checkForUpdates: async () => ({}) }));
    expect(await noVersion.checkForBinaryUpdate()).toEqual({ available: false });
  });

  it('is not fooled by updateInfo when isUpdateAvailable is false', async () => {
    // electron-updater populates updateInfo on EVERY check — including "you
    // already run the latest". Only isUpdateAvailable means an update exists.
    const adapter = electronUpdaterAdapter(
      stubUpdater({
        checkForUpdates: async () => ({
          isUpdateAvailable: false,
          updateInfo: { version: '3.5.0' },
        }),
      }),
    );
    expect(await adapter.checkForBinaryUpdate()).toEqual({ available: false });
  });

  it('reports available without a version when updateInfo lacks one', async () => {
    const adapter = electronUpdaterAdapter(
      stubUpdater({ checkForUpdates: async () => ({ isUpdateAvailable: true }) }),
    );
    expect(await adapter.checkForBinaryUpdate()).toEqual({ available: true });
  });

  it('delegates download and quitAndInstall', async () => {
    const stub = stubUpdater();
    const adapter = electronUpdaterAdapter(stub);
    await adapter.downloadBinaryUpdate?.();
    adapter.quitAndInstall?.();
    expect(stub.calls).toEqual(['download', 'install']);
  });

  it('fails with guidance when electron-updater is not installed and no instance given', async () => {
    const adapter = electronUpdaterAdapter();
    await expect(adapter.checkForBinaryUpdate()).rejects.toThrow(
      /electron-updater is not installed/,
    );
  });
});
