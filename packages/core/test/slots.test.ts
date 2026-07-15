import { describe, expect, it } from 'vitest';

import {
  SlotTransitionError,
  blacklist,
  createInitialSlotState,
  discardPending,
  isBlacklisted,
  isPendingStale,
  planBoot,
  promote,
  recordAcceptedSequence,
  recordDirectiveApplied,
  rollbackToEmbedded,
  rollbackToPrevious,
  stage,
  type SlotState,
} from '../src/state/slots';

const T0 = '2026-07-04T10:00:00.000Z';
const T1 = '2026-07-04T11:00:00.000Z';

function fresh(): SlotState {
  return createInitialSlotState({ runtimeVersion: 'runtime-7', channel: 'production' });
}

function staged(state = fresh()): SlotState {
  return stage(state, {
    updateId: 'update_123',
    rendererVersion: '3.4.2-ui.9',
    deploymentId: 'dep_456',
    verifiedAt: T0,
  });
}

describe('stage', () => {
  it('records a pending update with zero boot attempts and provenance', () => {
    const state = staged();
    expect(state.pending).toEqual({
      updateId: 'update_123',
      rendererVersion: '3.4.2-ui.9',
      bootAttempts: 0,
      lastKnownDeploymentId: 'dep_456',
      lastVerifiedAt: T0,
    });
    expect(state.current).toEqual({ type: 'embedded' });
  });

  it('refuses to stage a blacklisted update, even if the server offers it again', () => {
    const state = blacklist(fresh(), {
      updateId: 'update_bad',
      reason: 'boot-failed',
      createdAt: T0,
    });
    expect(() =>
      stage(state, { updateId: 'update_bad', rendererVersion: 'x', verifiedAt: T0 }),
    ).toThrow(SlotTransitionError);
  });

  it('refuses to stage the already-current update', () => {
    const state = promote(staged());
    expect(() =>
      stage(state, { updateId: 'update_123', rendererVersion: 'x', verifiedAt: T0 }),
    ).toThrow(SlotTransitionError);
  });

  it('replaces an existing pending update (newer supersedes not-yet-activated)', () => {
    const state = stage(staged(), {
      updateId: 'update_124',
      rendererVersion: 'v10',
      verifiedAt: T1,
    });
    expect(state.pending?.updateId).toBe('update_124');
    expect(state.pending?.bootAttempts).toBe(0);
  });

  it('restaging the SAME pending update preserves its crash counter', () => {
    let state = staged();
    state = { ...state, pending: { ...state.pending!, bootAttempts: 1 } };
    const restaged = stage(state, {
      updateId: 'update_123',
      rendererVersion: '3.4.2-ui.9',
      deploymentId: 'dep_457',
      verifiedAt: T1,
    });
    expect(restaged.pending?.bootAttempts).toBe(1);
  });
});

describe('promote', () => {
  it('moves pending → current and current → previous', () => {
    const state = promote(staged());
    expect(state.current).toEqual({
      type: 'update',
      updateId: 'update_123',
      rendererVersion: '3.4.2-ui.9',
    });
    expect(state.previous).toEqual({ type: 'embedded' });
    expect(state.pending).toBeNull();
  });

  it('requires a pending update', () => {
    expect(() => promote(fresh())).toThrow(SlotTransitionError);
  });
});

describe('planBoot — the launch-time rollback algorithm', () => {
  it('boots current with no pending update', () => {
    const plan = planBoot(fresh(), { maxBootAttempts: 2, timestamp: T0 });
    expect(plan).toEqual({ state: fresh(), boot: { type: 'embedded' }, probation: false });
  });

  it('boots pending in probation and increments the crash counter FIRST', () => {
    const plan = planBoot(staged(), { maxBootAttempts: 2, timestamp: T0 });
    expect(plan.probation).toBe(true);
    expect(plan.boot).toEqual({
      type: 'update',
      updateId: 'update_123',
      rendererVersion: '3.4.2-ui.9',
    });
    // The persisted state already counts this attempt — a hard crash leaves evidence.
    expect(plan.state.pending?.bootAttempts).toBe(1);
  });

  it('crash loop: after max attempts, discards, blacklists, and boots the fallback', () => {
    // Simulate: stage → boot (crash) → boot (crash) → boot.
    let state = staged();
    const first = planBoot(state, { maxBootAttempts: 2, timestamp: T0 });
    state = first.state; // crashed before markHealthy
    const second = planBoot(state, { maxBootAttempts: 2, timestamp: T0 });
    state = second.state; // crashed again
    const third = planBoot(state, { maxBootAttempts: 2, timestamp: T1 });

    expect(third.probation).toBe(false);
    expect(third.boot).toEqual({ type: 'embedded' });
    expect(third.discardedPending).toEqual({ updateId: 'update_123', reason: 'boot-failed' });
    expect(third.state.pending).toBeNull();
    expect(isBlacklisted(third.state, 'update_123')).toBe(true);
    // And the blacklisted id can never be staged again.
    expect(() =>
      stage(third.state, { updateId: 'update_123', rendererVersion: 'x', verifiedAt: T1 }),
    ).toThrow(SlotTransitionError);
  });

  it('a healthy boot promotes and a later update goes through the same gate', () => {
    const probation = planBoot(staged(), { maxBootAttempts: 2, timestamp: T0 });
    const promoted = promote(probation.state); // markHealthy() fired
    expect(promoted.current).toMatchObject({ updateId: 'update_123' });

    const next = stage(promoted, {
      updateId: 'update_124',
      rendererVersion: 'v10',
      verifiedAt: T1,
    });
    const plan = planBoot(next, { maxBootAttempts: 2, timestamp: T1 });
    expect(plan.boot).toMatchObject({ updateId: 'update_124' });
    expect(plan.probation).toBe(true);
  });
});

