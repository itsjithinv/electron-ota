import { describe, expect, it } from 'vitest';

import {
  IllegalTransitionError,
  createInitialSessionState,
  sessionReducer,
  type SessionEvent,
  type SessionState,
} from '../src/state/session';
import type { SignatureEnvelope, UpdateManifest } from '../src/manifest/schema';

const manifest = { updateId: 'update_123' } as unknown as UpdateManifest;
const signature = { keyId: 'k', algorithm: 'ed25519', signature: 'sig' } as SignatureEnvelope;
const error = { code: 'ENET', message: 'network down' };

function run(events: SessionEvent[], from?: SessionState): SessionState {
  return events.reduce(sessionReducer, from ?? createInitialSessionState());
}

describe('sessionReducer', () => {
  it('walks the happy path: idle → checking → available → downloading → verifying → staged', () => {
    let state = createInitialSessionState();
    expect(state.status).toBe('idle');

    state = sessionReducer(state, { type: 'CHECK_STARTED' });
    expect(state.status).toBe('checking');

    state = sessionReducer(state, { type: 'CHECK_COMPLETED_UPDATE', manifest, signature });
    expect(state.status).toBe('update-available');
    expect(state.manifest).toBe(manifest);

    state = sessionReducer(state, { type: 'DOWNLOAD_STARTED' });
    state = sessionReducer(state, { type: 'DOWNLOAD_PROGRESS', bytesDownloaded: 1024 });
    expect(state.bytesDownloaded).toBe(1024);

    state = sessionReducer(state, { type: 'DOWNLOAD_COMPLETED' });
    expect(state.status).toBe('verifying');

    state = sessionReducer(state, { type: 'STAGED' });
    expect(state.status).toBe('staged');
    expect(state.error).toBeNull();
  });

  it('returns to idle when the check finds nothing', () => {
    const state = run([{ type: 'CHECK_STARTED' }, { type: 'CHECK_COMPLETED_NO_UPDATE' }]);
    expect(state).toEqual(createInitialSessionState());
  });

  it('lands in failed on check, download, and verify errors — and can retry', () => {
    for (const failure of [
      run([{ type: 'CHECK_STARTED' }, { type: 'CHECK_FAILED', error }]),
      run([
        { type: 'CHECK_STARTED' },
        { type: 'CHECK_COMPLETED_UPDATE', manifest, signature },
        { type: 'DOWNLOAD_STARTED' },
        { type: 'DOWNLOAD_FAILED', error },
      ]),
      run([
        { type: 'CHECK_STARTED' },
        { type: 'CHECK_COMPLETED_UPDATE', manifest, signature },
        { type: 'DOWNLOAD_STARTED' },
        { type: 'DOWNLOAD_COMPLETED' },
        { type: 'VERIFY_FAILED', error },
      ]),
    ]) {
      expect(failure.status).toBe('failed');
      expect(failure.error).toEqual(error);
      // Retry from failed is legal.
      expect(sessionReducer(failure, { type: 'CHECK_STARTED' }).status).toBe('checking');
    }
  });

  it('allows re-checking from staged (a newer update may supersede the pending one)', () => {
    const staged = run([
      { type: 'CHECK_STARTED' },
      { type: 'CHECK_COMPLETED_UPDATE', manifest, signature },
      { type: 'DOWNLOAD_STARTED' },
      { type: 'DOWNLOAD_COMPLETED' },
      { type: 'STAGED' },
    ]);
    expect(sessionReducer(staged, { type: 'CHECK_STARTED' }).status).toBe('checking');
  });

  it('RESET returns to idle from anywhere', () => {
    const downloading = run([
      { type: 'CHECK_STARTED' },
      { type: 'CHECK_COMPLETED_UPDATE', manifest, signature },
      { type: 'DOWNLOAD_STARTED' },
    ]);
    expect(sessionReducer(downloading, { type: 'RESET' })).toEqual(createInitialSessionState());
  });

  it('throws IllegalTransitionError on out-of-order events', () => {
    const idle = createInitialSessionState();
    expect(() => sessionReducer(idle, { type: 'DOWNLOAD_STARTED' })).toThrow(
      IllegalTransitionError,
    );
    expect(() => sessionReducer(idle, { type: 'STAGED' })).toThrow(IllegalTransitionError);
    expect(() => sessionReducer(idle, { type: 'CHECK_COMPLETED_NO_UPDATE' })).toThrow(
      IllegalTransitionError,
    );

    const downloading = run([
      { type: 'CHECK_STARTED' },
      { type: 'CHECK_COMPLETED_UPDATE', manifest, signature },
      { type: 'DOWNLOAD_STARTED' },
    ]);
    // No re-check while bytes are in flight.
    expect(() => sessionReducer(downloading, { type: 'CHECK_STARTED' })).toThrow(
      IllegalTransitionError,
    );
    // Staging requires verification first.
    expect(() => sessionReducer(downloading, { type: 'STAGED' })).toThrow(IllegalTransitionError);
  });
});
