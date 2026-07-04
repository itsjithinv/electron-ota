import path from 'node:path';

import { updateManifestSchema, verifyCheckResponse } from '@electron-ota/core';

import { loadConfig, type CliConfig } from '../config';
import { CliError, type CliContext } from '../context';
import { createSigner, type Signer } from '../signer';
import {
  channelRuntimeState,
  readIndex,
  readPublishedUpdate,
  recordDeployment,
  writeChannelPointers,
  writeIndex,
  type SignedEnvelope,
} from '../tree';

/** Default / maximum lifetime of a rollback-to-embedded directive, in hours. */
export const DEFAULT_DIRECTIVE_EXPIRES_HOURS = 48;
export const MAX_DIRECTIVE_EXPIRES_HOURS = 720;

/**
 * Re-sign an already-published manifest with a fresh `sequence`. Devices
 * enforce sequence monotonicity as their downgrade guard, so re-serving the
 * ORIGINAL signed envelope of an older update (promote/rollback) would be
 * rejected as a stale manifest. The immutable /u/<id>/manifest.json is left
 * untouched; only the channel pointer carries the re-signed envelope.
 * `createdAt` is preserved — the build did not change, only the deployment.
 */
async function resignWithFreshSequence(
  envelope: SignedEnvelope,
  config: CliConfig,
  signer: Signer,
): Promise<SignedEnvelope> {
  const manifest = updateManifestSchema.parse({
    ...envelope.manifest,
    projectId: envelope.manifest.projectId ?? config.project,
    sequence: Date.now(),
  });
  let signature;
  try {
    signature = await signer.signManifest(manifest);
  } catch (error) {
    throw new CliError(
      `re-pointing a channel re-signs the target manifest with a fresh sequence, which needs the ` +
        `project signing key. ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const verdict = verifyCheckResponse({ type: 'update', manifest, signature }, [
    { keyId: config.keys.keyId, publicKey: config.keys.publicKey },
  ]);
  if (!verdict.ok) {
    throw new CliError(
      `refusing to publish: re-signed manifest does not verify against the configured public key ` +
        `(${verdict.reason}) — run "electron-ota keys generate" to fix the key/config mismatch`,
    );
  }
  return { manifest, signature };
}

export function resolveExpiry(now: Date, expiresHours: number | undefined): string {
  const hours = expiresHours ?? DEFAULT_DIRECTIVE_EXPIRES_HOURS;
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_DIRECTIVE_EXPIRES_HOURS) {
    throw new CliError(
      `--expires-hours must be a positive number of hours (max ${MAX_DIRECTIVE_EXPIRES_HOURS}), got: ${expiresHours}`,
    );
  }
  return new Date(now.getTime() + hours * 3_600_000).toISOString();
}

export interface PromoteOptions {
  updateId: string;
  channel: string;
  staticOut?: string;
}

/**
 * `promote <updateId> --channel <ch>` — repoint a channel at an
 * already-published update, re-signed with a fresh sequence (devices refuse
 * manifests older than the last one they accepted). The manifest's `channel`
 * field keeps its origin channel (it is inside the signature); devices do not
 * gate on it — the channel a device follows is the URL path it fetches.
 */
export async function runPromote(options: PromoteOptions, ctx: CliContext): Promise<void> {
  const config = await loadConfig(ctx);
  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const envelope = await readPublishedUpdate(staticRoot, options.updateId);
  const signer = await createSigner(config, ctx);
  const resigned = await resignWithFreshSequence(envelope, config, signer);

  const runtimeVersions = resigned.manifest.runtimeCompatibility.runtimeVersions;
  const platforms = resigned.manifest.platforms ?? config.platforms;
  const arches = resigned.manifest.arches ?? config.arches;
  const written = await writeChannelPointers(
    staticRoot,
    { channel: options.channel, platforms, arches, runtimeVersions },
    { type: 'update', manifest: resigned.manifest, signature: resigned.signature },
  );

  const index = await readIndex(staticRoot);
  recordDeployment(index, {
    channel: options.channel,
    runtimeVersions,
    action: 'promote',
    updateId: options.updateId,
    at: new Date().toISOString(),
  });
  await writeIndex(staticRoot, index);

  ctx.log(
    `✓ promoted ${options.updateId} to ${options.channel} (${written} channel manifests updated, sequence ${resigned.manifest.sequence})`,
  );
}

export interface RollbackOptions {
  channel: string;
  /** Target updateId, or the literal string 'embedded'. Omitted = previous update in history. */
  to?: string;
  /** Alias for `--to embedded` per the spec. */
  directive?: 'rollback-to-embedded';
  runtime?: string;
  reason?: string;
  staticOut?: string;
  /** Directive lifetime in hours (default 48, max 720). Only used with --to embedded. */
  expiresHours?: number;
}

/**
 * `rollback <channel>` — three modes:
 * - default: repoint the channel at the most recent DIFFERENT update in its
 *   history (classic bad-deploy undo)
 * - `--to <updateId>`: repoint at a specific published update
 * - `--to embedded` / `--directive rollback-to-embedded`: publish a SIGNED
 *   rollBackToEmbedded directive — devices abandon OTA state entirely
 * Update rollbacks re-sign the target manifest with a fresh sequence, because
 * devices reject manifests with a sequence older than the last accepted one.
 * Directives are scoped to this project + channel and expire (one-shot per
 * device); re-issue the rollback if the incident outlasts the expiry window.
 * Devices that already staged the rolled-back update discard it on next
 * launch via stale-pending protection.
 */
export async function runRollback(options: RollbackOptions, ctx: CliContext): Promise<void> {
  const config = await loadConfig(ctx);
  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const runtimeVersion = options.runtime ?? config.runtimeVersion;
  const index = await readIndex(staticRoot);
  const nowDate = new Date();
  const now = nowDate.toISOString();

  if (options.to === 'embedded' || options.directive === 'rollback-to-embedded') {
    const signer = await createSigner(config, ctx);
    // Scoped + perishable: projectId/channel stop the directive being replayed
    // against another app or channel that shares this signing key, expiresAt
    // bounds how long a captured copy stays usable from a hijacked host.
    const directive = {
      type: 'rollBackToEmbedded' as const,
      projectId: config.project,
      channel: options.channel,
      ...(options.reason !== undefined && { reason: options.reason }),
      parameters: { issuedAt: now, expiresAt: resolveExpiry(nowDate, options.expiresHours) },
    };
    const signature = await signer.signDirective(directive);
    const response = { ...directive, signature };

    const verdict = verifyCheckResponse(response, [
      { keyId: config.keys.keyId, publicKey: config.keys.publicKey },
    ]);
    if (!verdict.ok) {
      throw new CliError(
        `refusing to publish: signed directive does not verify (${verdict.reason})`,
      );
    }

    const written = await writeChannelPointers(
      staticRoot,
      {
        channel: options.channel,
        platforms: config.platforms,
        arches: config.arches,
        runtimeVersions: [runtimeVersion],
      },
      response,
    );
    recordDeployment(index, {
      channel: options.channel,
      runtimeVersions: [runtimeVersion],
      action: 'rollback-to-embedded',
      ...(options.reason !== undefined && { reason: options.reason }),
      at: now,
    });
    await writeIndex(staticRoot, index);
    ctx.log(
      `✓ ${options.channel} now serves a signed rollback-to-embedded directive (${written} manifests, expires ${directive.parameters.expiresAt})`,
    );
    ctx.log(
      `  directives are one-shot per device and expire — re-issue if the incident outlasts the window`,
    );
    return;
  }

  const targetId = options.to ?? previousUpdateId(index, options.channel, runtimeVersion);
  const envelope = await readPublishedUpdate(staticRoot, targetId);
  if (!envelope.manifest.runtimeCompatibility.runtimeVersions.includes(runtimeVersion)) {
    throw new CliError(
      `${targetId} does not support runtime ${runtimeVersion} ` +
        `(supports: ${envelope.manifest.runtimeCompatibility.runtimeVersions.join(', ')})`,
    );
  }
  const signer = await createSigner(config, ctx);
  const resigned = await resignWithFreshSequence(envelope, config, signer);

  const written = await writeChannelPointers(
    staticRoot,
    {
      channel: options.channel,
      platforms: resigned.manifest.platforms ?? config.platforms,
      arches: resigned.manifest.arches ?? config.arches,
      runtimeVersions: [runtimeVersion],
    },
    { type: 'update', manifest: resigned.manifest, signature: resigned.signature },
  );
  recordDeployment(index, {
    channel: options.channel,
    runtimeVersions: [runtimeVersion],
    action: 'rollback',
    updateId: targetId,
    ...(options.reason !== undefined && { reason: options.reason }),
    at: now,
  });
  await writeIndex(staticRoot, index);
  ctx.log(
    `✓ rolled ${options.channel} (${runtimeVersion}) back to ${targetId} (${written} manifests, sequence ${resigned.manifest.sequence})`,
  );
}

function previousUpdateId(
  index: Awaited<ReturnType<typeof readIndex>>,
  channel: string,
  runtimeVersion: string,
): string {
  const state = channelRuntimeState(index, channel, runtimeVersion);
  if (!state) {
    throw new CliError(
      `channel ${channel} has no deployment history for runtime ${runtimeVersion} — ` +
        `specify a target with --to <updateId> or --to embedded`,
    );
  }
  const activeId = state.active.type === 'update' ? state.active.updateId : null;
  for (let i = state.history.length - 1; i >= 0; i--) {
    const entry = state.history[i];
    if (entry?.updateId && entry.updateId !== activeId) return entry.updateId;
  }
  throw new CliError(
    `no previous update found for ${channel}/${runtimeVersion} — specify one with --to <updateId> or --to embedded`,
  );
}
