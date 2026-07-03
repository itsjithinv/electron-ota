/**
 * The compatibility gate — the rule that keeps a renderer OTA from running on
 * a shell whose preload/main/native surface it was not built for.
 *
 * Runs in three places on purpose (defense in depth): server-side when
 * selecting a manifest, SDK-side at check time, and SDK-side again after
 * download before staging.
 */
import semver from 'semver';

import type { UpdateManifest } from '../manifest/schema';

export interface CompatibilityTarget {
  runtimeVersion: string;
  appVersion: string;
  platform: string;
  arch: string;
}

export type CompatibilityFailureReason =
  'platform-mismatch' | 'arch-mismatch' | 'runtime-incompatible' | 'app-version-incompatible';

export type CompatibilityResult =
  { compatible: true } | { compatible: false; reason: CompatibilityFailureReason; message: string };

type CompatibilityInput = Pick<UpdateManifest, 'runtimeCompatibility' | 'platforms' | 'arches'>;

export function isCompatible(
  manifest: CompatibilityInput,
  target: CompatibilityTarget,
): CompatibilityResult {
  if (manifest.platforms && !manifest.platforms.includes(target.platform as never)) {
    return failure(
      'platform-mismatch',
      `update supports [${manifest.platforms.join(', ')}], device is ${target.platform}`,
    );
  }

  if (manifest.arches && !manifest.arches.includes(target.arch as never)) {
    return failure(
      'arch-mismatch',
      `update supports [${manifest.arches.join(', ')}], device is ${target.arch}`,
    );
  }

  // Exact-set match: runtime versions are opaque contract names, never ranges.
  if (!manifest.runtimeCompatibility.runtimeVersions.includes(target.runtimeVersion)) {
    return failure(
      'runtime-incompatible',
      `update requires runtime [${manifest.runtimeCompatibility.runtimeVersions.join(', ')}], ` +
        `installed shell is ${target.runtimeVersion}`,
    );
  }

  const range = manifest.runtimeCompatibility.appVersionRange;
  if (range !== undefined) {
    const version = semver.valid(target.appVersion);
    // Fail closed: an unparseable version or range must never let an update through.
    if (version === null || semver.validRange(range) === null) {
      return failure(
        'app-version-incompatible',
        `cannot evaluate appVersion "${target.appVersion}" against range "${range}"`,
      );
    }
    if (!semver.satisfies(version, range, { includePrerelease: true })) {
      return failure(
        'app-version-incompatible',
        `installed app ${target.appVersion} is outside required range "${range}"`,
      );
    }
  }

  return { compatible: true };
}

function failure(reason: CompatibilityFailureReason, message: string): CompatibilityResult {
  return { compatible: false, reason, message };
}
