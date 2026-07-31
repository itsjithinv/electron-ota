import fs from 'node:fs/promises';
import path from 'node:path';

import {
  discardPending,
  type BundleRef,
  type SlotState,
  type UpdateManifest,
} from '@electron-ota/core';

import { bundleDir, updateDir, updateManifestFile, type OtaPaths } from '../paths';
import type { Logger } from '../util/logger';
import { isTransientRenameError, withRetries } from '../util/retry';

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
 *
 * `protectedIds` guards update ids that are live but NOT (or no longer)
 * referenced by slot state: the bundle booted this session (its files are
 * still being served by the protocol handler even after a rollback demotes
 * it) and updates with an in-flight or verified-but-unstaged download.
 */
export async function collectGarbage(
  paths: OtaPaths,
  state: SlotState,
  logger: Logger,
  protectedIds: Iterable<string> = [],
): Promise<string[]> {
  const referenced = referencedUpdateIds(state);
  for (const id of protectedIds) referenced.add(id);
  const deleted: string[] = [];

  for (const entry of await listDir(paths.updatesDir)) {
    if (referenced.has(entry)) continue;
    // fs.rm's own maxRetries does not cover EACCES, which Windows raises while
    // antivirus/indexers (or a renderer that has not fully released the bundle)
    // hold a handle. A failed delete is not fatal — the directory is
    // unreferenced, so the next launch retries it — but it must be logged
    // rather than swallowed, or a leaking store looks like a working one.
    try {
      await withRetries(
        () =>
          fs.rm(path.join(paths.updatesDir, entry), {
            recursive: true,
            force: true,
            maxRetries: 4,
            retryDelay: 100,
          }),
        { isTransient: isTransientRenameError },
      );
      deleted.push(entry);
    } catch (error) {
      logger.warn('could not delete unreferenced update dir; will retry next launch', {
        updateId: entry,
        error: String(error),
      });
    }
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

/**
 * Cheap boot-time integrity check (DESIGN.md §9.1 "re-verify pending bundle"):
 * the update's bundle directory must exist and contain the manifest's
 * entrypoint file. Deliberately NOT a full re-hash — per-file hashes are not
 * part of protocol v1, corruption of other assets is caught by probation, and
 * re-hashing whole bundles on every boot would punish large fleets for
 * nothing.
 */
export async function verifyStoredUpdate(paths: OtaPaths, updateId: string): Promise<boolean> {
  if (!(await storedUpdateExists(paths, updateId))) return false;
  const manifest = await readStoredManifest(paths, updateId);
  const entrypoint = manifest?.entrypoint ?? 'index.html';
  try {
    return (await fs.stat(path.join(bundleDir(paths, updateId), entrypoint))).isFile();
  } catch {
    return false;
  }
}

export interface BootRepairResult {
  state: SlotState;
  /** The bundle that should actually boot after repair. */
  boot: BundleRef;
  /** Updates that failed verification, in the order they were repaired. */
  corrupted: { updateId: string; slot: 'pending' | 'current' }[];
}

/**
 * Boot-time repair: re-verify the bundle planBoot chose and fall back through
 * the slots when it is corrupt (antivirus quarantine, user deletion, bit rot).
 * Corruption is NOT a bad release, so nothing is blacklisted — the next check
 * re-offers the same update (equal sequence is accepted) and it re-stages.
 *
 * - corrupt pending → discard pending, fall back to current
 * - corrupt current → previous if present (verified on the next pass), else
 *   embedded. The corrupt update is moved OUT of `current` because stage()
 *   refuses to re-stage the current update — re-download must stay possible.
 *
 * Corrupt directories are deleted so the store holds no junk and the
 * re-download starts clean. The caller persists the returned state and emits
 * events/reports for each entry in `corrupted`.
 */
export async function repairBootTarget(
  paths: OtaPaths,
  state: SlotState,
  boot: BundleRef,
  logger: Logger,
): Promise<BootRepairResult> {
  const corrupted: BootRepairResult['corrupted'] = [];
  let next = state;
  let target = boot;

  while (target.type === 'update' && !(await verifyStoredUpdate(paths, target.updateId))) {
    const badId = target.updateId;
    logger.error('stored update failed boot-time verification; repairing', { updateId: badId });

    if (next.pending?.updateId === badId) {
      corrupted.push({ updateId: badId, slot: 'pending' });
      next = discardPending(next); // no blacklist: corruption ≠ bad release
    } else if (next.current.type === 'update' && next.current.updateId === badId) {
      corrupted.push({ updateId: badId, slot: 'current' });
      next = { ...next, current: next.previous ?? { type: 'embedded' }, previous: null };
    } else {
      break; // defensive: planBoot only ever boots pending or current
    }

    // Best-effort, but never silent: if the corrupt dir survives (a handle is
    // held, or permissions changed) the next check re-stages the same updateId
    // into a directory that still has junk in it.
    try {
      await withRetries(
        () => fs.rm(updateDir(paths, badId), { recursive: true, force: true }),
        { isTransient: isTransientRenameError },
      );
    } catch (error) {
      logger.warn('could not delete corrupt update dir', {
        updateId: badId,
        error: String(error),
      });
    }
    target = next.current;
  }

  return { state: next, boot: target, corrupted };
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
