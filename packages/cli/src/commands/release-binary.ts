import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { binaryReleaseRequestSchema } from '@electron-ota/server-contract';

import { cloudClient } from './cloud';
import { loadConfig } from '../config';
import { CliError, type CliContext } from '../context';
import { readIndex, writeIndex, type TreeIndex } from '../tree';
import { writeFileAtomic } from '../util';

export interface ReleaseBinaryOptions {
  version: string;
  runtime: string;
  platform: string;
  arch: string;
  url: string;
  sha512?: string;
  /** Local installer file: its SHA-512 (base64) and byte size are computed and registered. */
  installer?: string;
  /** Static mode only: also emit/update an electron-updater feed (requires --installer). */
  updaterFeed?: boolean;
  channel?: string;
  notes?: string;
  staticOut?: string;
}

interface BinaryReleaseRecord {
  appVersion: string;
  runtimeVersion: string;
  platform: string;
  arch: string;
  installerUrl: string;
  sha512?: string;
  size?: number;
  channel?: string;
  notes?: string;
  createdAt: string;
}

/** electron-updater feed filename per platform. */
const FEED_FILENAME: Record<string, string> = {
  win32: 'latest.yml',
  darwin: 'latest-mac.yml',
  linux: 'latest-linux.yml',
};

/**
 * `release-binary` — register full-binary release METADATA (electron-ota
 * never hosts installers; your CI + electron-builder/forge own those). The
 * record maps appVersion ↔ runtimeVersion so operators can see which binary
 * unlocks which runtime line. Cloud mode posts to /releases; static mode
 * records into the tree's index.json and can additionally emit an
 * electron-updater feed at
 * `<static.out>/binaries/<channel>/<platform>/<arch>/<latest[-mac|-linux].yml>`.
 */
