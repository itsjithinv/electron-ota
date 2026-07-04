import path from 'node:path';

import { sha256Hex, updateManifestSchema, type UpdateManifest } from '@electron-ota/core';
import { createUpdateResponseSchema } from '@electron-ota/server-contract';

import { CloudClient, loadCloudToken, saveCloudToken } from '../cloud';
import { loadConfig, type CliConfig } from '../config';
import { CliError, type CliContext } from '../context';
import { warnIfFreshlyRotatedKey } from '../keys';
import { createSigner } from '../signer';
import { warnOnSuspiciousRuntime } from '../runtime-warning';
import { generateUpdateId } from '../util';
import { createDeterministicZip } from '../zip';
import { assertValidChannel, normalizeRuntimes, resolveSequence } from './update';
import { resolveExpiry } from './deploys';

export async function cloudClient(config: CliConfig, ctx: CliContext): Promise<CloudClient> {
  if (!config.cloud) {
    throw new CliError('config has no "cloud.apiUrl" — this command needs cloud mode');
  }
  return new CloudClient(config.cloud.apiUrl, await loadCloudToken(ctx));
}

export async function runLogin(options: { token: string }, ctx: CliContext): Promise<void> {
  await saveCloudToken(ctx, options.token);
  ctx.log('✓ cloud API token saved (gitignored)');
}

/** Admin bootstrap: create the project and register the signing key. */
export async function runCloudSetup(ctx: CliContext): Promise<void> {
  const config = await loadConfig(ctx);
  const client = await cloudClient(config, ctx);
  await client
    .post('/api/v1/projects', { slug: config.project, name: config.project })
    .catch((error: unknown) => {
      if (!(error instanceof CliError && error.message.includes('already exists'))) throw error;
      ctx.log(`project ${config.project} already exists`);
    });
  await client.post(`/api/v1/projects/${config.project}/keys`, {
    keyId: config.keys.keyId,
    publicKey: config.keys.publicKey,
  });
  ctx.log(`✓ project ${config.project} ready; signing key ${config.keys.keyId} registered`);
}

export interface CloudUpdateOptions {
  channel: string;
  dir?: string;
  entrypoint?: string;
  runtime?: string | string[];
  rendererVersion?: string;
  appVersionRange?: string;
  message?: string;
  rollout?: number;
  /** Publish without deploying (deploy later with promote). */
  noDeploy?: boolean;
  /** Manifest sequence override; defaults to sign-time epoch milliseconds. */
  sequence?: number;
}

/**
 * Cloud publish: zip → create (reserve id + upload target) → upload →
 * sign manifest with the server-assigned bundle URL → finalize (server
 * re-verifies hash + signature) → deploy at the requested rollout.
 */
