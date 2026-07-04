// @electron-ota/server-contract — shared API types for the device and
// management planes. Frozen at the start of Phase 4: cloud-api, the CLI's
// cloud mode, and (later) the dashboard all build against these schemas.

import { z } from 'zod';
import {
  archSchema,
  channelSchema,
  platformSchema,
  rollBackToEmbeddedResponseSchema,
  sha256HexSchema,
  signatureEnvelopeSchema,
  updateIdSchema,
  updateManifestSchema,
} from '@electron-ota/core';

export {
  checkResponseSchema,
  updateManifestSchema,
  rollBackToEmbeddedResponseSchema,
  signatureEnvelopeSchema,
} from '@electron-ota/core';

/** Base64-encoded SHA-512 digest, the format electron-updater feeds expect. */
export const sha512Base64Schema = z
  .string()
  .regex(/^[A-Za-z0-9+/]{86}==$/, { message: 'must be a base64-encoded SHA-512 digest' });

export const projectSlugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, { message: 'lowercase letters, digits, hyphens' });

// ---------------------------------------------------------------- device plane

/** Query parameters a device may append to its manifest.json request. */
export const deviceCheckInSchema = z.object({
  deviceId: z.string().min(1).max(128).optional(),
  appVersion: z.string().min(1).max(64).optional(),
  currentUpdateId: updateIdSchema.optional(),
});

export const deviceEventTypeSchema = z.enum([
  'check',
  'download_start',
  'download_complete',
  'staged',
  'promoted',
  'health_ok',
  'boot_failure',
  'rolled_back',
  'verify_failure',
  'pending_discarded',
  // Binary (full-app) update funnel, reported by the SDK's binary adapter.
  'binary_update_available',
  'binary_download_start',
  'binary_downloaded',
  'binary_install_started',
]);

export const deviceEventSchema = z.object({
  project: projectSlugSchema,
  deviceId: z.string().min(1).max(128),
  channel: channelSchema,
  updateId: updateIdSchema.optional(),
  type: deviceEventTypeSchema,
  timestamp: z.string().datetime({ offset: true }),
  details: z.record(z.unknown()).optional(),
});

export const deviceEventBatchSchema = z.array(deviceEventSchema).min(1).max(100);

// ------------------------------------------------------------ management plane

export const createProjectRequestSchema = z.object({
  slug: projectSlugSchema,
  name: z.string().min(1).max(128),
});

export const registerKeyRequestSchema = z.object({
  keyId: z.string().min(1).max(128),
  publicKey: z.string().min(1).max(128),
});

/** Step 1 of publishing: reserve the update and get an upload target. */
export const createUpdateRequestSchema = z.object({
  updateId: updateIdSchema,
  sha256: sha256HexSchema,
  size: z.number().int().positive(),
});

export const createUpdateResponseSchema = z.object({
  uploadUrl: z.string().url(),
  uploadMethod: z.literal('PUT'),
  /**
   * Extra headers the client must send on the upload PUT (presigned object
   * stores often require e.g. Content-Type to match what was signed).
   */
  uploadHeaders: z.record(z.string()).optional(),
  /**
   * True when `uploadUrl` bypasses the API (presigned object-store URL). The
   * client must then call POST .../updates/:updateId/bundle/complete so the
   * server can verify the stored object's hash before the update is usable.
   */
  requiresCompletion: z.boolean().optional(),
  /** Absolute URL the signed manifest's bundle.url must use. */
  bundleUrl: z.string().url(),
});

/** Step 2: submit the signed manifest; the server re-verifies everything. */
export const finalizeUpdateRequestSchema = z.object({
  manifest: updateManifestSchema,
  signature: signatureEnvelopeSchema,
});

export const deployRequestSchema = z.object({
  updateId: updateIdSchema,
  channel: channelSchema,
  rolloutPercentage: z.number().int().min(0).max(100).default(100),
});

export const rolloutPatchRequestSchema = z.object({
  rolloutPercentage: z.number().int().min(0).max(100),
});

export const rollbackRequestSchema = z.object({
  channel: channelSchema,
  runtimeVersion: z.string().min(1).max(128),
  /** Roll back to a specific update; omitted = previous update in history. */
  toUpdateId: updateIdSchema.optional(),
  /** Signed rollBackToEmbedded directive (server cannot sign — it has no private key). */
  directive: rollBackToEmbeddedResponseSchema.optional(),
  reason: z.string().max(1024).optional(),
});

export const binaryReleaseRequestSchema = z.object({
  appVersion: z.string().min(1).max(64),
  runtimeVersion: z.string().min(1).max(128),
  platform: platformSchema,
  arch: archSchema,
  installerUrl: z.string().url(),
  sha512: sha512Base64Schema.optional(),
  size: z.number().int().positive().optional(),
  channel: channelSchema.optional(),
  notes: z.string().max(4096).optional(),
});

/** A registered binary release, as returned by the management/read endpoints. */
export const binaryReleaseSchema = binaryReleaseRequestSchema.extend({
  id: z.number().int(),
  channel: channelSchema,
  createdAt: z.string(),
});

export const deploymentSchema = z.object({
  id: z.number().int(),
  channel: channelSchema,
  runtimeVersion: z.string(),
  updateId: updateIdSchema.nullable(),
  rolloutPercentage: z.number().int(),
  status: z.enum(['active', 'superseded', 'rolled_back']),
  reason: z.string().nullable(),
  createdAt: z.string(),
  supersededAt: z.string().nullable(),
});

export const updateStatsSchema = z.object({
  updateId: updateIdSchema,
  downloads: z.number().int(),
  staged: z.number().int(),
  promoted: z.number().int(),
  healthOk: z.number().int(),
  bootFailures: z.number().int(),
  rollbacks: z.number().int(),
  verifyFailures: z.number().int(),
});

/**
 * Time-windowed, per-device health for an update: distinct devices, not raw
 * event counts, so one crash-looping machine cannot dominate the failure rate.
 */
export const updateHealthSchema = z.object({
  updateId: updateIdSchema,
  windowDays: z.number().int().positive(),
  devicesPromoted: z.number().int(),
  devicesFailed: z.number().int(),
  devicesVerifyFailed: z.number().int(),
  /** devicesFailed / (devicesPromoted + devicesFailed), null when no data. */
  failureRate: z.number().min(0).max(1).nullable(),
});

export type DeviceCheckIn = z.infer<typeof deviceCheckInSchema>;
export type DeviceEventType = z.infer<typeof deviceEventTypeSchema>;
export type DeviceEvent = z.infer<typeof deviceEventSchema>;
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;
export type RegisterKeyRequest = z.infer<typeof registerKeyRequestSchema>;
export type CreateUpdateRequest = z.infer<typeof createUpdateRequestSchema>;
export type CreateUpdateResponse = z.infer<typeof createUpdateResponseSchema>;
export type FinalizeUpdateRequest = z.infer<typeof finalizeUpdateRequestSchema>;
export type DeployRequest = z.infer<typeof deployRequestSchema>;
export type RollbackRequest = z.infer<typeof rollbackRequestSchema>;
export type BinaryReleaseRequest = z.infer<typeof binaryReleaseRequestSchema>;
export type BinaryRelease = z.infer<typeof binaryReleaseSchema>;
export type Deployment = z.infer<typeof deploymentSchema>;
export type UpdateStats = z.infer<typeof updateStatsSchema>;
export type UpdateHealth = z.infer<typeof updateHealthSchema>;