describe('manual rollback', () => {
  it('rollbackToPrevious swaps in previous and blacklists the demoted update', () => {
    const state = promote(staged()); // current=update_123, previous=embedded
    const rolled = rollbackToPrevious(state, { reason: 'manual-rollback', timestamp: T1 });
    expect(rolled.current).toEqual({ type: 'embedded' });
    expect(rolled.previous).toBeNull();
    expect(isBlacklisted(rolled, 'update_123')).toBe(true);
  });

  it('rollbackToPrevious requires a previous bundle', () => {
    expect(() => rollbackToPrevious(fresh(), { reason: 'x', timestamp: T0 })).toThrow(
      SlotTransitionError,
    );
  });

  it('rollbackToEmbedded always works and keeps the demoted update as previous', () => {
    const state = promote(staged());
    const rolled = rollbackToEmbedded(state, { reason: 'directive', timestamp: T1 });
    expect(rolled.current).toEqual({ type: 'embedded' });
    expect(rolled.previous).toMatchObject({ updateId: 'update_123' });
    expect(isBlacklisted(rolled, 'update_123')).toBe(false);
  });

  it('rollbackToEmbedded can blacklist when the rollback is punitive', () => {
    const state = promote(staged());
    const rolled = rollbackToEmbedded(state, {
      reason: 'bad-deploy',
      timestamp: T1,
      blacklistCurrent: true,
    });
    expect(isBlacklisted(rolled, 'update_123')).toBe(true);
  });

  it('rollbacks clear any pending update', () => {
    const state = stage(promote(staged()), {
      updateId: 'update_124',
      rendererVersion: 'v10',
      verifiedAt: T1,
    });
    expect(rollbackToPrevious(state, { reason: 'x', timestamp: T1 }).pending).toBeNull();
    expect(rollbackToEmbedded(state, { reason: 'x', timestamp: T1 }).pending).toBeNull();
  });
});

describe('discardPending + stale-pending protection', () => {
  it('discards without blacklisting by default (stale ≠ broken)', () => {
    const state = discardPending(staged());
    expect(state.pending).toBeNull();
    expect(state.blacklisted).toEqual([]);
  });

  it('optionally blacklists on discard', () => {
    const state = discardPending(staged(), {
      blacklist: { reason: 'verify-failed-at-boot', createdAt: T0 },
    });
    expect(isBlacklisted(state, 'update_123')).toBe(true);
  });

  it('throws when nothing is pending', () => {
    expect(() => discardPending(fresh())).toThrow(SlotTransitionError);
  });

  it('detects a stale pending after a developer rollback', () => {
    const state = staged();
    // Channel now serves update_122 again — the staged update_123 was rolled back.
    expect(isPendingStale(state, ['update_122'])).toBe(true);
    // Still active → not stale.
    expect(isPendingStale(state, ['update_123'])).toBe(false);
    // Offline (no fresh info) → not stale; it was active at the last successful check.
    expect(isPendingStale(state, null)).toBe(false);
    // Nothing pending → nothing to be stale.
    expect(isPendingStale(fresh(), ['update_122'])).toBe(false);
  });
});

describe('blacklist', () => {
  it('is idempotent', () => {
    const entry = { updateId: 'u', reason: 'r', createdAt: T0 };
    const once = blacklist(fresh(), entry);
    expect(blacklist(once, entry).blacklisted).toHaveLength(1);
  });
});

describe('replay-protection bookkeeping', () => {
  it('recordAcceptedSequence is monotonic', () => {
    let state = fresh();
    state = recordAcceptedSequence(state, 100);
    expect(state.lastAcceptedSequence).toBe(100);
    state = recordAcceptedSequence(state, 50);
    expect(state.lastAcceptedSequence).toBe(100);
    state = recordAcceptedSequence(state, 100);
    expect(state.lastAcceptedSequence).toBe(100);
    state = recordAcceptedSequence(state, 101);
    expect(state.lastAcceptedSequence).toBe(101);
  });

  it('recordDirectiveApplied never moves backwards', () => {
    let state = fresh();
    state = recordDirectiveApplied(state, T1);
    expect(state.lastDirectiveIssuedAt).toBe(T1);
    state = recordDirectiveApplied(state, T0);
    expect(state.lastDirectiveIssuedAt).toBe(T1);
  });
});

describe('blacklist cap', () => {
  it('keeps only the most recent MAX_BLACKLIST_ENTRIES entries', () => {
    let state = fresh();
    for (let i = 0; i < 60; i++) {
      state = blacklist(state, { updateId: `update_${i}`, reason: 'boot-failed', createdAt: T0 });
    }
    expect(state.blacklisted).toHaveLength(50);
    // Oldest were dropped, newest kept.
    expect(isBlacklisted(state, 'update_0')).toBe(false);
    expect(isBlacklisted(state, 'update_9')).toBe(false);
    expect(isBlacklisted(state, 'update_10')).toBe(true);
    expect(isBlacklisted(state, 'update_59')).toBe(true);
  });
});