export async function runCloudUpdate(
  options: CloudUpdateOptions,
  ctx: CliContext,
): Promise<{ updateId: string }> {
  const config = await loadConfig(ctx);
  const client = await cloudClient(config, ctx);
  const signer = await createSigner(config, ctx);

  // The signing key must be registered or finalize will refuse — keep it fresh.
  await client.post(`/api/v1/projects/${config.project}/keys`, {
    keyId: config.keys.keyId,
    publicKey: config.keys.publicKey,
  });

  const rendererDir = path.resolve(ctx.cwd, options.dir ?? config.renderer.dir);
  const entrypoint = options.entrypoint ?? config.renderer.entrypoint;
  const runtimeVersions = normalizeRuntimes(options.runtime ?? config.runtimeVersion);
  assertValidChannel(options.channel);

  await warnOnSuspiciousRuntime(ctx, runtimeVersions);

  // Cloud mode has no local publish history to consult, so after a rotation
  // every publish warns until `retiredKeys` is pruned (drop a retired key
  // from the config once the fleet no longer trusts it).
  warnIfFreshlyRotatedKey(ctx, config, 'unknown');

  const { zip, files } = await createDeterministicZip(rendererDir);
  if (!files.includes(entrypoint)) {
    throw new CliError(`entrypoint "${entrypoint}" not found in ${rendererDir}`);
  }
  const now = new Date();
  const updateId = generateUpdateId(now);

  const createdRaw = await client.post(`/api/v1/projects/${config.project}/updates`, {
    updateId,
    sha256: sha256Hex(zip),
    size: zip.length,
  });
  const created = createUpdateResponseSchema.safeParse(createdRaw);
  if (!created.success) {
    throw new CliError(
      `cloud API returned an invalid create-update response: ${created.error.issues[0]?.message ?? 'unknown error'}`,
    );
  }

  // Honor the server's upload contract: PUT the bytes wherever uploadUrl
  // points (which may be a presigned object-store URL, not the API — the
  // client adds the bearer token only for API-origin uploads), then, when the
  // upload bypassed the API, confirm it so the server can verify the stored
  // object's hash before the update becomes usable.
  await client.uploadBundle(created.data.uploadUrl, zip, created.data.uploadHeaders);
  if (created.data.requiresCompletion) {
    await client.post(
      `/api/v1/projects/${config.project}/updates/${updateId}/bundle/complete`,
    );
  }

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
    platforms: config.platforms,
    arches: config.arches,
    entrypoint,
    bundle: { url: created.data.bundleUrl, sha256: sha256Hex(zip), size: zip.length },
    createdAt: now.toISOString(),
    ...(options.message !== undefined && { metadata: { message: options.message } }),
  } satisfies Record<string, unknown>);
  const signature = await signer.signManifest(manifest);

  await client.post(`/api/v1/projects/${config.project}/updates/${updateId}/finalize`, {
    manifest,
    signature,
  });
  ctx.log(`✓ published ${updateId} (${manifest.rendererVersion}) to ${config.cloud?.apiUrl}`);

  if (!options.noDeploy) {
    const rollout = options.rollout ?? 100;
    await client.post(`/api/v1/projects/${config.project}/deployments`, {
      updateId,
      channel: options.channel,
      rolloutPercentage: rollout,
    });
    ctx.log(`✓ deployed to ${options.channel} at ${rollout}% rollout`);
  }
  return { updateId };
}

export async function runCloudPromote(
  options: { updateId: string; channel: string; rollout?: number },
  ctx: CliContext,
): Promise<void> {
  const config = await loadConfig(ctx);
  const client = await cloudClient(config, ctx);
  await client.post(`/api/v1/projects/${config.project}/deployments`, {
    updateId: options.updateId,
    channel: options.channel,
    rolloutPercentage: options.rollout ?? 100,
  });
  ctx.log(`✓ promoted ${options.updateId} to ${options.channel} at ${options.rollout ?? 100}%`);
}

export async function runCloudRollout(
  options: { channel: string; percent: number; runtime?: string },
  ctx: CliContext,
): Promise<void> {
  const config = await loadConfig(ctx);
  const client = await cloudClient(config, ctx);
  const runtimeVersion = options.runtime ?? config.runtimeVersion;
  const list = (await client.get(
    `/api/v1/projects/${config.project}/channels/${options.channel}/deployments`,
  )) as { deployments: { id: number; status: string; runtimeVersion: string }[] };
  const active = list.deployments.find(
    (d) => d.status === 'active' && d.runtimeVersion === runtimeVersion,
  );
  if (!active) throw new CliError(`no active deployment for ${options.channel}/${runtimeVersion}`);
  await client.patch(`/api/v1/projects/${config.project}/deployments/${active.id}`, {
    rolloutPercentage: options.percent,
  });
  ctx.log(`✓ ${options.channel}/${runtimeVersion} rollout set to ${options.percent}%`);
}

