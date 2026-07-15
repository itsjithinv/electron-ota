import { z } from 'zod';

export const PROTOCOL_VERSION = 1;

/**
 * updateId doubles as an on-disk directory name in the SDK's update store, so
 * the character set is deliberately filesystem-safe on all three platforms.
 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Windows carves extra holes in an otherwise-safe charset: `CON`/`NUL`/`COM1`
 * (with or without an extension) are reserved device names, and Win32 strips
 * trailing dots — so `update7.` and `update7` would silently collide into ONE
 * directory, corrupting an "immutable" update slot.
 */
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function isWindowsSafeSegment(segment: string): boolean {
  return !WINDOWS_RESERVED_NAME.test(segment) && !segment.endsWith('.');
}

const windowsSafe = {
  message: 'must not be a Windows reserved device name (CON, NUL, COM1…) or end with a dot',
};

export const updateIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(ID_PATTERN, {
    message: 'updateId must be filesystem-safe: [A-Za-z0-9._-], not starting with . or -',
  })
  .refine(isWindowsSafeSegment, windowsSafe);

export const channelSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(ID_PATTERN, {
    message: 'channel must match [A-Za-z0-9._-], not starting with . or -',
  })
  .refine(isWindowsSafeSegment, windowsSafe);

/**
 * Runtime versions are semantically opaque, but they appear as path segments
 * in the static tree and in check URLs, so they get the same filesystem-safe
 * treatment as updateId/channel.
 */
export const runtimeVersionSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(ID_PATTERN, {
    message: 'runtimeVersion must be filesystem-safe: [A-Za-z0-9._-], not starting with . or -',
  })
  .refine(isWindowsSafeSegment, windowsSafe);

/**
 * Identifies the application a payload belongs to. One signing key often
 * signs several projects (shared CI); the projectId inside the signed
 * manifest is what stops app X's update from being served to app Y.
 */
export const projectIdSchema = z.string().min(1).max(64);

export const sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, { message: 'must be 64 lowercase hex chars' });

export const platformSchema = z.enum(['darwin', 'win32', 'linux']);
export const archSchema = z.enum(['x64', 'arm64', 'ia32', 'armv7l']);

/**
 * Entrypoints and asset paths are resolved inside the extracted bundle; this
 * validation is the schema-level half of the "no path traversal" rule (the
 * extractor and the app:// handler enforce it again on real filesystem paths).
 */
export function isSafeRelativePath(p: string): boolean {
  if (p.length === 0 || p.length > 1024) return false;
  if (p.includes('\\') || p.includes('\0')) return false;
  // Colons cover both drive letters (C:) and NTFS alternate data streams
  // (file.js:stream) — neither has any business inside a bundle path.
  if (p.includes(':')) return false;
  if (p.startsWith('/')) return false;
  return p
    .split('/')
    .every(
      (segment) =>
        segment !== '' && segment !== '.' && segment !== '..' && isWindowsSafeSegment(segment),
    );
}

export const safeRelativePathSchema = z.string().refine(isSafeRelativePath, {
  message: 'must be a relative path with no "..", "\\", empty or absolute segments',
});

export const runtimeCompatibilitySchema = z.object({
  /** Exact-match set in protocol v1 — runtime versions are opaque strings, not semver. */
  runtimeVersions: z.array(runtimeVersionSchema).nonempty(),
  /** Optional semver range over the installed app version. */
  appVersionRange: z.string().min(1).max(256).optional(),
});

/**
 * Bundle URLs must be https. Plain http is allowed only for loopback hosts
 * (local development); anything else — file:, data:, javascript:, http to a
 * real host — turns the downloader into a primitive it must never be.
 */
export function isAllowedBundleUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') {
    const host = url.hostname;
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host === '[::1]'
    );
  }
  return false;
}

export const bundleUrlSchema = z.string().url().refine(isAllowedBundleUrl, {
  message: 'bundle.url must be https (http is allowed only for localhost)',
});

export const bundleDescriptorSchema = z.object({
  url: bundleUrlSchema,
  sha256: sha256HexSchema,
  size: z.number().int().positive(),
});

export const updateManifestSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  updateId: updateIdSchema,
  projectId: projectIdSchema,
  /**
   * Publisher-assigned monotonic deployment counter for the channel. Devices
   * remember the highest sequence they have accepted and refuse anything
   * lower, which is what stops a stale cache or hijacked host from replaying
   * an old signed manifest as a downgrade. Publishers stamp it from a
   * monotonic source (the CLI uses sign-time epoch milliseconds); rollbacks
   * re-sign the target manifest with a fresh, higher sequence.
   */
  sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  rendererVersion: z.string().min(1).max(128),
  runtimeCompatibility: runtimeCompatibilitySchema,
  channel: channelSchema,
  /** Omitted = universal. */
  platforms: z.array(platformSchema).nonempty().optional(),
  arches: z.array(archSchema).nonempty().optional(),
  entrypoint: safeRelativePathSchema,
  bundle: bundleDescriptorSchema,
  createdAt: z.string().datetime({ offset: true }),
  metadata: z.record(z.unknown()).optional(),
});

export const signatureEnvelopeSchema = z.object({
  keyId: z.string().min(1).max(128),
  algorithm: z.literal('ed25519'),
  signature: z.string().regex(BASE64_PATTERN, { message: 'must be base64' }),
});

export const updateCheckResponseSchema = z.object({
  type: z.literal('update'),
  manifest: updateManifestSchema,
  signature: signatureEnvelopeSchema,
});

export const noUpdateCheckResponseSchema = z.object({
  type: z.literal('noUpdate'),
});

/**
 * Fleet-wide rollback directives are scoped and perishable: `projectId` and
 * `channel` stop a directive issued for one app/channel from being replayed
 * against another that shares the signing key, `expiresAt` bounds how long a
 * captured directive stays usable from a hijacked host, and clients persist
 * the last applied `issuedAt` so an already-applied directive can never be
 * replayed (that check needs no trustworthy local clock).
 */
export const rollBackToEmbeddedResponseSchema = z.object({
  type: z.literal('rollBackToEmbedded'),
  projectId: projectIdSchema,
  channel: channelSchema,
  reason: z.string().max(1024).optional(),
  parameters: z.object({
    issuedAt: z.string().datetime({ offset: true }),
    expiresAt: z.string().datetime({ offset: true }),
  }),
  signature: signatureEnvelopeSchema,
});

export const checkResponseSchema = z.discriminatedUnion('type', [
  updateCheckResponseSchema,
  noUpdateCheckResponseSchema,
  rollBackToEmbeddedResponseSchema,
]);

export type Platform = z.infer<typeof platformSchema>;
export type Arch = z.infer<typeof archSchema>;
export type RuntimeCompatibility = z.infer<typeof runtimeCompatibilitySchema>;
export type BundleDescriptor = z.infer<typeof bundleDescriptorSchema>;
export type UpdateManifest = z.infer<typeof updateManifestSchema>;
export type SignatureEnvelope = z.infer<typeof signatureEnvelopeSchema>;
export type UpdateCheckResponse = z.infer<typeof updateCheckResponseSchema>;
export type NoUpdateCheckResponse = z.infer<typeof noUpdateCheckResponseSchema>;
export type RollBackToEmbeddedResponse = z.infer<typeof rollBackToEmbeddedResponseSchema>;
export type CheckResponse = z.infer<typeof checkResponseSchema>;
