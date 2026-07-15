import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LockHeldError, MutationLock } from '../src/storage/lock';
import { writeFileAtomic } from '../src/util/atomic';
import { isTransientRenameError, withRetries } from '../src/util/retry';
import { tmpdir } from './helpers';

afterEach(() => {
  vi.restoreAllMocks();
});

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code });
}

describe('writeFileAtomic', () => {
  it('writes and replaces content', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'state.json');
    await writeFileAtomic(file, 'one');
    await writeFileAtomic(file, 'two');
    expect(await fs.readFile(file, 'utf8')).toBe('two');
  });

  it('leaves no temp files behind', async () => {
    const dir = await tmpdir();
    await writeFileAtomic(path.join(dir, 'a.json'), 'data');
    const entries = await fs.readdir(dir);
    expect(entries).toEqual(['a.json']);
  });

  it('retries the final rename through transient EPERM (Windows antivirus)', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'state.json');
    const realRename = fs.rename;
    let failures = 0;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (src, dest) => {
      if (failures < 2) {
        failures += 1;
        throw errnoError('EPERM');
      }
      return realRename(src, dest);
    });

    await writeFileAtomic(file, 'contents', { sleep: async () => {} });
    expect(failures).toBe(2);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await fs.readFile(file, 'utf8')).toBe('contents');
    expect(await fs.readdir(dir)).toEqual(['state.json']); // no temp leftovers
  });

  it('gives up after exhausted retries and cleans up the temp file', async () => {
    const dir = await tmpdir();
    vi.spyOn(fs, 'rename').mockRejectedValue(errnoError('EBUSY'));
    await expect(
      writeFileAtomic(path.join(dir, 'state.json'), 'x', { sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'EBUSY' });
    expect(await fs.readdir(dir)).toEqual([]); // temp file removed
  });
});

