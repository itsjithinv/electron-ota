import { describe, expect, it } from 'vitest';

import { CanonicalizationError, canonicalize } from '../src/canonical/jcs';

describe('canonicalize (RFC 8785 JCS)', () => {
  it('serializes primitives', () => {
    expect(canonicalize(null)).toBe('null');
    expect(canonicalize(true)).toBe('true');
    expect(canonicalize(false)).toBe('false');
    expect(canonicalize('hello')).toBe('"hello"');
    expect(canonicalize(42)).toBe('42');
  });

  it('serializes numbers per the ES number-to-string algorithm', () => {
    // Vectors from RFC 8785 §3.2.2.3 / Appendix B.
    expect(canonicalize(1e30)).toBe('1e+30');
    expect(canonicalize(1e-7)).toBe('1e-7');
    expect(canonicalize(0.000001)).toBe('0.000001');
    expect(canonicalize(-0)).toBe('0');
    expect(canonicalize(333333333.3333333)).toBe('333333333.3333333');
    expect(canonicalize(9007199254740996)).toBe('9007199254740996');
  });

  it('sorts object keys by UTF-16 code units', () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    // Uppercase letters sort before lowercase; digits before both.
    expect(canonicalize({ b: 0, A: 0, '1': 0 })).toBe('{"1":0,"A":0,"b":0}');
    // From RFC 8785 §3.2.3: "€" (€, 0x20AC) sorts after "ö" (0x00F6).
    expect(canonicalize({ '€': 0, ö: 0 })).toBe('{"ö":0,"€":0}');
  });

  it('is invariant under key insertion order', () => {
    const a = { channel: 'production', updateId: 'u1', bundle: { url: 'x', sha256: 'y' } };
    const b = { bundle: { sha256: 'y', url: 'x' }, updateId: 'u1', channel: 'production' };
    expect(canonicalize(a)).toBe(canonicalize(b));
  });

  it('escapes strings like JSON.stringify (which matches JCS)', () => {
    expect(canonicalize('a\tb\nc')).toBe('"a\\tb\\nc"');
    expect(canonicalize('\u0000')).toBe('"\\u0000"');
    expect(canonicalize('"quoted"')).toBe('"\\"quoted\\""');
  });

  it('serializes nested arrays and objects', () => {
    expect(canonicalize({ a: [1, 'two', { c: null }], b: {} })).toBe(
      '{"a":[1,"two",{"c":null}],"b":{}}',
    );
  });

  it('rejects values that do not round-trip as JSON', () => {
    expect(() => canonicalize(Number.NaN)).toThrow(CanonicalizationError);
    expect(() => canonicalize(Number.POSITIVE_INFINITY)).toThrow(CanonicalizationError);
    expect(() => canonicalize(undefined)).toThrow(CanonicalizationError);
    expect(() => canonicalize(10n)).toThrow(CanonicalizationError);
    expect(() => canonicalize(new Date())).toThrow(CanonicalizationError);
    expect(() => canonicalize(new Map())).toThrow(CanonicalizationError);
    expect(() => canonicalize({ a: undefined })).toThrow(CanonicalizationError);
    expect(() => canonicalize([undefined])).toThrow(CanonicalizationError);
  });

  it('rejects circular references', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => canonicalize(cyclic)).toThrow(CanonicalizationError);
  });

  it('allows the same object to appear twice without a false cycle', () => {
    const shared = { x: 1 };
    expect(canonicalize({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });
});

describe('lone surrogates (RFC 8785 portability)', () => {
  it('rejects lone surrogates in string values and property names', () => {
    expect(() => canonicalize('\uD800')).toThrow(CanonicalizationError);
    expect(() => canonicalize('trailing high \uD83D')).toThrow(CanonicalizationError);
    expect(() => canonicalize('\uDC00 leading low')).toThrow(CanonicalizationError);
    expect(() => canonicalize({ ['bad\uD800key']: 1 })).toThrow(CanonicalizationError);
    expect(() => canonicalize({ nested: ['ok', '\uDFFF'] })).toThrow(CanonicalizationError);
  });

  it('accepts well-formed astral characters (proper surrogate pairs)', () => {
    expect(canonicalize('emoji 😀 fine')).toBe(JSON.stringify('emoji 😀 fine'));
    expect(canonicalize({ '💾': '𝕊' })).toBe('{"💾":"𝕊"}');
  });
});
