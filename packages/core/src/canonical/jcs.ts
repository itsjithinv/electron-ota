/**
 * RFC 8785 (JSON Canonicalization Scheme) serializer.
 *
 * Signatures in the electron-ota protocol are computed over the JCS form of a
 * payload, so two independent implementations (CLI signer, SDK verifier, cloud
 * re-verifier) must byte-for-byte agree. JSON.stringify already implements the
 * RFC's string escaping and ES number serialization; what JCS adds is key
 * sorting by UTF-16 code units and a hard rejection of anything that does not
 * round-trip as plain JSON.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

export class CanonicalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalizationError';
  }
}

/**
 * A high surrogate not followed by a low one, or a low surrogate not preceded
 * by a high one. Such strings are not valid Unicode: Node's JSON.stringify
 * escapes them, but other JCS implementations (Go, Java) reject or replace
 * them, so a payload containing one would sign here and fail verification
 * elsewhere. Consistent with this module's "hard rejection of anything that
 * does not round-trip" philosophy, we refuse at sign time.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertWellFormed(s: string, what: string): void {
  if (LONE_SURROGATE.test(s)) {
    throw new CanonicalizationError(
      `${what} contains a lone surrogate (invalid Unicode) and cannot be canonicalized portably`,
    );
  }
}

export function canonicalize(value: unknown): string {
  return serialize(value, new Set());
}

export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(value));
}

function serialize(value: unknown, seen: Set<object>): string {
  if (value === null) return 'null';

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new CanonicalizationError(`non-finite number cannot be canonicalized: ${value}`);
      }
      // JSON.stringify implements the ES Number::toString algorithm required
      // by RFC 8785 (including -0 -> "0").
      return JSON.stringify(value);
    case 'string':
      assertWellFormed(value, 'string value');
      return JSON.stringify(value);
    case 'undefined':
    case 'function':
    case 'symbol':
    case 'bigint':
      throw new CanonicalizationError(`${typeof value} cannot be canonicalized`);
  }

  if (seen.has(value)) {
    throw new CanonicalizationError('circular reference cannot be canonicalized');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => serialize(item, seen));
      return `[${items.join(',')}]`;
    }

    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new CanonicalizationError(
        'only plain objects can be canonicalized (Date, Map, class instances are ambiguous)',
      );
    }

    // Default Array.prototype.sort compares by UTF-16 code units, which is
    // exactly the key ordering RFC 8785 requires.
    const keys = Object.keys(value).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const propertyValue = (value as Record<string, unknown>)[key];
      if (propertyValue === undefined) {
        throw new CanonicalizationError(
          `property "${key}" is undefined; drop it or use null before signing`,
        );
      }
      assertWellFormed(key, `property name ${JSON.stringify(key)}`);
      entries.push(`${JSON.stringify(key)}:${serialize(propertyValue, seen)}`);
    }
    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}
