import { z } from 'zod';

export const PROTOCOL_VERSION = 1;

/**
 * updateId doubles as an on-disk directory name in the SDK's update store, so
 * the character set is deliberately filesystem-safe on all three platforms.
 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export const updateIdSchema = z.string().min(1).max(128).regex(ID_PATTERN, {
  message: 'updateId must be filesystem-safe: [A-Za-z0-9._-], not starting with . or -',
});

export const channelSchema = z.string().min(1).max(64).regex(ID_PATTERN, {
  message: 'channel must match [A-Za-z0-9._-], not starting with . or -',
});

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
  if (p.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  return p.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export const safeRelativePathSchema = z.string().refine(isSafeRelativePath, {
  message: 'must be a relative path with no "..", "\\", empty or absolute segments',
});

export const runtimeCompatibilitySchema = z.object({
  /** Exact-match set in protocol v1 — runtime versions are opaque strings, not semver. */
  runtimeVersions: z.array(z.string().min(1).max(128)).nonempty(),
  /** Optional semver range over the installed app version. */
  appVersionRange: z.string().min(1).max(256).optional(),
});

export const bundleDescriptorSchema = z.object({
  url: z.string().url(),
  sha256: sha256HexSchema,
  size: z.number().int().positive(),
});

export const updateManifestSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  updateId: updateIdSchema,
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

export const rollBackToEmbeddedResponseSchema = z.object({
  type: z.literal('rollBackToEmbedded'),
  reason: z.string().max(1024).optional(),
  parameters: z.object({
    issuedAt: z.string().datetime({ offset: true }),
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
