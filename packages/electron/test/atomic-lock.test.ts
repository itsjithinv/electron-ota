import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { LockHeldError, MutationLock } from '../src/storage/lock';
import { writeFileAtomic } from '../src/util/atomic';
import { withRetries } from '../src/util/retry';
import { tmpdir } from './helpers';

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
