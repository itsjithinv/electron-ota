import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { silentLogger } from '../src/util/logger';
import { StateStore, migrateState, validateSlotState } from '../src/storage/state-store';
import { tmpdir } from './helpers';

async function makeStore(dir: string): Promise<StateStore> {
  return new StateStore({
    stateFile: path.join(dir, 'state.json'),
    runtimeVersion: 'runtime-7',
    channel: 'production',
    logger: silentLogger,
  });
}

const validState = {
  schemaVersion: 1,
  runtimeVersion: 'runtime-7',
  channel: 'production',
  current: { type: 'update', updateId: 'update_122', rendererVersion: '1.0.0' },
  previous: { type: 'embedded' },
  pending: {
    updateId: 'update_123',
    rendererVersion: '1.0.1',
    bootAttempts: 1,
    lastKnownDeploymentId: null,
    lastVerifiedAt: '2026-07-04T10:00:00.000Z',
  },
  blacklisted: [
    { updateId: 'update_bad', reason: 'boot-failed', createdAt: '2026-07-04T09:00:00.000Z' },
  ],
};

describe('StateStore', () => {
  it('initializes from embedded when state.json is missing', async () => {
    const dir = await tmpdir();
    const store = await makeStore(dir);
    const { state, source } = await store.load();
    expect(source).toBe('initialized');
    expect(state.current).toEqual({ type: 'embedded' });
    expect(state.runtimeVersion).toBe('runtime-7');
  });

  it('round-trips save → load', async () => {
    const dir = await tmpdir();
    const store = await makeStore(dir);
    await store.save(validState as never);
    const { state, source } = await store.load();
    expect(source).toBe('disk');
    expect(state).toEqual(validState);
  });

  it('quarantines corrupt JSON and falls back to embedded', async () => {
    const dir = await tmpdir();
    const stateFile = path.join(dir, 'state.json');
    await fs.writeFile(stateFile, '{ not json !!!');
    const store = await makeStore(dir);
    const { state, source } = await store.load();
    expect(source).toBe('recovered-corrupt');
    expect(state.current).toEqual({ type: 'embedded' });
    const files = await fs.readdir(dir);
    expect(files.some((f) => f.startsWith('state.json.corrupt-'))).toBe(true);
  });

  it('treats structurally invalid state as corrupt', async () => {
    const dir = await tmpdir();
    await fs.writeFile(
      path.join(dir, 'state.json'),
      JSON.stringify({ schemaVersion: 1, runtimeVersion: 'runtime-7' }),
    );
    const store = await makeStore(dir);
    const { source } = await store.load();
    expect(source).toBe('recovered-corrupt');
  });

  it('treats unknown schemaVersion as corrupt (migration stub fails closed)', async () => {
    const dir = await tmpdir();
    await fs.writeFile(
      path.join(dir, 'state.json'),
      JSON.stringify({ ...validState, schemaVersion: 99 }),
    );
    const store = await makeStore(dir);
    const { source } = await store.load();
    expect(source).toBe('recovered-corrupt');
  });
});

describe('migrateState', () => {
  it('passes schemaVersion 1 through', () => {
    expect(migrateState({ schemaVersion: 1 })).toEqual({ schemaVersion: 1 });
  });
  it('throws on unknown versions', () => {
    expect(() => migrateState({ schemaVersion: 2 })).toThrow();
    expect(() => migrateState(null)).toThrow();
  });
});

describe('validateSlotState', () => {
  it('accepts a complete valid state', () => {
    expect(validateSlotState(validState)).toEqual(validState);
  });

  it('rejects hostile shapes', () => {
    expect(validateSlotState(null)).toBeNull();
    expect(validateSlotState('string')).toBeNull();
    expect(validateSlotState({ ...validState, current: { type: 'mystery' } })).toBeNull();
    expect(validateSlotState({ ...validState, blacklisted: 'nope' })).toBeNull();
    expect(
      validateSlotState({
        ...validState,
        pending: { updateId: 'x', rendererVersion: 'y', bootAttempts: -1 },
      }),
    ).toBeNull();
    expect(
      validateSlotState({
        ...validState,
        pending: { updateId: 'x', rendererVersion: 'y', bootAttempts: 1.5 },
      }),
    ).toBeNull();
  });

  it('round-trips the anti-replay watermarks', async () => {
    const dir = await tmpdir();
    const store = await makeStore(dir);
    const withWatermarks = {
      ...validState,
      lastAcceptedSequence: 42,
      lastDirectiveIssuedAt: '2026-07-04T11:00:00.000Z',
    };
    await store.save(withWatermarks as never);
    const { state, source } = await store.load();
    expect(source).toBe('disk');
    expect(state.lastAcceptedSequence).toBe(42);
    expect(state.lastDirectiveIssuedAt).toBe('2026-07-04T11:00:00.000Z');
  });

  it('accepts states without watermarks (pre-sequence state.json files)', () => {
    const state = validateSlotState(validState);
    expect(state).toEqual(validState);
    expect(state).not.toHaveProperty('lastAcceptedSequence');
    expect(state).not.toHaveProperty('lastDirectiveIssuedAt');
  });

  it('rejects malformed watermarks', () => {
    expect(validateSlotState({ ...validState, lastAcceptedSequence: -1 })).toBeNull();
    expect(validateSlotState({ ...validState, lastAcceptedSequence: 1.5 })).toBeNull();
    expect(validateSlotState({ ...validState, lastAcceptedSequence: 'high' })).toBeNull();
    expect(validateSlotState({ ...validState, lastDirectiveIssuedAt: 12345 })).toBeNull();
  });

  it('normalizes optional pending provenance fields', () => {
    const state = validateSlotState({
      ...validState,
      pending: { updateId: 'x', rendererVersion: 'y', bootAttempts: 0 },
    });
    expect(state?.pending).toEqual({
      updateId: 'x',
      rendererVersion: 'y',
      bootAttempts: 0,
      lastKnownDeploymentId: null,
      lastVerifiedAt: null,
    });
  });
});
