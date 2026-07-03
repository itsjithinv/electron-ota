import fs from 'node:fs/promises';
import path from 'node:path';

export class LockHeldError extends Error {
  constructor(lockFile: string, holderPid: number | null) {
    super(
      `electron-ota mutation lock is held${holderPid ? ` by pid ${holderPid}` : ''} (${lockFile}). ` +
        'Another instance of the app appears to be running.',
    );
    this.name = 'LockHeldError';
  }
}

/**
 * Single-instance mutation lock. Guards `state.json` and the update store
 * against two app instances (e.g. a second launch during an update) racing
 * each other. Complementary to Electron's `app.requestSingleInstanceLock` —
 * this one specifically protects on-disk updater state and detects stale
 * locks left by crashed processes via pid liveness.
 */
export class MutationLock {
  #held = false;

  constructor(
    private readonly lockFile: string,
    private readonly isProcessAlive: (pid: number) => boolean = defaultIsProcessAlive,
  ) {}

  async acquire(): Promise<void> {
    if (this.#held) return;
    await fs.mkdir(path.dirname(this.lockFile), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await fs.open(this.lockFile, 'wx');
        try {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
          );
        } finally {
          await handle.close();
        }
        this.#held = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const holderPid = await this.readHolderPid();
        if (holderPid !== null && holderPid !== process.pid && this.isProcessAlive(holderPid)) {
          throw new LockHeldError(this.lockFile, holderPid);
        }
        // Stale lock from a dead process (or unreadable garbage): reclaim.
        await fs.rm(this.lockFile, { force: true });
      }
    }
    throw new LockHeldError(this.lockFile, null);
  }

  async release(): Promise<void> {
    if (!this.#held) return;
    this.#held = false;
    await fs.rm(this.lockFile, { force: true });
  }

  get held(): boolean {
    return this.#held;
  }

  private async readHolderPid(): Promise<number | null> {
    try {
      const raw = JSON.parse(await fs.readFile(this.lockFile, 'utf8')) as { pid?: unknown };
      return typeof raw.pid === 'number' && Number.isInteger(raw.pid) ? raw.pid : null;
    } catch {
      return null;
    }
  }
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
