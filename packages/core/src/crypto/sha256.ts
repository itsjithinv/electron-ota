import { createHash } from 'node:crypto';

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export function isSha256Hex(value: string): boolean {
  return SHA256_HEX_PATTERN.test(value);
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Incremental sha256 for verifying downloads as bytes stream in, so the SDK
 * never has to buffer a whole bundle in memory before checking integrity.
 */
export class Sha256Stream {
  #hash = createHash('sha256');
  #bytesHashed = 0;
  #digest: string | null = null;

  update(chunk: Uint8Array | string): this {
    if (this.#digest !== null) {
      throw new Error('Sha256Stream already digested');
    }
    this.#hash.update(chunk);
    this.#bytesHashed +=
      typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.byteLength;
    return this;
  }

  digestHex(): string {
    this.#digest ??= this.#hash.digest('hex');
    return this.#digest;
  }

  get bytesHashed(): number {
    return this.#bytesHashed;
  }
}
