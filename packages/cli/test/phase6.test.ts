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
});
