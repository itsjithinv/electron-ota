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
  checkResponseSchema,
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

export type CheckResponseVerification =
  | { ok: true; response: CheckResponse }
  | { ok: false; reason: VerifyFailureReason | 'invalid-response'; message?: string };

/**
 * Full inbound pipeline for a check response: verify the signature over the
 * raw payload first, then schema-validate. `noUpdate` responses carry no
 * signature — they grant nothing, and requiring one would make static hosting
 * of "nothing new" awkward.
 */
export function verifyCheckResponse(
  raw: unknown,
  trustedKeys: readonly PublicKeyEntry[],
): CheckResponseVerification {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid-response', message: 'response must be a JSON object' };
  }
  const candidate = raw as Record<string, unknown>;

  if (candidate['type'] === 'update') {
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
    return {
      ok: true,
      response: { type: 'update', manifest: parsedManifest.data, signature: envelope },
    };
  }

  if (candidate['type'] === 'rollBackToEmbedded') {
    const envelope = parseEnvelope(candidate['signature']);
    if (!envelope) {
      return { ok: false, reason: 'invalid-response', message: 'missing signature envelope' };
    }
    const { signature: _signature, ...unsigned } = candidate;
    const verdict = verifyPayload(unsigned, envelope, trustedKeys);
    if (!verdict.ok) return verdict;
  }

  const parsed = checkResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid-response', message: parsed.error.message };
  }
  return { ok: true, response: parsed.data };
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
