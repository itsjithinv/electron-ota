import type { UpdateManifest } from '@electron-ota/core';

export interface UpdaterEvents {
  checking: () => void;
  'update-available': (manifest: UpdateManifest) => void;
  'no-update': (detail?: { reason?: string }) => void;
  downloading: (progress: { bytesDownloaded: number; totalBytes: number }) => void;
  verifying: (detail: { updateId: string }) => void;
  staged: (manifest: UpdateManifest) => void;
  promoted: (detail: { updateId: string; rendererVersion: string }) => void;
  rollback: (detail: { reason: string; updateId?: string }) => void;
  failed: (error: { code: string; message: string }) => void;
  blacklisted: (detail: { updateId: string; reason: string }) => void;
  'pending-discarded': (detail: { updateId: string; reason: string }) => void;
  'binary-update-required': (detail: { reason: string; version?: string }) => void;
}

export type UpdaterEventName = keyof UpdaterEvents;

/**
 * Minimal typed emitter. Listener exceptions are logged-and-swallowed by the
 * caller's logger contract, never allowed to break the update flow.
 */
export class UpdaterEventEmitter {
  #listeners = new Map<UpdaterEventName, Set<(...args: never[]) => void>>();

  on<E extends UpdaterEventName>(event: E, listener: UpdaterEvents[E]): () => void {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener as (...args: never[]) => void);
    return () => this.off(event, listener);
  }

  off<E extends UpdaterEventName>(event: E, listener: UpdaterEvents[E]): void {
    this.#listeners.get(event)?.delete(listener as (...args: never[]) => void);
  }

  emit<E extends UpdaterEventName>(
    event: E,
    onListenerError: (error: unknown) => void,
    ...args: Parameters<UpdaterEvents[E]>
  ): void {
    for (const listener of this.#listeners.get(event) ?? []) {
      try {
        (listener as (...a: Parameters<UpdaterEvents[E]>) => void)(...args);
      } catch (error) {
        onListenerError(error);
      }
    }
  }
}
