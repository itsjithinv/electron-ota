import { describe, expect, it } from 'vitest';

import { deriveKeyId, generateSigningKeyPair, signBytes, verifyBytes } from '../src/crypto/ed25519';
import { Sha256Stream, isSha256Hex, sha256Hex } from '../src/crypto/sha256';

describe('ed25519', () => {
  it('round-trips sign → verify through base64 raw keys', () => {
    const keys = generateSigningKeyPair();
    const data = new TextEncoder().encode('electron-ota test payload');
    const signature = signBytes(data, keys.privateKey);
    expect(verifyBytes(data, signature, keys.publicKey)).toBe(true);
  });

  it('rejects tampered data', () => {
    const keys = generateSigningKeyPair();
    const signature = signBytes(new TextEncoder().encode('original'), keys.privateKey);
    expect(verifyBytes(new TextEncoder().encode('tampered'), signature, keys.publicKey)).toBe(
      false,
    );
  });

  it('rejects a signature from a different key', () => {
    const keysA = generateSigningKeyPair();
    const keysB = generateSigningKeyPair();
    const data = new TextEncoder().encode('payload');
    const signature = signBytes(data, keysA.privateKey);
    expect(verifyBytes(data, signature, keysB.publicKey)).toBe(false);
  });

  it('returns false (never throws) on malformed keys and signatures', () => {
    const keys = generateSigningKeyPair();
    const data = new TextEncoder().encode('payload');
    const signature = signBytes(data, keys.privateKey);
    expect(verifyBytes(data, 'not-base64!!!', keys.publicKey)).toBe(false);
    expect(verifyBytes(data, signature, 'dG9vLXNob3J0')).toBe(false);
  });

  it('derives a stable keyId from the public key', () => {
    const keys = generateSigningKeyPair();
    expect(keys.keyId).toMatch(/^key_[0-9a-f]{16}$/);
    expect(deriveKeyId(keys.publicKey)).toBe(keys.keyId);
  });

  it('generates distinct keypairs', () => {
    expect(generateSigningKeyPair().publicKey).not.toBe(generateSigningKeyPair().publicKey);
  });
});

describe('sha256', () => {
  it('hashes to lowercase hex', () => {
    const digest = sha256Hex('abc');
    expect(digest).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(isSha256Hex(digest)).toBe(true);
    expect(isSha256Hex(digest.toUpperCase())).toBe(false);
  });

  it('streams to the same digest as a single buffer', () => {
    const chunks = ['electron', '-', 'ota'];
    const stream = new Sha256Stream();
    for (const chunk of chunks) stream.update(chunk);
    expect(stream.digestHex()).toBe(sha256Hex(chunks.join('')));
    expect(stream.bytesHashed).toBe(Buffer.byteLength(chunks.join('')));
  });

  it('refuses updates after digesting', () => {
    const stream = new Sha256Stream();
    stream.update('x');
    stream.digestHex();
    expect(() => stream.update('y')).toThrow();
    // Repeated digest reads are fine.
    expect(stream.digestHex()).toBe(sha256Hex('x'));
  });
});
