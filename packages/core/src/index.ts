// @electron-ota/core — pure protocol logic. No Electron, no I/O, no clock.

export {
  canonicalize,
  canonicalBytes,
  CanonicalizationError,
  type JsonValue,
  type JsonObject,
} from './canonical/jcs';

export { sha256Hex, isSha256Hex, Sha256Stream } from './crypto/sha256';

export {
  generateSigningKeyPair,
  deriveKeyId,
  signBytes,
  verifyBytes,
  type SigningKeyPair,
} from './crypto/ed25519';

export {
  PROTOCOL_VERSION,
  updateIdSchema,
  channelSchema,
  projectIdSchema,
  runtimeVersionSchema,
  sha256HexSchema,
  platformSchema,
  archSchema,
  safeRelativePathSchema,
  isSafeRelativePath,
  isWindowsSafeSegment,
  isAllowedBundleUrl,
  bundleUrlSchema,
  runtimeCompatibilitySchema,
  bundleDescriptorSchema,
  updateManifestSchema,
  signatureEnvelopeSchema,
  updateCheckResponseSchema,
  noUpdateCheckResponseSchema,
  rollBackToEmbeddedResponseSchema,
  checkResponseSchema,
  type Platform,
  type Arch,
  type RuntimeCompatibility,
  type BundleDescriptor,
  type UpdateManifest,
  type SignatureEnvelope,
  type UpdateCheckResponse,
  type NoUpdateCheckResponse,
  type RollBackToEmbeddedResponse,
  type CheckResponse,
} from './manifest/schema';

export {
  signPayload,
  verifyPayload,
  signManifest,
  verifyManifestSignature,
  signRollbackDirective,
  verifyCheckResponse,
  type PublicKeyEntry,
  type SignOptions,
  type VerifyResult,
  type VerifyFailureReason,
  type PolicyFailureReason,
  type CheckResponseExpectations,
  type CheckResponseVerification,
} from './manifest/sign';

export {
  isCompatible,
  type CompatibilityTarget,
  type CompatibilityResult,
  type CompatibilityFailureReason,
} from './compat/compat';

export {
  createInitialSessionState,
  sessionReducer,
  IllegalTransitionError,
  type SessionState,
  type SessionStatus,
  type SessionEvent,
  type SessionError,
} from './state/session';

export {
  createInitialSlotState,
  stage,
  beginProbation,
  promote,
  blacklist,
  discardPending,
  rollbackToPrevious,
  rollbackToEmbedded,
  isBlacklisted,
  isPendingStale,
  MAX_BLACKLIST_ENTRIES,
  recordAcceptedSequence,
  recordDirectiveApplied,
  planBoot,
  SlotTransitionError,
  type SlotState,
  type BundleRef,
  type PendingUpdate,
  type BlacklistEntry,
  type BootPlan,
} from './state/slots';

export { rolloutBucket, isInRollout } from './rollout/bucket';
