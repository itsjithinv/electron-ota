import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { isTransientRenameError, withRetries, type RetryOptions } from './retry';

/**
 * Crash-safe file replacement: write to a temp file in the same directory,
 * fsync it, then rename over the target. A crash or power loss at any point
 * leaves either the old file or the new file — never a torn write. This is
 * the primitive behind "activation is a pointer switch".
 *
 * The final rename retries on EPERM/EBUSY/EACCES with backoff: Windows
 * antivirus routinely holds a freshly written file open for a scan, and a
 * transient lock must not fail a state persist.
 */
export async function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
  retryOptions?: RetryOptions,
): Promise<void> {
  const dir = path.dirname(file);
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  const handle = await fs.open(tmp, 'wx');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await withRetries(() => fs.rename(tmp, file), {
      isTransient: isTransientRenameError,
      ...retryOptions,
    });
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
  // Best-effort directory fsync so the rename itself is durable (POSIX).
  // Windows does not support opening directories; skipping is acceptable.
  try {
    const dirHandle = await fs.open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    /* best effort */
  }
}
