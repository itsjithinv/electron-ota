import fs from 'node:fs/promises';
import path from 'node:path';

import type { Arch, Platform, SignatureEnvelope, UpdateManifest } from '@electron-ota/core';

import { CliError } from './context';
import { writeFileAtomic } from './util';

/**
 * The static update tree (docs/protocol.md §7) plus `index.json`, a
 * CLI-maintained registry of published updates and per-channel history that
 * lets promote/rollback/status work with no server. Devices never read
 * index.json — only the channel manifest.json files and /u/ artifacts.
 */

export interface SignedEnvelope {
  manifest: UpdateManifest;
  signature: SignatureEnvelope;
}

export interface ChannelRuntimeState {
  active: { type: 'update'; updateId: string } | { type: 'rollback-to-embedded' };
  history: { action: string; updateId?: string; reason?: string; at: string }[];
}

export interface TreeIndex {
  updates: Record<
    string,
    {
      rendererVersion: string;
      channel: string;
      runtimeVersions: string[];
      sha256: string;
      size: number;
      createdAt: string;
      message?: string;
      /**
       * keyId the update was signed with — lets publish warn when the active
       * key has never shipped before (fresh rotation). Absent on updates
       * published before this field existed: treated as unknown.
       */
      keyId?: string;
    }
  >;
  channels: Record<string, { runtimes: Record<string, ChannelRuntimeState> }>;
}

const EMPTY_INDEX: TreeIndex = { updates: {}, channels: {} };

export function channelManifestPath(
  root: string,
  channel: string,
  platform: string,
  arch: string,
  runtimeVersion: string,
): string {
  return path.join(root, channel, platform, arch, runtimeVersion, 'manifest.json');
}

export async function writePublishedUpdate(
  root: string,
  envelope: SignedEnvelope,
  zip: Buffer,
): Promise<void> {
  const dir = path.join(root, 'u', envelope.manifest.updateId);
  await fs.mkdir(dir, { recursive: true });
  await writeFileAtomic(path.join(dir, 'bundle.zip'), zip);
  await writeFileAtomic(path.join(dir, 'manifest.json'), `${JSON.stringify(envelope, null, 2)}\n`);
}

export async function readPublishedUpdate(root: string, updateId: string): Promise<SignedEnvelope> {
  try {
    const raw = await fs.readFile(path.join(root, 'u', updateId, 'manifest.json'), 'utf8');
    return JSON.parse(raw) as SignedEnvelope;
  } catch {
    throw new CliError(`update ${updateId} not found in static tree ${root}`);
  }
}

/**
 * Points every (platform, arch) × runtimeVersion channel manifest at the
 * given check response. Each file is swapped atomically — a device checking
 * mid-publish sees either the old response or the new one, never a torn file.
 */
export async function writeChannelPointers(
  root: string,
  target: {
    channel: string;
    platforms: readonly Platform[];
    arches: readonly Arch[];
    runtimeVersions: readonly string[];
  },
  checkResponse: unknown,
): Promise<number> {
  const body = `${JSON.stringify(checkResponse, null, 2)}\n`;
  let written = 0;
  for (const runtimeVersion of target.runtimeVersions) {
    for (const platform of target.platforms) {
      for (const arch of target.arches) {
        await writeFileAtomic(
          channelManifestPath(root, target.channel, platform, arch, runtimeVersion),
          body,
        );
        written += 1;
      }
    }
  }
  return written;
}

export async function readIndex(root: string): Promise<TreeIndex> {
  try {
    const raw = await fs.readFile(path.join(root, 'index.json'), 'utf8');
    return JSON.parse(raw) as TreeIndex;
  } catch {
    return structuredClone(EMPTY_INDEX);
  }
}

export async function writeIndex(root: string, index: TreeIndex): Promise<void> {
  await fs.mkdir(root, { recursive: true });
  await writeFileAtomic(path.join(root, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
}

export function channelRuntimeState(
  index: TreeIndex,
  channel: string,
  runtimeVersion: string,
): ChannelRuntimeState | null {
  return index.channels[channel]?.runtimes[runtimeVersion] ?? null;
}

export function recordDeployment(
  index: TreeIndex,
  options: {
    channel: string;
    runtimeVersions: readonly string[];
    action: 'publish' | 'promote' | 'rollback' | 'rollback-to-embedded';
    updateId?: string;
    reason?: string;
    at: string;
  },
): void {
  for (const runtimeVersion of options.runtimeVersions) {
    const channel = (index.channels[options.channel] ??= { runtimes: {} });
    const state = (channel.runtimes[runtimeVersion] ??= {
      active: { type: 'rollback-to-embedded' },
      history: [],
    });
    state.active =
      options.action === 'rollback-to-embedded'
        ? { type: 'rollback-to-embedded' }
        : { type: 'update', updateId: options.updateId as string };
    state.history.push({
      action: options.action,
      ...(options.updateId !== undefined && { updateId: options.updateId }),
      ...(options.reason !== undefined && { reason: options.reason }),
      at: options.at,
    });
  }
}
