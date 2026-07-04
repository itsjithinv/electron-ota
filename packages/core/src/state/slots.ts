/**
 * Persistent slot state — the pure model behind `state.json`.
 *
 * Bundles are immutable; the only thing that ever changes is which slot
 * (current / pending / previous / embedded) points where. Every function here
 * returns a new state and takes timestamps as arguments, so the entire
 * rollback algorithm is deterministic and unit-testable without a filesystem
 * or a clock.
 */

export type BundleRef =
  { type: 'embedded' } | { type: 'update'; updateId: string; rendererVersion: string };

export interface PendingUpdate {
  updateId: string;
  rendererVersion: string;
  /** Incremented BEFORE the pending bundle is loaded, so crashes are counted. */
  bootAttempts: number;
  /** Deployment that offered this update at stage time — used for stale-pending checks. */
  lastKnownDeploymentId: string | null;
  lastVerifiedAt: string | null;
}

export interface BlacklistEntry {
  updateId: string;
  reason: string;
  createdAt: string;
}

export interface SlotState {
  schemaVersion: 1;
  runtimeVersion: string;
  channel: string;
  current: BundleRef;
  previous: BundleRef | null;
  pending: PendingUpdate | null;
  blacklisted: BlacklistEntry[];
  /**
   * Highest manifest sequence this device has accepted. Manifests with a
   * lower sequence are replays/downgrades and must be rejected at check time.
   * Absent on states written before sequences existed.
   */
  lastAcceptedSequence?: number;
  /**
   * `issuedAt` of the last rollBackToEmbedded directive this device applied.
   * A directive at or before this instant has already been obeyed once and
   * must never be obeyed again.
   */
  lastDirectiveIssuedAt?: string;
}

export class SlotTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlotTransitionError';
  }
}

export function createInitialSlotState(options: {
  runtimeVersion: string;
  channel: string;
}): SlotState {
  return {
    schemaVersion: 1,
    runtimeVersion: options.runtimeVersion,
    channel: options.channel,
    current: { type: 'embedded' },
    previous: null,
    pending: null,
    blacklisted: [],
  };
}

export function isBlacklisted(state: SlotState, updateId: string): boolean {
  return state.blacklisted.some((entry) => entry.updateId === updateId);
}

export function stage(
  state: SlotState,
  update: {
    updateId: string;
    rendererVersion: string;
    deploymentId?: string;
    verifiedAt: string;
  },
): SlotState {
  if (isBlacklisted(state, update.updateId)) {
    throw new SlotTransitionError(`refusing to stage blacklisted update ${update.updateId}`);
  }
  if (state.current.type === 'update' && state.current.updateId === update.updateId) {
    throw new SlotTransitionError(`update ${update.updateId} is already current`);
  }
  // Restaging over an existing pending update is allowed: a newer update
  // simply replaces the not-yet-activated one. Restaging the SAME update,
  // however, must not reset its crash counter — otherwise a device that
  // re-downloads the offer between failed boots crash-loops forever.
  const bootAttempts =
    state.pending?.updateId === update.updateId ? state.pending.bootAttempts : 0;
  return {
    ...state,
    pending: {
      updateId: update.updateId,
      rendererVersion: update.rendererVersion,
      bootAttempts,
      lastKnownDeploymentId: update.deploymentId ?? null,
      lastVerifiedAt: update.verifiedAt,
    },
  };
}

/** Must be persisted BEFORE any pending code is loaded — this is the crash counter. */
export function beginProbation(state: SlotState): SlotState {
  if (!state.pending) {
    throw new SlotTransitionError('cannot begin probation without a pending update');
  }
  return {
    ...state,
    pending: { ...state.pending, bootAttempts: state.pending.bootAttempts + 1 },
  };
}

/** Called only after a positive health signal from the pending bundle. */
export function promote(state: SlotState): SlotState {
  if (!state.pending) {
    throw new SlotTransitionError('cannot promote without a pending update');
  }
  return {
    ...state,
    previous: state.current,
    current: {
      type: 'update',
      updateId: state.pending.updateId,
      rendererVersion: state.pending.rendererVersion,
    },
    pending: null,
  };
}

/**
 * The blacklist only needs to cover updates a server might still offer; an
 * entry from dozens of releases ago will never be offered again. Capping the
 * list keeps state.json from growing (and its atomic rewrite from slowing)
 * over years of occasional bad deploys.
 */
export const MAX_BLACKLIST_ENTRIES = 50;

