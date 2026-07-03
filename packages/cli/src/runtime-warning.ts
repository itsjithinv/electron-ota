import fs from 'node:fs/promises';
import path from 'node:path';

import type { CliContext } from './context';

const STATE_FILE = '.electron-ota/publish-state.json';

interface PublishState {
  electronVersion: string | null;
  runtimeVersions: string[];
}

/**
 * The #1 real-world OTA failure mode is shipping a renderer against a changed
 * shell without bumping runtimeVersion (DESIGN.md §11). The CLI cannot know
 * whether the preload contract changed, but it CAN notice the strongest
 * proxy: the project's Electron version moved since the last publish while
 * runtimeVersion stayed put — and say so loudly.
 */
export async function warnOnSuspiciousRuntime(
  ctx: CliContext,
  runtimeVersions: readonly string[],
): Promise<void> {
  const current = await readElectronVersion(ctx);
  const previous = await readState(ctx);
  if (
    previous &&
    previous.electronVersion !== null &&
    current !== null &&
    previous.electronVersion !== current &&
    sameSet(previous.runtimeVersions, runtimeVersions)
  ) {
    ctx.log('');
    ctx.log(
      `⚠  Electron changed (${previous.electronVersion} → ${current}) but runtimeVersion did not`,
    );
    ctx.log(`   (still ${runtimeVersions.join(', ')}).`);
    ctx.log(
      '   If main/preload/native code changed, installed apps CANNOT run this renderer safely:',
    );
    ctx.log('   bump runtimeVersion and ship a full binary update instead.');
    ctx.log('   Publishing anyway — this is a warning, not a gate.');
    ctx.log('');
  }
  await writeState(ctx, { electronVersion: current, runtimeVersions: [...runtimeVersions] });
}

async function readElectronVersion(ctx: CliContext): Promise<string | null> {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(ctx.cwd, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return pkg.devDependencies?.['electron'] ?? pkg.dependencies?.['electron'] ?? null;
  } catch {
    return null;
  }
}

async function readState(ctx: CliContext): Promise<PublishState | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(ctx.cwd, STATE_FILE), 'utf8')) as PublishState;
  } catch {
    return null;
  }
}

async function writeState(ctx: CliContext, state: PublishState): Promise<void> {
  const file = path.join(ctx.cwd, STATE_FILE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(state, null, 2)}\n`);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}
