import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runInit } from '../src/commands/init';
import { runReleaseBinary } from '../src/commands/release-binary';
import { runUpdate } from '../src/commands/update';
import { warnOnSuspiciousRuntime } from '../src/runtime-warning';
import { readIndex } from '../src/tree';
import { tmpProject, writeRenderer } from './helpers';

async function setElectronVersion(cwd: string, version: string): Promise<void> {
  await fs.writeFile(
    path.join(cwd, 'package.json'),
    JSON.stringify({ name: 'app', devDependencies: { electron: version } }),
  );
}

describe('warnOnSuspiciousRuntime', () => {
  it('warns when Electron changed but runtimeVersion did not', async () => {
    const { ctx, cwd, logs } = await tmpProject();
    await setElectronVersion(cwd, '^33.0.0');
    await warnOnSuspiciousRuntime(ctx, ['runtime-7']); // establishes baseline
    expect(logs.join('\n')).not.toContain('⚠');

    await setElectronVersion(cwd, '^34.0.0');
    await warnOnSuspiciousRuntime(ctx, ['runtime-7']);
    expect(logs.join('\n')).toContain('Electron changed');
    expect(logs.join('\n')).toContain('bump runtimeVersion');
  });

  it('stays quiet when the runtime was bumped alongside Electron', async () => {
    const { ctx, cwd, logs } = await tmpProject();
    await setElectronVersion(cwd, '^33.0.0');
    await warnOnSuspiciousRuntime(ctx, ['runtime-7']);
    await setElectronVersion(cwd, '^34.0.0');
    await warnOnSuspiciousRuntime(ctx, ['runtime-8']);
    expect(logs.join('\n')).not.toContain('⚠');
  });

  it('stays quiet when nothing changed and when there is no package.json', async () => {
    const { ctx, cwd, logs } = await tmpProject();
    await warnOnSuspiciousRuntime(ctx, ['runtime-7']); // no package.json at all
    await setElectronVersion(cwd, '^33.0.0');
    await warnOnSuspiciousRuntime(ctx, ['runtime-7']);
    await warnOnSuspiciousRuntime(ctx, ['runtime-7']);
    expect(logs.join('\n')).not.toContain('⚠');
  });

  it('fires during a real publish', async () => {
    const { ctx, cwd, logs } = await tmpProject();
    await writeRenderer(cwd);
    await setElectronVersion(cwd, '^33.0.0');
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    await runUpdate({ channel: 'production' }, ctx);
    expect(logs.join('\n')).not.toContain('⚠');

    await setElectronVersion(cwd, '^34.0.0');
    await runUpdate({ channel: 'production' }, ctx);
    expect(logs.join('\n')).toContain('Electron changed');
  });
});

