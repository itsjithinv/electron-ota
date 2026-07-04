/**
 * Retry-with-backoff for transient filesystem errors — chiefly Windows
 * antivirus briefly locking freshly written files (EBUSY/EPERM) and slow
 * directory deletions (ENOTEMPTY).
 */
const TRANSIENT_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'EAGAIN']);

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  isTransient?: (error: unknown) => boolean;
}

export function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && TRANSIENT_CODES.has(code);
}

/**
 * Renames additionally surface EACCES on Windows while antivirus/indexers
 * hold the source or target open. EACCES stays non-transient for everything
 * else (it usually means a real permission problem), but for the two critical
 * renames — state-file replacement and bundle.partial → bundle — retrying is
 * the difference between a hiccup and discarding a verified update.
 */
export function isTransientRenameError(error: unknown): boolean {
  return isTransientFsError(error) || (error as NodeJS.ErrnoException | null)?.code === 'EACCES';
}

export async function withRetries<T>(fn: () => Promise<T>, options?: RetryOptions): Promise<T> {
  const attempts = options?.attempts ?? 4;
  const baseDelayMs = options?.baseDelayMs ?? 50;
  const sleep = options?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const isTransient = options?.isTransient ?? isTransientFsError;

  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!isTransient(error) || attempt === attempts - 1) throw error;
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }
  throw lastError;
}
