import path from 'node:path';

import { signRollbackDirective, verifyCheckResponse } from '@electron-ota/core';

import { loadConfig } from '../config';
import { CliError, type CliContext } from '../context';
import { loadPrivateKey } from '../keys';
import {
  channelRuntimeState,
  readIndex,
  readPublishedUpdate,
  recordDeployment,
  writeChannelPointers,
  writeIndex,
} from '../tree';

export interface PromoteOptions {
  updateId: string;
  channel: string;
  staticOut?: string;
}

/**
 * `promote <updateId> --channel <ch>` — repoint a channel at an
 * already-published, already-signed update. The manifest's `channel` field
 * keeps its origin channel (it is inside the signature); devices do not gate
 * on it — the channel a device follows is the URL path it fetches.
 */
export async function runPromote(options: PromoteOptions, ctx: CliContext): Promise<void> {
  const config = await loadConfig(ctx);
  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const envelope = await readPublishedUpdate(staticRoot, options.updateId);

  const runtimeVersions = envelope.manifest.runtimeCompatibility.runtimeVersions;
  const platforms = envelope.manifest.platforms ?? config.platforms;
  const arches = envelope.manifest.arches ?? config.arches;
  const written = await writeChannelPointers(
    staticRoot,
    { channel: options.channel, platforms, arches, runtimeVersions },
    { type: 'update', manifest: envelope.manifest, signature: envelope.signature },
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
    `✓ promoted ${options.updateId} to ${options.channel} (${written} channel manifests updated)`,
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
}

/**
 * `rollback <channel>` — three modes:
 * - default: repoint the channel at the most recent DIFFERENT update in its
 *   history (classic bad-deploy undo)
 * - `--to <updateId>`: repoint at a specific published update
 * - `--to embedded` / `--directive rollback-to-embedded`: publish a SIGNED
 *   rollBackToEmbedded directive — devices abandon OTA state entirely
 * Devices that already staged the rolled-back update discard it on next
 * launch via stale-pending protection.
 */
export async function runRollback(options: RollbackOptions, ctx: CliContext): Promise<void> {
  const config = await loadConfig(ctx);
  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const runtimeVersion = options.runtime ?? config.runtimeVersion;
  const index = await readIndex(staticRoot);
  const now = new Date().toISOString();

  if (options.to === 'embedded' || options.directive === 'rollback-to-embedded') {
    const signingKey = await loadPrivateKey(config, ctx);
    const directive = {
      type: 'rollBackToEmbedded' as const,
      ...(options.reason !== undefined && { reason: options.reason }),
      parameters: { issuedAt: now },
    };
    const signature = signRollbackDirective(directive, signingKey);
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
      `✓ ${options.channel} now serves a signed rollback-to-embedded directive (${written} manifests)`,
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

  const written = await writeChannelPointers(
    staticRoot,
    {
      channel: options.channel,
      platforms: envelope.manifest.platforms ?? config.platforms,
      arches: envelope.manifest.arches ?? config.arches,
      runtimeVersions: [runtimeVersion],
    },
    { type: 'update', manifest: envelope.manifest, signature: envelope.signature },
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
    `✓ rolled ${options.channel} (${runtimeVersion}) back to ${targetId} (${written} manifests)`,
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
