import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** What a lock file records about its holder (all fields best-effort). */
export interface LockHolder {
  pid: number | null;
  execPath: string | null;
  createdAt: string | null;
}

export class LockHeldError extends Error {
  constructor(
    lockFile: string,
    readonly holder: LockHolder | null,
  ) {
    const who = holder?.pid
      ? ` by pid ${holder.pid}${holder.execPath ? ` (${holder.execPath})` : ''}`
      : '';
    super(
      `electron-ota mutation lock is held${who}. Lock file: ${lockFile}. ` +
        'Another instance of the app appears to be running. If no other instance ' +
        'of the app is running, delete this file to recover.',
    );
    this.name = 'LockHeldError';
  }
}

/**
 * Single-instance mutation lock. Guards `state.json` and the update store
 * against two app instances (e.g. a second launch during an update) racing
 * each other. Complementary to Electron's `app.requestSingleInstanceLock` —
 * this one specifically protects on-disk updater state and detects stale
 * locks left by crashed processes.
 *
 * Staleness rules (in order):
 * - recorded pid is dead → stale.
 * - recorded pid is OUR pid → stale (either the OS recycled our old pid to
 *   us after a crash, or a leftover from this very process — never a second
 *   instance).
 * - recorded pid is alive but its recorded execPath differs from ours →
 *   stale. Windows recycles pids aggressively, and the EPERM→alive liveness
 *   heuristic also matches system processes; under the standard same-binary
 *   deployment a different execPath cannot be another instance of this app.
 *   Locks written before the execPath field existed are conservatively
 *   treated as held.
 *
 * Reclaiming is race-safe: the stale file is STOLEN via an atomic rename
 * (exactly one of N concurrent reclaimers can rename the same source), its
 * content is re-checked against what we judged stale, and ownership is then
 * decided by an exclusive `wx` create. Two processes can never both
 * remove-and-recreate their way into holding the lock.
 */
export class MutationLock {
  #held = false;
  private readonly pid: number;
  private readonly execPath: string;

  constructor(
    private readonly lockFile: string,
    private readonly isProcessAlive: (pid: number) => boolean = defaultIsProcessAlive,
    /** Injectable for tests: what this instance writes/compares as its identity. */
    identity?: { pid?: number; execPath?: string },
  ) {
    this.pid = identity?.pid ?? process.pid;
    this.execPath = identity?.execPath ?? process.execPath;
  }

  async acquire(): Promise<void> {
    if (this.#held) return;
    await fs.mkdir(path.dirname(this.lockFile), { recursive: true });
    let lastHolder: LockHolder | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.tryExclusiveCreate()) {
        this.#held = true;
        return;
      }
      const holder = await readHolder(this.lockFile);
      lastHolder = holder.parsed;
      if (this.isHeldByLiveInstance(holder.parsed)) {
        throw new LockHeldError(this.lockFile, holder.parsed);
      }
      // Stale — steal it atomically, then loop so the 'wx' create arbitrates.
      await this.stealStaleLock(holder);
    }
    throw new LockHeldError(this.lockFile, lastHolder);
  }

  async release(): Promise<void> {
    if (!this.#held) return;
    this.#held = false;
    await fs.rm(this.lockFile, { force: true });
  }

  get held(): boolean {
    return this.#held;
  }

  /** Only the 'wx' winner may hold the lock — this is the single arbiter. */
  private async tryExclusiveCreate(): Promise<boolean> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(this.lockFile, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    try {
      await handle.writeFile(
        JSON.stringify({
          pid: this.pid,
          execPath: this.execPath,
          createdAt: new Date().toISOString(),
        }),
      );
    } finally {
      await handle.close();
    }
    return true;
  }

  private isHeldByLiveInstance(holder: LockHolder | null): boolean {
    if (holder === null || holder.pid === null) return false; // unreadable garbage
    if (holder.pid === this.pid) return false; // our own (recycled) pid
    if (!this.isProcessAlive(holder.pid)) return false;
    // PID reuse mitigation: a live pid running a different binary is not
    // another instance of this app. Locks without execPath (older format)
    // fall through to "held".
    if (holder.execPath !== null && holder.execPath !== this.execPath) return false;
    return true;
  }

  /**
   * Removes a lock we judged stale WITHOUT the rm/create TOCTOU: rename is
   * atomic, so of N concurrent reclaimers exactly one steals the file. The
   * stolen content is compared with what we read — if it changed underneath
   * us (a racer already reclaimed and re-created), the live lock is restored
   * and the retry loop treats it as held.
   */
  private async stealStaleLock(expected: {
    raw: string | null;
    parsed: LockHolder | null;
  }): Promise<void> {
    const stolen = `${this.lockFile}.stale-${this.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await fs.rename(this.lockFile, stolen);
    } catch {
      return; // already gone — someone else reclaimed; 'wx' decides next loop
    }
    const actual = await readFileOrNull(stolen);
    if (actual === expected.raw || actual === null) {
      // We stole exactly the (stale or garbage) lock we inspected — drop it.
      await fs.rm(stolen, { force: true });
      return;
    }
    // The file was replaced between our read and the rename: it belongs to a
    // live racer. Put it back unless a newer lock already exists.
    try {
      await fs.writeFile(this.lockFile, actual, { flag: 'wx' });
    } catch {
      /* EEXIST: a newer lock exists; nothing to restore over */
    }
    await fs.rm(stolen, { force: true });
  }
}

async function readFileOrNull(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

async function readHolder(
  lockFile: string,
): Promise<{ raw: string | null; parsed: LockHolder | null }> {
  const raw = await readFileOrNull(lockFile);
  if (raw === null) return { raw: null, parsed: null };
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; execPath?: unknown; createdAt?: unknown };
    return {
      raw,
      parsed: {
        pid: typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) ? parsed.pid : null,
        execPath: typeof parsed.execPath === 'string' ? parsed.execPath : null,
        createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : null,
      },
    };
  } catch {
    return { raw, parsed: null };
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
