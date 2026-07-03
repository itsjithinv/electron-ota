/**
 * Ed25519 signing via node:crypto — no native dependencies.
 *
 * Keys travel as base64 of the raw 32-byte values (public key / private seed),
 * which keeps them copy-pasteable into app config and CI secrets. node:crypto
 * only accepts DER, so we wrap/unwrap with the fixed ASN.1 prefixes for
 * Ed25519 (RFC 8410): the raw key is always the trailing 32 bytes.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';

import { sha256Hex } from './sha256';

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const RAW_KEY_LENGTH = 32;

export interface SigningKeyPair {
  keyId: string;
  /** base64 of the raw 32-byte Ed25519 public key */
  publicKey: string;
  /** base64 of the raw 32-byte Ed25519 private seed — never ship this in an app */
  privateKey: string;
}

export function generateSigningKeyPair(): SigningKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPublic = publicKey.export({ type: 'spki', format: 'der' }).subarray(-RAW_KEY_LENGTH);
  const rawSeed = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-RAW_KEY_LENGTH);
  const publicKeyBase64 = Buffer.from(rawPublic).toString('base64');
  return {
    keyId: deriveKeyId(publicKeyBase64),
    publicKey: publicKeyBase64,
    privateKey: Buffer.from(rawSeed).toString('base64'),
  };
}

/** Stable identifier derived from the public key: `key_` + first 16 hex chars of sha256. */
export function deriveKeyId(publicKeyBase64: string): string {
  return `key_${sha256Hex(decodeRawKey(publicKeyBase64, 'public')).slice(0, 16)}`;
}

export function signBytes(data: Uint8Array, privateKeyBase64: string): string {
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, decodeRawKey(privateKeyBase64, 'private')]),
    format: 'der',
    type: 'pkcs8',
  });
  return sign(null, data, key).toString('base64');
}

/** Returns false for any malformed key or signature rather than throwing. */
export function verifyBytes(
  data: Uint8Array,
  signatureBase64: string,
  publicKeyBase64: string,
): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.concat([SPKI_PREFIX, decodeRawKey(publicKeyBase64, 'public')]),
      format: 'der',
      type: 'spki',
    });
    return verify(null, data, key, Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

function decodeRawKey(base64: string, kind: 'public' | 'private'): Buffer {
  const raw = Buffer.from(base64, 'base64');
  if (raw.length !== RAW_KEY_LENGTH) {
    throw new Error(
      `invalid ${kind} key: expected ${RAW_KEY_LENGTH} raw bytes base64-encoded, got ${raw.length}`,
    );
  }
  return raw;
}
