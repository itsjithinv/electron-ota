import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** Sortable, filesystem-safe update id: update_<time base36>_<random>. */
export function generateUpdateId(now = new Date()): string {
  return `update_${now.getTime().toString(36)}_${randomBytes(3).toString('hex')}`;
}

/**
 * Same temp-write → fsync → rename primitive the SDK uses: a channel
 * manifest.json swap on the static host's source dir must never be torn.
 */
export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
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
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}
