import path from 'node:path';

import {
  sha256Hex,
  signManifest,
  updateManifestSchema,
  verifyCheckResponse,
  type Arch,
  type Platform,
  type UpdateManifest,
} from '@electron-ota/core';

import { loadConfig } from '../config';
import { CliError, type CliContext } from '../context';
import { loadPrivateKey } from '../keys';
import {
  readIndex,
  recordDeployment,
  writeChannelPointers,
  writeIndex,
  writePublishedUpdate,
} from '../tree';
import { warnOnSuspiciousRuntime } from '../runtime-warning';
import { generateUpdateId } from '../util';
import { createDeterministicZip } from '../zip';

export interface UpdateOptions {
  channel: string;
  dir?: string;
  entrypoint?: string;
  runtime?: string | string[];
  rendererVersion?: string;
  appVersionRange?: string;
  platforms?: Platform[];
  arches?: Arch[];
  message?: string;
  staticOut?: string;
  publicUrl?: string;
}

export interface UpdateResult {
  updateId: string;
  rendererVersion: string;
  sha256: string;
  size: number;
  pointersWritten: number;
  staticRoot: string;
}

/**
 * `update` — package, sign, and publish a renderer OTA to the static tree:
 * deterministic zip → sha256 → manifest → Ed25519 sign → write /u/<id>/ →
 * atomically repoint the channel manifests. Before anything is written, the
 * signed response is verified against the CONFIGURED public key, so a
 * key-mismatch (app would reject everything) fails the publish instead of
 * silently bricking the channel.
 */
export async function runUpdate(options: UpdateOptions, ctx: CliContext): Promise<UpdateResult> {
  const config = await loadConfig(ctx);
  const signingKey = await loadPrivateKey(config, ctx);

  const rendererDir = path.resolve(ctx.cwd, options.dir ?? config.renderer.dir);
  const entrypoint = options.entrypoint ?? config.renderer.entrypoint;
  const runtimeVersions = normalizeRuntimes(options.runtime ?? config.runtimeVersion);
  const platforms = options.platforms ?? config.platforms;
  const arches = options.arches ?? config.arches;
  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const publicUrl = (options.publicUrl ?? config.publicUrl).replace(/\/+$/, '');

  await warnOnSuspiciousRuntime(ctx, runtimeVersions);

  const { zip, files } = await createDeterministicZip(rendererDir);
  if (!files.includes(entrypoint)) {
    throw new CliError(
      `entrypoint "${entrypoint}" not found in ${rendererDir} — is the renderer built?`,
    );
  }
  const now = new Date();
  const updateId = generateUpdateId(now);

  const manifest: UpdateManifest = updateManifestSchema.parse({
    protocolVersion: 1,
    updateId,
    rendererVersion: options.rendererVersion ?? `0.0.0-ota.${now.getTime().toString(36)}`,
    runtimeCompatibility: {
      runtimeVersions,
      ...(options.appVersionRange !== undefined && { appVersionRange: options.appVersionRange }),
    },
    channel: options.channel,
    platforms,
    arches,
    entrypoint,
    bundle: {
      url: `${publicUrl}/u/${updateId}/bundle.zip`,
      sha256: sha256Hex(zip),
      size: zip.length,
    },
    createdAt: now.toISOString(),
    ...(options.message !== undefined && { metadata: { message: options.message } }),
  } satisfies Record<string, unknown>);

  const signature = signManifest(manifest, signingKey);
  const checkResponse = { type: 'update', manifest, signature };

  // Dry-run the exact verification an installed app will perform.
  const verdict = verifyCheckResponse(checkResponse, [
    { keyId: config.keys.keyId, publicKey: config.keys.publicKey },
  ]);
  if (!verdict.ok) {
    throw new CliError(
      `refusing to publish: the signed manifest does not verify against the configured public key (${verdict.reason}). ` +
        `Your private key file and config "keys" entry are out of sync — run "electron-ota keys generate".`,
    );
  }

  await writePublishedUpdate(staticRoot, { manifest, signature }, zip);
  const pointersWritten = await writeChannelPointers(
    staticRoot,
    { channel: options.channel, platforms, arches, runtimeVersions },
    checkResponse,
  );

  const index = await readIndex(staticRoot);
  index.updates[updateId] = {
    rendererVersion: manifest.rendererVersion,
    channel: options.channel,
    runtimeVersions: [...runtimeVersions],
    sha256: manifest.bundle.sha256,
    size: manifest.bundle.size,
    createdAt: manifest.createdAt,
    ...(options.message !== undefined && { message: options.message }),
  };
  recordDeployment(index, {
    channel: options.channel,
    runtimeVersions,
    action: 'publish',
    updateId,
    at: manifest.createdAt,
  });
  await writeIndex(staticRoot, index);

  ctx.log(`✓ published ${updateId} (${manifest.rendererVersion})`);
  ctx.log(
    `  channel: ${options.channel} · runtime: ${runtimeVersions.join(', ')} · ${files.length} files · ${zip.length} bytes`,
  );
  ctx.log(`  sha256: ${manifest.bundle.sha256}`);
  ctx.log(`  static tree: ${staticRoot} (${pointersWritten} channel manifests updated)`);
  ctx.log(`  deploy the tree to ${publicUrl} to go live`);

  return {
    updateId,
    rendererVersion: manifest.rendererVersion,
    sha256: manifest.bundle.sha256,
    size: zip.length,
    pointersWritten,
    staticRoot,
  };
}

function normalizeRuntimes(runtime: string | string[]): [string, ...string[]] {
  const list = (Array.isArray(runtime) ? runtime : runtime.split(','))
    .map((r) => r.trim())
    .filter(Boolean);
  if (list.length === 0) throw new CliError('at least one runtime version is required');
  return list as [string, ...string[]];
}
