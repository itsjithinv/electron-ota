// @electron-ota/server-contract — shared API types for the device and
// management planes. The full surface lands in Phase 4 of docs/PLAN.md; the
// device-plane schemas below are defined early because the SDK (Phase 2) and
// CLI static mode (Phase 3) already speak them.

import { z } from 'zod';
import { archSchema, channelSchema, platformSchema, updateIdSchema } from '@electron-ota/core';

export { checkResponseSchema, updateManifestSchema } from '@electron-ota/core';

/** Query parameters a device sends when checking for an update. */
export const deviceCheckInSchema = z.object({
  project: z.string().min(1).max(128),
  channel: channelSchema,
  runtimeVersion: z.string().min(1).max(128),
  platform: platformSchema,
  arch: archSchema,
  appVersion: z.string().min(1).max(64),
  currentUpdateId: updateIdSchema.optional(),
  deviceId: z.string().min(1).max(128),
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
]);

export const deviceEventSchema = z.object({
  deviceId: z.string().min(1).max(128),
  project: z.string().min(1).max(128),
  channel: channelSchema,
  updateId: updateIdSchema.optional(),
  type: deviceEventTypeSchema,
  timestamp: z.string().datetime({ offset: true }),
  details: z.record(z.unknown()).optional(),
});

export const deviceEventBatchSchema = z.array(deviceEventSchema).max(100);

export type DeviceCheckIn = z.infer<typeof deviceCheckInSchema>;
export type DeviceEventType = z.infer<typeof deviceEventTypeSchema>;
export type DeviceEvent = z.infer<typeof deviceEventSchema>;
