import { describe, expect, it } from 'vitest';

import { isCompatible } from '../src/compat/compat';

const target = {
  runtimeVersion: 'runtime-7',
  appVersion: '3.4.2',
  platform: 'darwin',
  arch: 'arm64',
};

const manifest = {
  runtimeCompatibility: {
    runtimeVersions: ['runtime-7'] as [string, ...string[]],
    appVersionRange: '>=3.4.0 <3.5.0',
  },
  platforms: ['darwin', 'win32'] as ['darwin', 'win32'],
  arches: ['x64', 'arm64'] as ['x64', 'arm64'],
};

describe('isCompatible', () => {
  it('accepts a fully matching update (the spec example)', () => {
    expect(isCompatible(manifest, target)).toEqual({ compatible: true });
  });

  it('rejects a newer runtime requirement (OTA needs runtime-8, shell is runtime-7)', () => {
    const result = isCompatible(
      { ...manifest, runtimeCompatibility: { runtimeVersions: ['runtime-8'] } },
      target,
    );
    expect(result).toMatchObject({ compatible: false, reason: 'runtime-incompatible' });
  });

  it('accepts when the runtime set contains the installed runtime', () => {
    const result = isCompatible(
      { ...manifest, runtimeCompatibility: { runtimeVersions: ['runtime-6', 'runtime-7'] } },
      target,
    );
    expect(result).toEqual({ compatible: true });
  });

  it('runtime match is exact, never semver-ish', () => {
    const result = isCompatible(
      { ...manifest, runtimeCompatibility: { runtimeVersions: ['runtime-7.1'] } },
      target,
    );
    expect(result).toMatchObject({ compatible: false, reason: 'runtime-incompatible' });
  });

  it('rejects app versions outside the range', () => {
    expect(isCompatible(manifest, { ...target, appVersion: '3.5.0' })).toMatchObject({
      compatible: false,
      reason: 'app-version-incompatible',
    });
    expect(isCompatible(manifest, { ...target, appVersion: '3.3.9' })).toMatchObject({
      compatible: false,
      reason: 'app-version-incompatible',
    });
  });

  it('treats a missing appVersionRange as unrestricted', () => {
    const result = isCompatible(
      { ...manifest, runtimeCompatibility: { runtimeVersions: ['runtime-7'] } },
      { ...target, appVersion: '99.0.0' },
    );
    expect(result).toEqual({ compatible: true });
  });

  it('fails closed on unparseable versions and ranges', () => {
    expect(isCompatible(manifest, { ...target, appVersion: 'not-a-version' })).toMatchObject({
      compatible: false,
      reason: 'app-version-incompatible',
    });
    const badRange = {
      ...manifest,
      runtimeCompatibility: { runtimeVersions: ['runtime-7'] as [string], appVersionRange: '≥??' },
    };
    expect(isCompatible(badRange, target)).toMatchObject({
      compatible: false,
      reason: 'app-version-incompatible',
    });
  });

  it('rejects platform and arch mismatches', () => {
    expect(isCompatible(manifest, { ...target, platform: 'linux' })).toMatchObject({
      compatible: false,
      reason: 'platform-mismatch',
    });
    expect(isCompatible(manifest, { ...target, arch: 'ia32' })).toMatchObject({
      compatible: false,
      reason: 'arch-mismatch',
    });
  });

  it('treats omitted platforms/arches as universal', () => {
    const universal = { runtimeCompatibility: { runtimeVersions: ['runtime-7'] as [string] } };
    expect(isCompatible(universal, { ...target, platform: 'linux', arch: 'ia32' })).toEqual({
      compatible: true,
    });
  });

  it('reports platform before arch before runtime before app version', () => {
    const result = isCompatible(
      {
        runtimeCompatibility: { runtimeVersions: ['runtime-8'] as [string] },
        platforms: ['win32'] as ['win32'],
      },
      target,
    );
    expect(result).toMatchObject({ reason: 'platform-mismatch' });
  });
});
