import path from 'node:path';

import {
  sha256Hex,
  signManifest,
  signRollbackDirective,
  updateManifestSchema,
  type UpdateManifest,
} from '@electron-ota/core';

import { CloudClient, loadCloudToken, saveCloudToken } from '../cloud';
import { loadConfig, type CliConfig } from '../config';
import { CliError, type CliContext } from '../context';
import { loadPrivateKey } from '../keys';
import { warnOnSuspiciousRuntime } from '../runtime-warning';
import { generateUpdateId } from '../util';
import { createDeterministicZip } from '../zip';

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
  const signingKey = await loadPrivateKey(config, ctx);

  // The signing key must be registered or finalize will refuse — keep it fresh.
  await client.post(`/api/v1/projects/${config.project}/keys`, {
    keyId: config.keys.keyId,
    publicKey: config.keys.publicKey,
  });

  const rendererDir = path.resolve(ctx.cwd, options.dir ?? config.renderer.dir);
  const entrypoint = options.entrypoint ?? config.renderer.entrypoint;
  const runtimeVersions = (
    Array.isArray(options.runtime)
      ? options.runtime
      : (options.runtime ?? config.runtimeVersion).split(',')
  )
    .map((r) => r.trim())
    .filter(Boolean) as [string, ...string[]];

  await warnOnSuspiciousRuntime(ctx, runtimeVersions);

  const { zip, files } = await createDeterministicZip(rendererDir);
  if (!files.includes(entrypoint)) {
    throw new CliError(`entrypoint "${entrypoint}" not found in ${rendererDir}`);
  }
  const now = new Date();
  const updateId = generateUpdateId(now);

  const created = (await client.post(`/api/v1/projects/${config.project}/updates`, {
    updateId,
    sha256: sha256Hex(zip),
    size: zip.length,
  })) as { bundleUrl: string };

  await client.putRaw(`/api/v1/projects/${config.project}/updates/${updateId}/bundle`, zip);

  const manifest: UpdateManifest = updateManifestSchema.parse({
    protocolVersion: 1,
    updateId,
    rendererVersion: options.rendererVersion ?? `0.0.0-ota.${now.getTime().toString(36)}`,
    runtimeCompatibility: {
      runtimeVersions,
      ...(options.appVersionRange !== undefined && { appVersionRange: options.appVersionRange }),
    },
    channel: options.channel,
    platforms: config.platforms,
    arches: config.arches,
    entrypoint,
    bundle: { url: created.bundleUrl, sha256: sha256Hex(zip), size: zip.length },
    createdAt: now.toISOString(),
    ...(options.message !== undefined && { metadata: { message: options.message } }),
  } satisfies Record<string, unknown>);
  const signature = signManifest(manifest, signingKey);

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
  options: { channel: string; to?: string; runtime?: string; reason?: string },
  ctx: CliContext,
): Promise<void> {
  const config = await loadConfig(ctx);
  const client = await cloudClient(config, ctx);
  const runtimeVersion = options.runtime ?? config.runtimeVersion;

  if (options.to === 'embedded') {
    const signingKey = await loadPrivateKey(config, ctx);
    const directive = {
      type: 'rollBackToEmbedded' as const,
      ...(options.reason !== undefined && { reason: options.reason }),
      parameters: { issuedAt: new Date().toISOString() },
    };
    const signature = signRollbackDirective(directive, signingKey);
    await client.post(`/api/v1/projects/${config.project}/rollback`, {
      channel: options.channel,
      runtimeVersion,
      directive: { ...directive, signature },
      ...(options.reason !== undefined && { reason: options.reason }),
    });
    ctx.log(
      `✓ ${options.channel}/${runtimeVersion} now serves a signed rollback-to-embedded directive`,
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
