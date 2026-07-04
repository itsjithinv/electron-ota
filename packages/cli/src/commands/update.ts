import path from 'node:path';

import {
  channelSchema,
  isAllowedBundleUrl,
  runtimeVersionSchema,
  sha256Hex,
  updateManifestSchema,
  verifyCheckResponse,
  type Arch,
  type Platform,
  type UpdateManifest,
} from '@electron-ota/core';

import { loadConfig } from '../config';
import { CliError, type CliContext } from '../context';
import { warnIfFreshlyRotatedKey } from '../keys';
import { createSigner } from '../signer';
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
  /** Manifest sequence override; defaults to sign-time epoch milliseconds. */
  sequence?: number;
}

/**
 * `sequence` is the device-side downgrade/replay guard: devices remember the
 * highest sequence they have accepted and refuse anything lower, so a stale
 * cache or hijacked host cannot re-serve an old signed manifest as a
 * downgrade. Wall-clock milliseconds at sign time are monotonic-enough
 * without any publisher-side state, and the server additionally enforces
 * strict increase per channel in cloud mode.
 */
export function resolveSequence(sequence: number | undefined, now: Date): number {
  if (sequence === undefined) return now.getTime();
  if (!Number.isInteger(sequence) || sequence < 0) {
    throw new CliError(`--sequence must be a non-negative integer, got: ${sequence}`);
  }
  return sequence;
}

/**
 * Core's manifest schema rejects non-https bundle URLs (http is allowed only
 * on loopback hosts for local dev). Check the configured publicUrl up front
 * so the failure names the config knob instead of surfacing as a schema error
 * deep in the publish.
 */
export function assertPublishablePublicUrl(publicUrl: string): void {
  if (!isAllowedBundleUrl(`${publicUrl.replace(/\/+$/, '')}/u/probe/bundle.zip`)) {
    throw new CliError(
      `publicUrl "${publicUrl}" cannot serve update bundles — devices only download over https ` +
        `(plain http is allowed for localhost / 127.0.0.1 / [::1] during development). ` +
        `Serve your update tree over https and set "publicUrl" accordingly.`,
    );
  }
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
  const signer = await createSigner(config, ctx);

  const rendererDir = path.resolve(ctx.cwd, options.dir ?? config.renderer.dir);
  const entrypoint = options.entrypoint ?? config.renderer.entrypoint;
  const runtimeVersions = normalizeRuntimes(options.runtime ?? config.runtimeVersion);
  const platforms = options.platforms ?? config.platforms;
  const arches = options.arches ?? config.arches;
  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const publicUrl = (options.publicUrl ?? config.publicUrl).replace(/\/+$/, '');
  assertPublishablePublicUrl(publicUrl);
  assertValidChannel(options.channel);

  await warnOnSuspiciousRuntime(ctx, runtimeVersions);

  // Post-rotation guardrail: warn when the active key has never signed a
  // published update (index records keyId per publish; records that predate
  // the field count as unknown → warn).
  const index = await readIndex(staticRoot);
  warnIfFreshlyRotatedKey(
    ctx,
    config,
    Object.values(index.updates).some((u) => u.keyId === config.keys.keyId) ? true : 'unknown',
  );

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
    projectId: config.project,
    sequence: resolveSequence(options.sequence, now),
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

  const signature = await signer.signManifest(manifest);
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

  index.updates[updateId] = {
    rendererVersion: manifest.rendererVersion,
    channel: options.channel,
    runtimeVersions: [...runtimeVersions],
    sha256: manifest.bundle.sha256,
    size: manifest.bundle.size,
    createdAt: manifest.createdAt,
    keyId: signer.keyId,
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

/**
 * Fail bad names at publish time with a message that names the flag, instead
 * of surfacing as a zod error from deep inside the manifest build. Reuses
 * core's schemas so the CLI can never accept a value the protocol rejects
 * (path-unsafe characters, Windows reserved device names, trailing dots).
 */
export function assertValidChannel(channel: string): void {
  const parsed = channelSchema.safeParse(channel);
  if (!parsed.success) {
    throw new CliError(
      `invalid channel "${channel}": ${parsed.error.issues[0]?.message ?? 'invalid value'}`,
    );
  }
}

export function assertValidRuntimeVersion(runtimeVersion: string, source: string): void {
  const parsed = runtimeVersionSchema.safeParse(runtimeVersion);
  if (!parsed.success) {
    throw new CliError(
      `invalid runtime version "${runtimeVersion}" (${source}): ` +
        `${parsed.error.issues[0]?.message ?? 'invalid value'}`,
    );
  }
}

export function normalizeRuntimes(runtime: string | string[]): [string, ...string[]] {
  const list = (Array.isArray(runtime) ? runtime : runtime.split(','))
    .map((r) => r.trim())
    .filter(Boolean);
  if (list.length === 0) throw new CliError('at least one runtime version is required');
  for (const version of list)
    assertValidRuntimeVersion(version, '--runtime / config runtimeVersion');
  return list as [string, ...string[]];
}
