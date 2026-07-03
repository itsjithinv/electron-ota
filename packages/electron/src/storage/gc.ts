import fs from 'node:fs/promises';
import path from 'node:path';

import type { SlotState, UpdateManifest } from '@electron-ota/core';

import { updateDir, updateManifestFile, type OtaPaths } from '../paths';
import type { Logger } from '../util/logger';

function referencedUpdateIds(state: SlotState): Set<string> {
  const ids = new Set<string>();
  if (state.current.type === 'update') ids.add(state.current.updateId);
  if (state.previous?.type === 'update') ids.add(state.previous.updateId);
  if (state.pending) ids.add(state.pending.updateId);
  return ids;
}

/**
 * Deletes update directories (and orphaned downloads) not referenced by any
 * slot. Runs only after the boot plan has been persisted, so a directory is
 * never removed while a slot still points at it.
 */
export async function collectGarbage(
  paths: OtaPaths,
  state: SlotState,
  logger: Logger,
): Promise<string[]> {
  const referenced = referencedUpdateIds(state);
  const deleted: string[] = [];

  for (const entry of await listDir(paths.updatesDir)) {
    if (referenced.has(entry)) continue;
    // fs.rm retries transient Windows EBUSY/EPERM (antivirus) internally.
    await fs.rm(path.join(paths.updatesDir, entry), {
      recursive: true,
      force: true,
      maxRetries: 4,
      retryDelay: 100,
    });
    deleted.push(entry);
  }

  for (const entry of await listDir(paths.downloadsDir)) {
    const updateId = entry.replace(/\.zip(\.partial)?$/, '');
    // A pending/current download for a referenced update is kept; anything
    // else is a leftover from an abandoned session.
    if (referenced.has(updateId)) continue;
    await fs.rm(path.join(paths.downloadsDir, entry), {
      force: true,
      maxRetries: 4,
      retryDelay: 100,
    });
  }

  if (deleted.length > 0) logger.info('garbage-collected update dirs', { deleted });
  return deleted;
}

/**
 * After a binary update changes the shell's runtimeVersion, stored updates
 * built for the old runtime must not survive: the new binary's embedded
 * bundle is by definition current for the new runtime. Slots pointing at
 * incompatible updates are reset; compatible ones (per their stored manifest)
 * are kept. Returns the adjusted state; the caller persists it, then GC
 * removes the newly unreferenced directories.
 */
export async function purgeIncompatibleUpdates(
  paths: OtaPaths,
  state: SlotState,
  runtimeVersion: string,
  logger: Logger,
): Promise<SlotState> {
  if (state.runtimeVersion === runtimeVersion) return state;
  logger.info('runtime version changed; purging incompatible updates', {
    from: state.runtimeVersion,
    to: runtimeVersion,
  });

  const compatible = async (updateId: string): Promise<boolean> => {
    const manifest = await readStoredManifest(paths, updateId);
    return manifest?.runtimeCompatibility.runtimeVersions.includes(runtimeVersion) ?? false;
  };

  let next: SlotState = { ...state, runtimeVersion };
  if (next.current.type === 'update' && !(await compatible(next.current.updateId))) {
    next = { ...next, current: { type: 'embedded' } };
  }
  if (next.previous?.type === 'update' && !(await compatible(next.previous.updateId))) {
    next = { ...next, previous: null };
  }
  if (next.pending && !(await compatible(next.pending.updateId))) {
    next = { ...next, pending: null };
  }
  return next;
}

/** Reads the signed envelope persisted next to each stored update. */
export async function readStoredManifest(
  paths: OtaPaths,
  updateId: string,
): Promise<UpdateManifest | null> {
  try {
    const raw = JSON.parse(await fs.readFile(updateManifestFile(paths, updateId), 'utf8')) as {
      manifest?: UpdateManifest;
    };
    return raw.manifest ?? null;
  } catch {
    return null;
  }
}

export async function storedUpdateExists(paths: OtaPaths, updateId: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(updateDir(paths, updateId), 'bundle'));
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