export function blacklist(
  state: SlotState,
  entry: { updateId: string; reason: string; createdAt: string },
): SlotState {
  if (isBlacklisted(state, entry.updateId)) return state;
  const entries = [...state.blacklisted, entry];
  // Entries are appended in the order they happen, so the front is the oldest.
  const blacklisted =
    entries.length > MAX_BLACKLIST_ENTRIES ? entries.slice(-MAX_BLACKLIST_ENTRIES) : entries;
  return { ...state, blacklisted };
}

export function discardPending(
  state: SlotState,
  options?: { blacklist?: { reason: string; createdAt: string } },
): SlotState {
  if (!state.pending) {
    throw new SlotTransitionError('no pending update to discard');
  }
  let next: SlotState = { ...state, pending: null };
  if (options?.blacklist) {
    next = blacklist(next, {
      updateId: state.pending.updateId,
      reason: options.blacklist.reason,
      createdAt: options.blacklist.createdAt,
    });
  }
  return next;
}

export function rollbackToPrevious(
  state: SlotState,
  options: { reason: string; timestamp: string },
): SlotState {
  if (!state.previous) {
    throw new SlotTransitionError('no previous bundle to roll back to');
  }
  let next: SlotState = {
    ...state,
    current: state.previous,
    previous: null,
    pending: null,
  };
  if (state.current.type === 'update') {
    next = blacklist(next, {
      updateId: state.current.updateId,
      reason: options.reason,
      createdAt: options.timestamp,
    });
  }
  return next;
}

export function rollbackToEmbedded(
  state: SlotState,
  options: { reason: string; timestamp: string; blacklistCurrent?: boolean },
): SlotState {
  let next: SlotState = {
    ...state,
    current: { type: 'embedded' },
    previous: state.current.type === 'update' ? state.current : null,
    pending: null,
  };
  if (options.blacklistCurrent && state.current.type === 'update') {
    next = blacklist(next, {
      updateId: state.current.updateId,
      reason: options.reason,
      createdAt: options.timestamp,
    });
  }
  return next;
}

/** Record the highest accepted manifest sequence (monotonic — never moves backwards). */
export function recordAcceptedSequence(state: SlotState, sequence: number): SlotState {
  if (state.lastAcceptedSequence !== undefined && sequence <= state.lastAcceptedSequence) {
    return state;
  }
  return { ...state, lastAcceptedSequence: sequence };
}

/** Record that a rollback directive was applied, so it can never be replayed. */
export function recordDirectiveApplied(state: SlotState, issuedAt: string): SlotState {
  if (
    state.lastDirectiveIssuedAt !== undefined &&
    Date.parse(issuedAt) <= Date.parse(state.lastDirectiveIssuedAt)
  ) {
    return state;
  }
  return { ...state, lastDirectiveIssuedAt: issuedAt };
}

/**
 * Stale-pending protection: after a developer rolls a channel back, a device
 * that already staged the bad update must not activate it. Given the update
 * ids currently active for the channel (from the latest successful check),
 * decide whether the pending update is stale. Offline policy is decided by
 * the caller — `null` means "no fresh information", in which case the pending
 * update is NOT considered stale (it was active at the last successful check,
 * recorded via lastKnownDeploymentId/lastVerifiedAt).
 */
export function isPendingStale(
  state: SlotState,
  activeUpdateIds: readonly string[] | null,
): boolean {
  if (!state.pending || activeUpdateIds === null) return false;
  return !activeUpdateIds.includes(state.pending.updateId);
}

export interface BootPlan {
  state: SlotState;
  /** The bundle the app must load now. */
  boot: BundleRef;
  /** True when booting a pending update under watchdog. */
  probation: boolean;
  /** Set when a pending update was abandoned during planning. */
  discardedPending?: { updateId: string; reason: string };
}

/**
 * The launch-time decision procedure (DESIGN.md §9.1). Callers persist
 * `plan.state` BEFORE loading `plan.boot` — that ordering is what makes
 * crash-loop detection survive hard crashes and power loss.
 */
export function planBoot(
  state: SlotState,
  options: { maxBootAttempts: number; timestamp: string },
): BootPlan {
  if (!state.pending) {
    return { state, boot: state.current, probation: false };
  }

  if (state.pending.bootAttempts >= options.maxBootAttempts) {
    const failedId = state.pending.updateId;
    const next = discardPending(state, {
      blacklist: { reason: 'boot-failed', createdAt: options.timestamp },
    });
    return {
      state: next,
      boot: next.current,
      probation: false,
      discardedPending: { updateId: failedId, reason: 'boot-failed' },
    };
  }

  const next = beginProbation(state);
  const pending = next.pending as PendingUpdate;
  return {
    state: next,
    boot: { type: 'update', updateId: pending.updateId, rendererVersion: pending.rendererVersion },
    probation: true,
  };
}