describe('MutationLock', () => {
  it('acquires, is idempotent, and releases', async () => {
    const dir = await tmpdir();
    const lock = new MutationLock(path.join(dir, 'updater.lock'));
    await lock.acquire();
    await lock.acquire();
    expect(lock.held).toBe(true);
    await lock.release();
    expect(lock.held).toBe(false);
    const remaining = await fs.readdir(dir);
    expect(remaining).toEqual([]);
  });

  it('refuses when a live process holds the lock', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'updater.lock');
    await fs.writeFile(file, JSON.stringify({ pid: 99999, createdAt: 'x' }));
    const lock = new MutationLock(file, () => true); // "process is alive"
    await expect(lock.acquire()).rejects.toThrow(LockHeldError);
  });

  it('reclaims a stale lock from a dead process', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'updater.lock');
    await fs.writeFile(file, JSON.stringify({ pid: 99999, createdAt: 'x' }));
    const lock = new MutationLock(file, () => false); // "process is dead"
    await lock.acquire();
    expect(lock.held).toBe(true);
  });

  it('reclaims an unreadable garbage lock file', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'updater.lock');
    await fs.writeFile(file, 'garbage');
    const lock = new MutationLock(file, () => true);
    await lock.acquire();
    expect(lock.held).toBe(true);
  });

  it('records pid, execPath and createdAt in the lock file', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'updater.lock');
    const lock = new MutationLock(file);
    await lock.acquire();
    const holder = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
    expect(holder['pid']).toBe(process.pid);
    expect(holder['execPath']).toBe(process.execPath);
    expect(typeof holder['createdAt']).toBe('string');
    await lock.release();
  });

  it('TOCTOU regression: two concurrent stale reclaims — exactly one wins', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'updater.lock');
    await fs.writeFile(
      file,
      JSON.stringify({ pid: 55555, execPath: '/app/App.exe', createdAt: 'x' }),
    );
    const alive = (pid: number) => pid !== 55555; // the recorded holder is dead
    const a = new MutationLock(file, alive, { pid: 1001, execPath: '/app/App.exe' });
    const b = new MutationLock(file, alive, { pid: 1002, execPath: '/app/App.exe' });

    const results = await Promise.allSettled([a.acquire(), b.acquire()]);

    expect([a.held, b.held].filter(Boolean)).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(LockHeldError);
    // The surviving lock file records the winner, not the dead pid.
    const holder = JSON.parse(await fs.readFile(file, 'utf8')) as { pid: number };
    expect([1001, 1002]).toContain(holder.pid);
    expect(holder.pid).toBe(a.held ? 1001 : 1002);
  });

  it('PID reuse: reclaims a lock whose live pid runs a DIFFERENT binary', async () => {
    // A crash left a lock; Windows recycled the pid to some unrelated live
    // process. Startup must not be denied forever.
    const dir = await tmpdir();
    const file = path.join(dir, 'updater.lock');
    await fs.writeFile(
      file,
      JSON.stringify({ pid: 424242, execPath: '/other/unrelated-binary', createdAt: 'x' }),
    );
    const lock = new MutationLock(file, () => true); // "pid 424242 is alive"
    await lock.acquire();
    expect(lock.held).toBe(true);
  });

  it('still refuses when the live pid runs the SAME binary', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'updater.lock');
    await fs.writeFile(
      file,
      JSON.stringify({ pid: 424242, execPath: process.execPath, createdAt: 'x' }),
    );
    const lock = new MutationLock(file, () => true);
    const error = await lock.acquire().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LockHeldError);
    // Actionable message: lock path, holder identity, recovery instruction.
    const message = (error as LockHeldError).message;
    expect(message).toContain(file);
    expect(message).toContain('424242');
    expect(message).toContain(process.execPath);
    expect(message).toContain('delete this file');
  });

  it('treats a pre-execPath lock with a live pid as held (conservative)', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'updater.lock');
    await fs.writeFile(file, JSON.stringify({ pid: 424242, createdAt: 'x' }));
    const lock = new MutationLock(file, () => true);
    await expect(lock.acquire()).rejects.toThrow(LockHeldError);
  });

  it('reclaims its own recycled pid (self pid-reuse after crash)', async () => {
    const dir = await tmpdir();
    const file = path.join(dir, 'updater.lock');
    await fs.writeFile(
      file,
      JSON.stringify({ pid: process.pid, execPath: process.execPath, createdAt: 'x' }),
    );
    const lock = new MutationLock(file); // default liveness: our pid IS alive
    await lock.acquire();
    expect(lock.held).toBe(true);
  });
});

describe('isTransientRenameError', () => {
  it('adds EACCES to the transient set for renames only', () => {
    expect(isTransientRenameError(errnoError('EACCES'))).toBe(true);
    expect(isTransientRenameError(errnoError('EPERM'))).toBe(true);
    expect(isTransientRenameError(errnoError('EBUSY'))).toBe(true);
    expect(isTransientRenameError(errnoError('ENOENT'))).toBe(false);
    expect(isTransientRenameError(new Error('plain'))).toBe(false);
  });
});

describe('withRetries', () => {
  it('retries transient codes with backoff and eventually succeeds', async () => {
    let calls = 0;
    const delays: number[] = [];
    const result = await withRetries(
      async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        return 'ok';
      },
      { attempts: 4, baseDelayMs: 10, sleep: async (ms) => void delays.push(ms) },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(delays).toEqual([10, 20]);
  });

  it('does not retry non-transient errors', async () => {
    let calls = 0;
    await expect(
      withRetries(
        async () => {
          calls += 1;
          throw Object.assign(new Error('nope'), { code: 'EACCES' });
        },
        { attempts: 4, sleep: async () => {} },
      ),
    ).rejects.toThrow('nope');
    expect(calls).toBe(1);
  });

  it('gives up after the configured attempts', async () => {
    let calls = 0;
    await expect(
      withRetries(
        async () => {
          calls += 1;
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        },
        { attempts: 3, sleep: async () => {} },
      ),
    ).rejects.toThrow('busy');
    expect(calls).toBe(3);
  });
});