export async function runReleaseBinary(
  options: ReleaseBinaryOptions,
  ctx: CliContext,
): Promise<void> {
  const config = await loadConfig(ctx);

  let sha512 = options.sha512;
  let size: number | undefined;
  if (options.installer !== undefined) {
    const digest = await digestInstaller(path.resolve(ctx.cwd, options.installer));
    if (sha512 !== undefined && sha512 !== digest.sha512) {
      throw new CliError(
        `--sha512 does not match the SHA-512 of ${options.installer} — ` +
          `drop --sha512 (it is computed from --installer) or point --installer at the right file`,
      );
    }
    sha512 = digest.sha512;
    size = digest.size;
  }

  const body = binaryReleaseRequestSchema.safeParse({
    appVersion: options.version,
    runtimeVersion: options.runtime,
    platform: options.platform,
    arch: options.arch,
    installerUrl: options.url,
    ...(sha512 !== undefined && { sha512 }),
    ...(size !== undefined && { size }),
    ...(options.channel !== undefined && { channel: options.channel }),
    ...(options.notes !== undefined && { notes: options.notes }),
  });
  if (!body.success) {
    throw new CliError(`invalid release: ${body.error.issues[0]?.message ?? 'unknown error'}`);
  }

  if (options.platform === 'win32' && sha512 === undefined) {
    ctx.log(
      `⚠ win32 release ${options.version} has no sha512 — an electron-updater feed cannot be ` +
        `generated for it; pass --installer <path> to compute one`,
    );
  }

  if (config.cloud) {
    if (options.updaterFeed) {
      throw new CliError(
        '--updater-feed writes into the static tree and is only available in static mode',
      );
    }
    const client = await cloudClient(config, ctx);
    await client.post(`/api/v1/projects/${config.project}/releases`, body.data);
    ctx.log(
      `✓ registered binary ${options.version} (${options.platform}/${options.arch}, ${options.runtime})`,
    );
    return;
  }

  if (options.updaterFeed && options.installer === undefined) {
    throw new CliError(
      '--updater-feed needs --installer <path>: the feed embeds the installer SHA-512 and size',
    );
  }

  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const index = (await readIndex(staticRoot)) as TreeIndex & {
    binaryReleases?: BinaryReleaseRecord[];
  };
  const existing = index.binaryReleases ?? [];

  const duplicate = existing.find(
    (r) =>
      r.platform === options.platform &&
      r.arch === options.arch &&
      r.appVersion === options.version,
  );
  if (duplicate) {
    ctx.log(
      `⚠ ${options.platform}/${options.arch} ${options.version} is already registered ` +
        `(${duplicate.installerUrl}) — this adds a duplicate record`,
    );
  }

  const record: BinaryReleaseRecord = { ...body.data, createdAt: new Date().toISOString() };
  index.binaryReleases = [...existing, record];
  await writeIndex(staticRoot, index);
  ctx.log(
    `✓ recorded binary ${options.version} (${options.platform}/${options.arch}, ${options.runtime}) in ${staticRoot}/index.json`,
  );

  // electron-updater on macOS auto-updates only from a .zip target; a .dmg is
  // download-only. Warn while the release is being assembled, not at 2am.
  if (options.platform === 'darwin') {
    const sameVersion = index.binaryReleases.filter(
      (r) => r.platform === 'darwin' && r.appVersion === options.version,
    );
    const hasDmg = sameVersion.some((r) => r.installerUrl.toLowerCase().endsWith('.dmg'));
    const hasZip = sameVersion.some((r) => r.installerUrl.toLowerCase().endsWith('.zip'));
    if (hasDmg && !hasZip) {
      ctx.log(
        `⚠ darwin ${options.version} has a .dmg but no .zip installer — electron-updater on macOS ` +
          `requires a zip target to auto-update; register the .zip too`,
      );
    }
  }

  if (options.updaterFeed) {
    const feedFile = await writeUpdaterFeed(staticRoot, {
      channel: options.channel ?? 'production',
      platform: options.platform,
      arch: options.arch,
      version: options.version,
      url: options.url,
      sha512: sha512 as string, // guaranteed by the --installer requirement above
      size: size as number,
    });
    ctx.log(`✓ wrote electron-updater feed ${feedFile}`);
  }
}

async function digestInstaller(file: string): Promise<{ sha512: string; size: number }> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file);
  } catch {
    throw new CliError(`installer not found: ${file}`);
  }
  return {
    sha512: createHash('sha512').update(bytes).digest('base64'),
    size: bytes.length,
  };
}

/**
 * Emits the minimal feed electron-updater consumes. Layout:
 * `<static.out>/binaries/<channel>/<platform>/<arch>/latest.yml`
 * (latest-mac.yml on darwin, latest-linux.yml on linux) — point your app's
 * updater feed URL at that directory. The structure is tiny and flat, so it
 * is hand-serialized rather than pulling in a YAML dependency; string scalars
 * are JSON-quoted, which is valid YAML.
 */
async function writeUpdaterFeed(
  staticRoot: string,
  release: {
    channel: string;
    platform: string;
    arch: string;
    version: string;
    url: string;
    sha512: string;
    size: number;
  },
): Promise<string> {
  const filename = FEED_FILENAME[release.platform];
  if (!filename) {
    throw new CliError(`no electron-updater feed layout for platform "${release.platform}"`);
  }
  const file = path.join(
    staticRoot,
    'binaries',
    release.channel,
    release.platform,
    release.arch,
    filename,
  );
  const q = (value: string): string => JSON.stringify(value);
  const yaml = [
    `version: ${q(release.version)}`,
    'files:',
    `  - url: ${q(release.url)}`,
    `    sha512: ${q(release.sha512)}`,
    `    size: ${release.size}`,
    `path: ${q(release.url)}`,
    `sha512: ${q(release.sha512)}`,
    `releaseDate: ${q(new Date().toISOString())}`,
    '',
  ].join('\n');
  await writeFileAtomic(file, yaml);
  return file;
}
