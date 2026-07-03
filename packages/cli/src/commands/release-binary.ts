import path from 'node:path';

import { binaryReleaseRequestSchema } from '@electron-ota/server-contract';

import { cloudClient } from './cloud';
import { loadConfig } from '../config';
import { CliError, type CliContext } from '../context';
import { readIndex, writeIndex, type TreeIndex } from '../tree';

export interface ReleaseBinaryOptions {
  version: string;
  runtime: string;
  platform: string;
  arch: string;
  url: string;
  sha512?: string;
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
  channel?: string;
  notes?: string;
  createdAt: string;
}

/**
 * `release-binary` — register full-binary release METADATA (electron-ota
 * never hosts installers; your CI + electron-builder/forge own those). The
 * record maps appVersion ↔ runtimeVersion so operators can see which binary
 * unlocks which runtime line. Cloud mode posts to /releases; static mode
 * records into the tree's index.json.
 */
export async function runReleaseBinary(
  options: ReleaseBinaryOptions,
  ctx: CliContext,
): Promise<void> {
  const config = await loadConfig(ctx);
  const body = binaryReleaseRequestSchema.safeParse({
    appVersion: options.version,
    runtimeVersion: options.runtime,
    platform: options.platform,
    arch: options.arch,
    installerUrl: options.url,
    ...(options.sha512 !== undefined && { sha512: options.sha512 }),
    ...(options.channel !== undefined && { channel: options.channel }),
    ...(options.notes !== undefined && { notes: options.notes }),
  });
  if (!body.success) {
    throw new CliError(`invalid release: ${body.error.issues[0]?.message ?? 'unknown error'}`);
  }

  if (config.cloud) {
    const client = await cloudClient(config, ctx);
    await client.post(`/api/v1/projects/${config.project}/releases`, body.data);
    ctx.log(
      `✓ registered binary ${options.version} (${options.platform}/${options.arch}, ${options.runtime})`,
    );
    return;
  }

  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const index = (await readIndex(staticRoot)) as TreeIndex & {
    binaryReleases?: BinaryReleaseRecord[];
  };
  index.binaryReleases = [
    ...(index.binaryReleases ?? []),
    { ...body.data, createdAt: new Date().toISOString() },
  ];
  await writeIndex(staticRoot, index);
  ctx.log(
    `✓ recorded binary ${options.version} (${options.platform}/${options.arch}, ${options.runtime}) in ${staticRoot}/index.json`,
  );
}