export async function runCloudRollback(
  options: {
    channel: string;
    to?: string;
    runtime?: string;
    reason?: string;
    expiresHours?: number;
  },
  ctx: CliContext,
): Promise<void> {
  const config = await loadConfig(ctx);
  const client = await cloudClient(config, ctx);
  const runtimeVersion = options.runtime ?? config.runtimeVersion;

  if (options.to === 'embedded') {
    const signer = await createSigner(config, ctx);
    const now = new Date();
    // Scoped + perishable, same as static mode: projectId/channel prevent
    // cross-app/channel replay of a directive signed by a shared key, and
    // expiresAt bounds how long a captured directive stays usable.
    const directive = {
      type: 'rollBackToEmbedded' as const,
      projectId: config.project,
      channel: options.channel,
      ...(options.reason !== undefined && { reason: options.reason }),
      parameters: {
        issuedAt: now.toISOString(),
        expiresAt: resolveExpiry(now, options.expiresHours),
      },
    };
    const signature = await signer.signDirective(directive);
    await client.post(`/api/v1/projects/${config.project}/rollback`, {
      channel: options.channel,
      runtimeVersion,
      directive: { ...directive, signature },
      ...(options.reason !== undefined && { reason: options.reason }),
    });
    ctx.log(
      `✓ ${options.channel}/${runtimeVersion} now serves a signed rollback-to-embedded directive (expires ${directive.parameters.expiresAt})`,
    );
    ctx.log(
      `  directives are one-shot per device and expire — re-issue if the incident outlasts the window`,
    );
    return;
  }

  const result = (await client.post(`/api/v1/projects/${config.project}/rollback`, {
    channel: options.channel,
    runtimeVersion,
    ...(options.to !== undefined && { toUpdateId: options.to }),
    ...(options.reason !== undefined && { reason: options.reason }),
  })) as { updateId: string | null };
  ctx.log(`✓ rolled ${options.channel}/${runtimeVersion} back to ${result.updateId ?? 'embedded'}`);

  // Devices that already accepted the bad update's sequence will refuse the
  // rollback target's older manifest as a downgrade. The server cannot
  // re-sign (it has no private key), so re-sign the same manifest with a
  // fresh sequence and push it as the served envelope.
  if (result.updateId) {
    await refreshEnvelopeAfterRollback(client, config, result.updateId, ctx);
  }
}

async function refreshEnvelopeAfterRollback(
  client: CloudClient,
  config: CliConfig,
  updateId: string,
  ctx: CliContext,
): Promise<void> {
  const signer = await createSigner(config, ctx);
  const stored = (await client.get(
    `/api/v1/projects/${config.project}/updates/${updateId}/envelope`,
  )) as { manifest: unknown };
  const manifest: UpdateManifest = updateManifestSchema.parse(stored.manifest);
  const refreshed: UpdateManifest = {
    ...manifest,
    // Strictly greater than whatever the server stored, even if clocks drift.
    sequence: Math.max(Date.now(), manifest.sequence + 1),
  };
  let signature;
  try {
    signature = await signer.signManifest(refreshed);
  } catch {
    // Key unavailable (no local file / no env seed / Secrets Manager fetch
    // failed) — the rollback itself already succeeded server-side; only the
    // downgrade-protecting re-sign is skipped.
    ctx.log(
      `⚠ signing key unavailable — devices already on the rolled-back-from update will refuse ` +
        `${updateId}'s older manifest as a downgrade. Re-run the rollback where the key is ` +
        `available, or publish a fresh update.`,
    );
    return;
  }
  await client.put(`/api/v1/projects/${config.project}/updates/${updateId}/envelope`, {
    manifest: refreshed,
    signature,
  });
  ctx.log(
    `✓ re-signed ${updateId} with sequence ${refreshed.sequence} — already-updated devices will accept the rollback`,
  );
}

export async function runCloudStatus(
  options: { channel?: string },
  ctx: CliContext,
): Promise<void> {
  const config = await loadConfig(ctx);
  const client = await cloudClient(config, ctx);
  const stats = (await client.get(`/api/v1/projects/${config.project}/stats`)) as {
    activeDevices: number;
    updates: Record<string, unknown>[];
  };
  ctx.log(`project ${config.project} — ${stats.activeDevices} active devices`);
  for (const channel of options.channel ? [options.channel] : config.channels) {
    const list = (await client.get(
      `/api/v1/projects/${config.project}/channels/${channel}/deployments`,
    )) as {
      deployments: {
        runtimeVersion: string;
        updateId: string | null;
        status: string;
        rolloutPercentage: number;
        action: string;
        createdAt: string;
      }[];
    };
    if (list.deployments.length === 0) continue;
    ctx.log(`${channel}`);
    for (const d of list.deployments.slice(0, 5)) {
      ctx.log(
        `  ${d.status === 'active' ? '●' : ' '} ${d.runtimeVersion}: ${d.updateId ?? 'rollback-to-embedded'} ` +
          `(${d.rolloutPercentage}%, ${d.action}, ${d.status}, ${d.createdAt})`,
      );
    }
  }
  for (const stat of stats.updates) {
    ctx.log(
      `  stats ${String(stat['updateId'])}: downloads=${String(stat['downloads'])} promoted=${String(stat['promoted'])} ` +
        `healthOk=${String(stat['healthOk'])} bootFailures=${String(stat['bootFailures'])} rollbacks=${String(stat['rollbacks'])}`,
    );
  }
}
