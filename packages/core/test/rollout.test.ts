import { describe, expect, it } from 'vitest';

import { isInRollout, rolloutBucket } from '../src/rollout/bucket';

describe('rolloutBucket', () => {
  it('is deterministic and in range', () => {
    for (let i = 0; i < 200; i++) {
      const bucket = rolloutBucket(`device-${i}`, 'update_123');
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(100);
      expect(rolloutBucket(`device-${i}`, 'update_123')).toBe(bucket);
    }
  });

  it('assigns different buckets per update, so no device is always first', () => {
    const devices = Array.from({ length: 100 }, (_, i) => `device-${i}`);
    const moved = devices.filter(
      (d) => rolloutBucket(d, 'update_a') !== rolloutBucket(d, 'update_b'),
    );
    expect(moved.length).toBeGreaterThan(50);
  });

  it('distributes roughly uniformly', () => {
    const total = 10_000;
    let inTen = 0;
    for (let i = 0; i < total; i++) {
      if (rolloutBucket(`device-${i}`, 'update_123') < 10) inTen++;
    }
    // 10% ±3 percentage points is a generous band for sha256 uniformity.
    expect(inTen).toBeGreaterThan(700);
    expect(inTen).toBeLessThan(1300);
  });

  it('rejects empty inputs', () => {
    expect(() => rolloutBucket('', 'u')).toThrow();
    expect(() => rolloutBucket('d', '')).toThrow();
  });
});

describe('isInRollout', () => {
  it('monotonically includes: a device in at 10% stays in at 50%', () => {
    for (let i = 0; i < 500; i++) {
      const device = `device-${i}`;
      if (isInRollout(device, 'update_123', 10)) {
        expect(isInRollout(device, 'update_123', 50)).toBe(true);
      }
    }
  });

  it('0% includes nobody, 100% includes everybody', () => {
    for (let i = 0; i < 100; i++) {
      expect(isInRollout(`device-${i}`, 'update_123', 0)).toBe(false);
      expect(isInRollout(`device-${i}`, 'update_123', 100)).toBe(true);
    }
  });

  it('rejects out-of-range percentages', () => {
    expect(() => isInRollout('d', 'u', -1)).toThrow();
    expect(() => isInRollout('d', 'u', 101)).toThrow();
    expect(() => isInRollout('d', 'u', Number.NaN)).toThrow();
  });
});
