import fs from 'node:fs/promises';

import { createInitialSlotState, type BundleRef, type SlotState } from '@electron-ota/core';

import { writeFileAtomic } from '../util/atomic';
import type { Logger } from '../util/logger';

export type StateSource = 'disk' | 'initialized' | 'recovered-corrupt';

export interface LoadedState {
  state: SlotState;
  source: StateSource;
}

export interface StateStoreOptions {
  stateFile: string;
  runtimeVersion: string;
  channel: string;
  logger: Logger;
  now?: () => Date;
}

/**
 * Reads and writes `state.json` — the pointer file that is the single source
 * of truth for which bundle is active. The failure policy is asymmetric on
 * purpose: reads NEVER throw (a corrupt file degrades to the embedded bundle
 * so the app always starts), writes ALWAYS throw (silently losing a slot
 * mutation could promote an unhealthy update).
 */
export class StateStore {
  constructor(private readonly options: StateStoreOptions) {}

  async load(): Promise<LoadedState> {
    const { stateFile, logger } = this.options;
    let raw: string;
    try {
      raw = await fs.readFile(stateFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { state: this.initialState(), source: 'initialized' };
      }
      logger.warn('state.json unreadable; reinitializing from embedded', {
        error: String(error),
      });
      return { state: this.initialState(), source: 'recovered-corrupt' };
    }

    try {
      const migrated = migrateState(JSON.parse(raw));
      const state = validateSlotState(migrated);
      if (!state) throw new Error('state.json failed structural validation');
      return { state, source: 'disk' };
    } catch (error) {
      logger.error('state.json corrupt; falling back to embedded bundle', {
        error: String(error),
      });
      await this.quarantineCorruptFile();
      return { state: this.initialState(), source: 'recovered-corrupt' };
    }
  }

  async save(state: SlotState): Promise<void> {
    await writeFileAtomic(this.options.stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  private initialState(): SlotState {
    return createInitialSlotState({
      runtimeVersion: this.options.runtimeVersion,
      channel: this.options.channel,
    });
  }

  /** Keep the corrupt file for post-mortems instead of destroying evidence. */
  private async quarantineCorruptFile(): Promise<void> {
    const now = this.options.now ?? (() => new Date());
    const suffix = now().toISOString().replace(/[:.]/g, '-');
    try {
      await fs.rename(this.options.stateFile, `${this.options.stateFile}.corrupt-${suffix}`);
    } catch {
      /* best effort — save() will overwrite it anyway */
    }
  }
}

/**
 * Migration stub: schemaVersion 1 is current. Unknown versions throw, which
 * the loader treats as corrupt (→ embedded fallback) rather than guessing.
 */
export function migrateState(raw: unknown): unknown {
  const version = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
  switch (version) {
    case 1:
      return raw;
    default:
      throw new Error(`unsupported state schemaVersion: ${String(version)}`);
  }
}

/** Structural validation without zod — this file is hostile input by definition. */
export function validateSlotState(value: unknown): SlotState | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v['schemaVersion'] !== 1) return null;
  if (typeof v['runtimeVersion'] !== 'string' || typeof v['channel'] !== 'string') return null;

  const current = validateBundleRef(v['current']);
  if (!current) return null;
  const previous = v['previous'] === null ? null : validateBundleRef(v['previous']);
  if (previous === undefined) return null;

  let pending: SlotState['pending'] = null;
  if (v['pending'] !== null && v['pending'] !== undefined) {
    const p = v['pending'] as Record<string, unknown>;
    if (
      typeof p !== 'object' ||
      p === null ||
      typeof p['updateId'] !== 'string' ||
      typeof p['rendererVersion'] !== 'string' ||
      typeof p['bootAttempts'] !== 'number' ||
      !Number.isInteger(p['bootAttempts']) ||
      p['bootAttempts'] < 0
    ) {
      return null;
    }
    pending = {
      updateId: p['updateId'],
      rendererVersion: p['rendererVersion'],
      bootAttempts: p['bootAttempts'],
      lastKnownDeploymentId:
        typeof p['lastKnownDeploymentId'] === 'string' ? p['lastKnownDeploymentId'] : null,
      lastVerifiedAt: typeof p['lastVerifiedAt'] === 'string' ? p['lastVerifiedAt'] : null,
    };
  }

  if (!Array.isArray(v['blacklisted'])) return null;
  const blacklisted: SlotState['blacklisted'] = [];
  for (const entry of v['blacklisted']) {
    const e = entry as Record<string, unknown>;
    if (
      typeof e !== 'object' ||
      e === null ||
      typeof e['updateId'] !== 'string' ||
      typeof e['reason'] !== 'string' ||
      typeof e['createdAt'] !== 'string'
    ) {
      return null;
    }
    blacklisted.push({ updateId: e['updateId'], reason: e['reason'], createdAt: e['createdAt'] });
  }

  // Anti-replay watermarks (optional — absent in state files written before
  // manifests carried sequences/directive timestamps; those must still load).
  let lastAcceptedSequence: number | undefined;
  if (v['lastAcceptedSequence'] !== undefined) {
    const seq = v['lastAcceptedSequence'];
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) return null;
    lastAcceptedSequence = seq;
  }
  let lastDirectiveIssuedAt: string | undefined;
  if (v['lastDirectiveIssuedAt'] !== undefined) {
    if (typeof v['lastDirectiveIssuedAt'] !== 'string') return null;
    lastDirectiveIssuedAt = v['lastDirectiveIssuedAt'];
  }

  return {
    schemaVersion: 1,
    runtimeVersion: v['runtimeVersion'],
    channel: v['channel'],
    current,
    previous: previous ?? null,
    pending,
    blacklisted,
    ...(lastAcceptedSequence !== undefined && { lastAcceptedSequence }),
    ...(lastDirectiveIssuedAt !== undefined && { lastDirectiveIssuedAt }),
  };
}

function validateBundleRef(value: unknown): BundleRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v['type'] === 'embedded') return { type: 'embedded' };
  if (
    v['type'] === 'update' &&
    typeof v['updateId'] === 'string' &&
    typeof v['rendererVersion'] === 'string'
  ) {
    return { type: 'update', updateId: v['updateId'], rendererVersion: v['rendererVersion'] };
  }
  return undefined;
}
