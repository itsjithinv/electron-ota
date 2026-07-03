/**
 * Deterministic rollout bucketing.
 *
 * bucket(deviceId, updateId) = first 8 bytes of sha256(deviceId ‖ updateId),
 * read as an unsigned big-endian integer, mod 100.
 *
 * Including updateId in the hash means an unlucky device is not first in line
 * for every rollout; hashing at all means a device's answer never flips while
 * a rollout percentage only moves upward.
 */
import { createHash } from 'node:crypto';

export function rolloutBucket(deviceId: string, updateId: string): number {
  if (deviceId.length === 0 || updateId.length === 0) {
    throw new Error('rolloutBucket requires non-empty deviceId and updateId');
  }
  const digest = createHash('sha256').update(deviceId, 'utf8').update(updateId, 'utf8').digest();
  return Number(digest.readBigUInt64BE(0) % 100n);
}

export function isInRollout(deviceId: string, updateId: string, percentage: number): boolean {
  if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
    throw new Error(`rollout percentage must be 0–100, got ${percentage}`);
  }
  return rolloutBucket(deviceId, updateId) < percentage;
}