describe('release-binary (static mode)', () => {
  it('records binary release metadata in the tree index', async () => {
    const { ctx, cwd, logs } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    await runReleaseBinary(
      {
        version: '3.5.0',
        runtime: 'runtime-8',
        platform: 'darwin',
        arch: 'arm64',
        url: 'https://downloads.acme.dev/Acme-3.5.0.dmg',
        notes: 'ships runtime-8',
      },
      ctx,
    );
    const index = (await readIndex(path.join(cwd, 'updates-site'))) as {
      binaryReleases?: { appVersion: string; runtimeVersion: string }[];
    };
    expect(index.binaryReleases).toHaveLength(1);
    expect(index.binaryReleases?.[0]).toMatchObject({
      appVersion: '3.5.0',
      runtimeVersion: 'runtime-8',
    });
    expect(logs.join('\n')).toContain('✓ recorded binary 3.5.0');
  });

  it('rejects malformed input', async () => {
    const { ctx } = await tmpProject();
    await runInit({ project: 'acme' }, ctx);
    await expect(
      runReleaseBinary(
        {
          version: '3.5.0',
          runtime: 'runtime-8',
          platform: 'os2',
          arch: 'arm64',
          url: 'https://x.dev/i.dmg',
        },
        ctx,
      ),
    ).rejects.toThrow(/invalid release/);
  });

  it('--installer computes and registers the SHA-512 (base64) and size', async () => {
    const { ctx, cwd } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    const installer = path.join(cwd, 'Acme-3.5.0.exe');
    const bytes = Buffer.from('pretend this is an installer');
    await fs.writeFile(installer, bytes);

    await runReleaseBinary(
      {
        version: '3.5.0',
        runtime: 'runtime-7',
        platform: 'win32',
        arch: 'x64',
        url: 'https://downloads.acme.dev/Acme-3.5.0.exe',
        installer,
      },
      ctx,
    );

    const index = (await readIndex(path.join(cwd, 'updates-site'))) as {
      binaryReleases?: { sha512?: string; size?: number }[];
    };
    expect(index.binaryReleases?.[0]?.sha512).toBe(
      createHash('sha512').update(bytes).digest('base64'),
    );
    expect(index.binaryReleases?.[0]?.size).toBe(bytes.length);
  });

  it('refuses a --sha512 that contradicts the --installer digest', async () => {
    const { ctx, cwd } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    const installer = path.join(cwd, 'Acme.exe');
    await fs.writeFile(installer, 'installer bytes');
    const wrong = createHash('sha512').update('other bytes').digest('base64');

    await expect(
      runReleaseBinary(
        {
          version: '3.5.0',
          runtime: 'runtime-7',
          platform: 'win32',
          arch: 'x64',
          url: 'https://downloads.acme.dev/Acme.exe',
          installer,
          sha512: wrong,
        },
        ctx,
      ),
    ).rejects.toThrow(/does not match/);
  });

  it('--updater-feed emits latest-mac.yml under binaries/<channel>/<platform>/<arch>/', async () => {
    const { ctx, cwd } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    const installer = path.join(cwd, 'Acme-3.5.0-mac.zip');
    const bytes = Buffer.from('mac zip payload');
    await fs.writeFile(installer, bytes);
    const url = 'https://downloads.acme.dev/Acme-3.5.0-mac.zip';

    await runReleaseBinary(
      {
        version: '3.5.0',
        runtime: 'runtime-7',
        platform: 'darwin',
        arch: 'arm64',
        url,
        installer,
        updaterFeed: true,
        channel: 'production',
      },
      ctx,
    );

    const feed = await fs.readFile(
      path.join(cwd, 'updates-site', 'binaries', 'production', 'darwin', 'arm64', 'latest-mac.yml'),
      'utf8',
    );
    const sha512 = createHash('sha512').update(bytes).digest('base64');
    expect(feed).toContain(`version: "3.5.0"`);
    expect(feed).toContain(`url: ${JSON.stringify(url)}`);
    expect(feed).toContain(`sha512: ${JSON.stringify(sha512)}`);
    expect(feed).toContain(`size: ${bytes.length}`);
    expect(feed).toContain(`path: ${JSON.stringify(url)}`);
    expect(feed).toMatch(/releaseDate: "\d{4}-/);
  });

  it('--updater-feed uses latest.yml on win32 and requires --installer', async () => {
    const { ctx, cwd } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);

    await expect(
      runReleaseBinary(
        {
          version: '3.5.0',
          runtime: 'runtime-7',
          platform: 'win32',
          arch: 'x64',
          url: 'https://downloads.acme.dev/Acme.exe',
          updaterFeed: true,
        },
        ctx,
      ),
    ).rejects.toThrow(/--installer/);

    const installer = path.join(cwd, 'Acme.exe');
    await fs.writeFile(installer, 'exe');
    await runReleaseBinary(
      {
        version: '3.5.0',
        runtime: 'runtime-7',
        platform: 'win32',
        arch: 'x64',
        url: 'https://downloads.acme.dev/Acme.exe',
        installer,
        updaterFeed: true,
      },
      ctx,
    );
    await expect(
      fs.stat(
        path.join(cwd, 'updates-site', 'binaries', 'production', 'win32', 'x64', 'latest.yml'),
      ),
    ).resolves.toBeTruthy();
  });

  it('warns on duplicate platform/arch/version registration', async () => {
    const { ctx, logs } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    const release = {
      version: '3.5.0',
      runtime: 'runtime-7',
      platform: 'darwin',
      arch: 'arm64',
      url: 'https://downloads.acme.dev/Acme-3.5.0.zip',
    };
    await runReleaseBinary(release, ctx);
    expect(logs.join('\n')).not.toContain('already registered');
    await runReleaseBinary(release, ctx);
    expect(logs.join('\n')).toContain('already registered');
  });

  it('warns when darwin has a .dmg but no .zip (electron-updater needs the zip)', async () => {
    const { ctx, logs } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    await runReleaseBinary(
      {
        version: '3.5.0',
        runtime: 'runtime-7',
        platform: 'darwin',
        arch: 'arm64',
        url: 'https://downloads.acme.dev/Acme-3.5.0.dmg',
      },
      ctx,
    );
    expect(logs.join('\n')).toContain('requires a zip target');

    logs.length = 0;
    await runReleaseBinary(
      {
        version: '3.5.0',
        runtime: 'runtime-7',
        platform: 'darwin',
        arch: 'x64',
        url: 'https://downloads.acme.dev/Acme-3.5.0-mac.zip',
      },
      ctx,
    );
    expect(logs.join('\n')).not.toContain('requires a zip target');
  });

  it('warns when a win32 release has no sha512 (feed cannot be generated)', async () => {
    const { ctx, logs } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    await runReleaseBinary(
      {
        version: '3.5.0',
        runtime: 'runtime-7',
        platform: 'win32',
        arch: 'x64',
        url: 'https://downloads.acme.dev/Acme.exe',
      },
      ctx,
    );
    expect(logs.join('\n')).toContain('no sha512');
  });

  it('rejects --updater-feed in cloud mode', async () => {
    const { ctx } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    const { loadConfig, saveConfig } = await import('../src/config');
    const config = await loadConfig(ctx);
    config.cloud = { apiUrl: 'https://api.acme.dev' };
    await saveConfig(ctx, config);

    await expect(
      runReleaseBinary(
        {
          version: '3.5.0',
          runtime: 'runtime-7',
          platform: 'win32',
          arch: 'x64',
          url: 'https://downloads.acme.dev/Acme.exe',
          updaterFeed: true,
          sha512: createHash('sha512').update('x').digest('base64'),
        },
        ctx,
      ),
    ).rejects.toThrow(/static mode/);
  });
});
