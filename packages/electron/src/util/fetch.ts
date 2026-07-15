import { createRequire } from 'node:module';

import type { FetchLike } from '../source/http-source';

const requireModule = createRequire(import.meta.url);

/**
 * Resolve the fetch implementation for main-process HTTP.
 *
 * `globalThis.fetch` is NOT reliably present in Electron's main process — it
 * depends on the bundled Node version and runtime flags, and is genuinely
 * absent in some Electron builds (where the default would otherwise resolve to
 * `undefined` and every request fails with "fetchImpl is not a function").
 * When the global is missing we fall back to Electron's `net.fetch`, the
 * always-available, proxy- and certificate-aware HTTP client for the main
 * process.
 *
 * Resolution is lazy (evaluated per call, not when the source is constructed)
 * so a late-initialized global still works, and callers can always inject their
 * own via `options.fetchImpl` (which unit tests do, so this never touches
 * Electron under vitest).
 */
export function resolveFetch(explicit?: FetchLike): FetchLike {
  if (explicit) return explicit;
  return async (input, init) => {
    // Prefer Electron's net.fetch when running inside Electron: it is the
    // blessed main-process HTTP client (proxy/cert-aware) and is present even
    // in builds where the main process exposes no global `fetch`. Outside
    // Electron (plain Node, unit tests) require('electron') throws and we use
    // the platform global.
    let net: { fetch?: FetchLike } | undefined;
    try {
      ({ net } = requireModule('electron') as { net?: { fetch?: FetchLike } });
    } catch {
      /* not running inside Electron */
    }
    if (net && typeof net.fetch === 'function') {
      return net.fetch(input, init);
    }
    if (typeof globalThis.fetch === 'function') {
      return globalThis.fetch(input, init);
    }
    throw new TypeError(
      'no fetch implementation available — pass options.fetchImpl (electron.net.fetch and ' +
        'globalThis.fetch are both unavailable)',
    );
  };
}
