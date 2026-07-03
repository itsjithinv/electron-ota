/**
 * In-memory (per-run) update session state machine: IDLE → CHECKING →
 * UPDATE_AVAILABLE → DOWNLOADING → VERIFYING → STAGED, with FAILED as the
 * error sink. Pure reducer — the Electron SDK drives it and emits events; all
 * legality rules live here where they can be tested exhaustively.
 *
 * Persistent (across-restart) state is separate: see slots.ts.
 */
import type { SignatureEnvelope, UpdateManifest } from '../manifest/schema';

export type SessionStatus =
  'idle' | 'checking' | 'update-available' | 'downloading' | 'verifying' | 'staged' | 'failed';

export interface SessionError {
  code: string;
  message: string;
}

export interface SessionState {
  status: SessionStatus;
  manifest: UpdateManifest | null;
  signature: SignatureEnvelope | null;
  bytesDownloaded: number;
  error: SessionError | null;
}

export type SessionEvent =
  | { type: 'CHECK_STARTED' }
  | { type: 'CHECK_COMPLETED_NO_UPDATE' }
  | { type: 'CHECK_COMPLETED_UPDATE'; manifest: UpdateManifest; signature: SignatureEnvelope }
  | { type: 'CHECK_FAILED'; error: SessionError }
  | { type: 'DOWNLOAD_STARTED' }
  | { type: 'DOWNLOAD_PROGRESS'; bytesDownloaded: number }
  | { type: 'DOWNLOAD_COMPLETED' }
  | { type: 'DOWNLOAD_FAILED'; error: SessionError }
  | { type: 'VERIFY_FAILED'; error: SessionError }
  | { type: 'STAGED' }
  | { type: 'RESET' };

export class IllegalTransitionError extends Error {
  constructor(
    readonly from: SessionStatus,
    readonly event: SessionEvent['type'],
  ) {
    super(`illegal session transition: ${event} while ${from}`);
    this.name = 'IllegalTransitionError';
  }
}

export function createInitialSessionState(): SessionState {
  return { status: 'idle', manifest: null, signature: null, bytesDownloaded: 0, error: null };
}

export function sessionReducer(state: SessionState, event: SessionEvent): SessionState {
  switch (event.type) {
    case 'RESET':
      return createInitialSessionState();

    case 'CHECK_STARTED':
      // Re-checking is allowed from any settled state, but never while a
      // download/verify is in flight.
      if (
        state.status === 'idle' ||
        state.status === 'update-available' ||
        state.status === 'staged' ||
        state.status === 'failed'
      ) {
        return { ...createInitialSessionState(), status: 'checking' };
      }
      throw new IllegalTransitionError(state.status, event.type);

    case 'CHECK_COMPLETED_NO_UPDATE':
      if (state.status !== 'checking') throw new IllegalTransitionError(state.status, event.type);
      return createInitialSessionState();

    case 'CHECK_COMPLETED_UPDATE':
      if (state.status !== 'checking') throw new IllegalTransitionError(state.status, event.type);
      return {
        status: 'update-available',
        manifest: event.manifest,
        signature: event.signature,
        bytesDownloaded: 0,
        error: null,
      };

    case 'CHECK_FAILED':
      if (state.status !== 'checking') throw new IllegalTransitionError(state.status, event.type);
      return { ...state, status: 'failed', error: event.error };

    case 'DOWNLOAD_STARTED':
      if (state.status !== 'update-available') {
        throw new IllegalTransitionError(state.status, event.type);
      }
      return { ...state, status: 'downloading', bytesDownloaded: 0, error: null };

    case 'DOWNLOAD_PROGRESS':
      if (state.status !== 'downloading')
        throw new IllegalTransitionError(state.status, event.type);
      return { ...state, bytesDownloaded: event.bytesDownloaded };

    case 'DOWNLOAD_COMPLETED':
      if (state.status !== 'downloading')
        throw new IllegalTransitionError(state.status, event.type);
      return { ...state, status: 'verifying' };

    case 'DOWNLOAD_FAILED':
      if (state.status !== 'downloading')
        throw new IllegalTransitionError(state.status, event.type);
      return { ...state, status: 'failed', error: event.error };

    case 'VERIFY_FAILED':
      if (state.status !== 'verifying') throw new IllegalTransitionError(state.status, event.type);
      return { ...state, status: 'failed', error: event.error };

    case 'STAGED':
      if (state.status !== 'verifying') throw new IllegalTransitionError(state.status, event.type);
      return { ...state, status: 'staged', error: null };
  }
}
