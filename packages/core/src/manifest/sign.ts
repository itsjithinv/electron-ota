/**
 * Signing and verification of protocol payloads.
 *
 * Verification always operates on the payload AS RECEIVED (the raw parsed
 * JSON), not on a schema-parsed copy: a future protocol version may add fields
 * this client does not know about, and stripping them before canonicalizing
 * would break the signature. Schema validation happens after the signature
 * checks out.
 */
import { canonicalBytes } from '../canonical/jcs';
import { signBytes, verifyBytes } from '../crypto/ed25519';
import {
  rollBackToEmbeddedResponseSchema,
  updateManifestSchema,
  type CheckResponse,
  type RollBackToEmbeddedResponse,
  type SignatureEnvelope,
  type UpdateManifest,
} from './schema';

export interface PublicKeyEntry {
  keyId: string;
  /** base64 raw Ed25519 public key */
  publicKey: string;
}

export interface SignOptions {
  keyId: string;
  /** base64 raw Ed25519 private seed */
  privateKey: string;
}

export type VerifyFailureReason =
  'unknown-key' | 'unsupported-algorithm' | 'bad-signature' | 'malformed-payload';

export type VerifyResult =
  { ok: true; keyId: string } | { ok: false; reason: VerifyFailureReason; message?: string };

export function signPayload(payload: unknown, options: SignOptions): SignatureEnvelope {
  return {
    keyId: options.keyId,
    algorithm: 'ed25519',
    signature: signBytes(canonicalBytes(payload), options.privateKey),
  };
}

export function verifyPayload(
  payload: unknown,
  envelope: SignatureEnvelope,
  trustedKeys: readonly PublicKeyEntry[],
): VerifyResult {
  if (envelope.algorithm !== 'ed25519') {
    return { ok: false, reason: 'unsupported-algorithm' };
  }
  const key = trustedKeys.find((entry) => entry.keyId === envelope.keyId);
  if (!key) {
    return { ok: false, reason: 'unknown-key', message: `no trusted key "${envelope.keyId}"` };
  }
  let bytes: Uint8Array;
  try {
    bytes = canonicalBytes(payload);
  } catch (error) {
    return { ok: false, reason: 'malformed-payload', message: (error as Error).message };
  }
  if (!verifyBytes(bytes, envelope.signature, key.publicKey)) {
    return { ok: false, reason: 'bad-signature' };
  }
  return { ok: true, keyId: envelope.keyId };
}

export function signManifest(manifest: UpdateManifest, options: SignOptions): SignatureEnvelope {
  return signPayload(manifest, options);
}

/**
 * @param rawManifest the manifest exactly as received over the wire,
 *   including any fields unknown to this client.
 */
export function verifyManifestSignature(
  rawManifest: unknown,
  envelope: SignatureEnvelope,
  trustedKeys: readonly PublicKeyEntry[],
): VerifyResult {
  return verifyPayload(rawManifest, envelope, trustedKeys);
}

/** Directives are signed over the response object minus its `signature` field. */
export function signRollbackDirective(
  directive: Omit<RollBackToEmbeddedResponse, 'signature'>,
  options: SignOptions,
): SignatureEnvelope {
  return signPayload(directive, options);
}

/**
 * Response-level policy failures: the payload is authentic (signature
 * verified) but must still be refused — wrong scope, or older than something
 * this device has already accepted.
 */
export type PolicyFailureReason =
  | 'channel-mismatch'
  | 'project-mismatch'
  | 'stale-sequence'
  | 'directive-expired'
  | 'directive-replayed';

/**
 * What the verifying device knows about itself. Every field is optional so
 * callers can adopt checks incrementally, but the SDK is expected to pass all
 * of them: a validly-signed payload for another channel or project, with a
 * sequence lower than one already accepted, or an expired/replayed directive
 * is rejected even though the signature is good.
 */
export interface CheckResponseExpectations {
  channel?: string;
  projectId?: string;
  /** Highest manifest sequence this device has accepted (equal is allowed — same deployment re-offered). */
  lastAcceptedSequence?: number;
  /** `issuedAt` of the last rollback directive this device applied; anything at or before it is a replay. */
  lastDirectiveIssuedAt?: string;
  /** Wall-clock "now" (ISO 8601), used only to evaluate directive expiry. Core takes no clock of its own. */
  now?: string;
}

export type CheckResponseVerification =
  | { ok: true; response: CheckResponse }
  | {
      ok: false;
      reason: VerifyFailureReason | PolicyFailureReason | 'invalid-response';
      message?: string;
    };

/**
 * Full inbound pipeline for a check response: verify the signature over the
 * raw payload first, then schema-validate, then apply scope/freshness policy.
 * `noUpdate` responses carry no signature — they grant nothing, and requiring
 * one would make static hosting of "nothing new" awkward. Unknown response
 * types are treated as `noUpdate` (protocol §5, forward compatibility).
 */
export function verifyCheckResponse(
  raw: unknown,
  trustedKeys: readonly PublicKeyEntry[],
  expectations: CheckResponseExpectations = {},
): CheckResponseVerification {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid-response', message: 'response must be a JSON object' };
  }
  const candidate = raw as Record<string, unknown>;
  const type = candidate['type'];

  if (type === 'update') {
    const envelope = parseEnvelope(candidate['signature']);
    if (!envelope) {
      return { ok: false, reason: 'invalid-response', message: 'missing signature envelope' };
    }
    const verdict = verifyManifestSignature(candidate['manifest'], envelope, trustedKeys);
    if (!verdict.ok) return verdict;
    const parsedManifest = updateManifestSchema.safeParse(candidate['manifest']);
    if (!parsedManifest.success) {
      return { ok: false, reason: 'invalid-response', message: parsedManifest.error.message };
    }
    const rejection = applyManifestPolicy(parsedManifest.data, expectations);
    if (rejection) return rejection;
    return {
      ok: true,
      response: { type: 'update', manifest: parsedManifest.data, signature: envelope },
    };
  }

  if (type === 'rollBackToEmbedded') {
    const envelope = parseEnvelope(candidate['signature']);
    if (!envelope) {
      return { ok: false, reason: 'invalid-response', message: 'missing signature envelope' };
    }
    const { signature: _signature, ...unsigned } = candidate;
    const verdict = verifyPayload(unsigned, envelope, trustedKeys);
    if (!verdict.ok) return verdict;
    const parsed = rollBackToEmbeddedResponseSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, reason: 'invalid-response', message: parsed.error.message };
    }
    const rejection = applyDirectivePolicy(parsed.data, expectations);
    if (rejection) return rejection;
    return { ok: true, response: parsed.data };
  }

  if (type === 'noUpdate') {
    return { ok: true, response: { type: 'noUpdate' } };
  }

  // Protocol §5: a response type this client does not know grants nothing and
  // must degrade to "nothing new", not to an error.
  if (typeof type === 'string' && type.length > 0) {
    return { ok: true, response: { type: 'noUpdate' } };
  }
  return { ok: false, reason: 'invalid-response', message: 'missing response type' };
}

function applyManifestPolicy(
  manifest: UpdateManifest,
  expectations: CheckResponseExpectations,
): CheckResponseVerification | null {
  if (expectations.channel !== undefined && manifest.channel !== expectations.channel) {
    return {
      ok: false,
      reason: 'channel-mismatch',
      message: `manifest is for channel "${manifest.channel}", this client follows "${expectations.channel}"`,
    };
  }
  if (expectations.projectId !== undefined && manifest.projectId !== expectations.projectId) {
    return {
      ok: false,
      reason: 'project-mismatch',
      message: `manifest is for project "${manifest.projectId}", this client is "${expectations.projectId}"`,
    };
  }
  if (
    expectations.lastAcceptedSequence !== undefined &&
    manifest.sequence < expectations.lastAcceptedSequence
  ) {
    return {
      ok: false,
      reason: 'stale-sequence',
      message: `manifest sequence ${manifest.sequence} is older than the last accepted ${expectations.lastAcceptedSequence}`,
    };
  }
  return null;
}

function applyDirectivePolicy(
  directive: RollBackToEmbeddedResponse,
  expectations: CheckResponseExpectations,
): CheckResponseVerification | null {
  if (expectations.channel !== undefined && directive.channel !== expectations.channel) {
    return {
      ok: false,
      reason: 'channel-mismatch',
      message: `directive is for channel "${directive.channel}", this client follows "${expectations.channel}"`,
    };
  }
  if (expectations.projectId !== undefined && directive.projectId !== expectations.projectId) {
    return {
      ok: false,
      reason: 'project-mismatch',
      message: `directive is for project "${directive.projectId}", this client is "${expectations.projectId}"`,
    };
  }
  if (
    expectations.lastDirectiveIssuedAt !== undefined &&
    Date.parse(directive.parameters.issuedAt) <= Date.parse(expectations.lastDirectiveIssuedAt)
  ) {
    return {
      ok: false,
      reason: 'directive-replayed',
      message: `directive issuedAt ${directive.parameters.issuedAt} was already applied`,
    };
  }
  if (
    expectations.now !== undefined &&
    Date.parse(directive.parameters.expiresAt) <= Date.parse(expectations.now)
  ) {
    return {
      ok: false,
      reason: 'directive-expired',
      message: `directive expired at ${directive.parameters.expiresAt}`,
    };
  }
  return null;
}

function parseEnvelope(value: unknown): SignatureEnvelope | null {
  const parsed = signatureEnvelopeSafeParse(value);
  return parsed ?? null;
}

function signatureEnvelopeSafeParse(value: unknown): SignatureEnvelope | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v['algorithm'] !== 'ed25519') return null;
  if (typeof v['keyId'] !== 'string' || typeof v['signature'] !== 'string') return null;
  return { keyId: v['keyId'], algorithm: 'ed25519', signature: v['signature'] };
}
