import { resolveFetch } from '../util/fetch';
import type { Logger } from '../util/logger';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CheckFetchResult {
  /** Parsed JSON exactly as received — signature verification needs raw shape. */
  raw: unknown;
  /** URL the manifest was fetched from; relative bundle URLs resolve against it. */
  manifestUrl: string;
}

export interface ManifestSource {
  fetchCheckResponse(options?: {
    timeoutMs?: number;
    /** Optional device enrichment (deviceId, appVersion, currentUpdateId).
     *  Static hosts ignore query strings; cloud hosts use them for rollout
     *  bucketing and adoption metrics. */
    query?: Record<string, string>;
  }): Promise<CheckFetchResult>;
}

export interface HttpManifestSourceOptions {
  updateUrl: string;
  channel: string;
  runtimeVersion: string;
  platform: string;
  arch: string;
  fetchImpl?: FetchLike;
  logger: Logger;
  defaultTimeoutMs?: number;
}

/**
 * Static-layout manifest source (docs/protocol.md §7):
 *   <updateUrl>/<channel>/<platform>/<arch>/<runtimeVersion>/manifest.json
 * Works against any static file host or the future cloud API — no auth, no
 * cloud assumptions. Sends If-None-Match and reuses the cached body on 304.
 */
export function createHttpManifestSource(options: HttpManifestSourceOptions): ManifestSource {
  const fetchImpl = resolveFetch(options.fetchImpl);
  const base = options.updateUrl.replace(/\/+$/, '');
  const manifestUrl = [
    base,
    encodeURIComponent(options.channel),
    encodeURIComponent(options.platform),
    encodeURIComponent(options.arch),
    encodeURIComponent(options.runtimeVersion),
    'manifest.json',
  ].join('/');

  let cachedEtag: string | null = null;
  let cachedBody: unknown = null;

  return {
    async fetchCheckResponse(fetchOptions) {
      const timeoutMs = fetchOptions?.timeoutMs ?? options.defaultTimeoutMs ?? 15_000;
      const headers: Record<string, string> = { accept: 'application/json' };
      if (cachedEtag !== null && cachedBody !== null) headers['if-none-match'] = cachedEtag;

      let requestUrl = manifestUrl;
      if (fetchOptions?.query && Object.keys(fetchOptions.query).length > 0) {
        requestUrl = `${manifestUrl}?${new URLSearchParams(fetchOptions.query).toString()}`;
      }
      const response = await fetchImpl(requestUrl, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (response.status === 304 && cachedBody !== null) {
        options.logger.debug('manifest not modified (304)');
        return { raw: cachedBody, manifestUrl };
      }
      if (!response.ok) {
        throw new Error(`manifest fetch failed: HTTP ${response.status} for ${manifestUrl}`);
      }

      const raw: unknown = await response.json();
      const etag = response.headers.get('etag');
      cachedEtag = etag;
      cachedBody = etag !== null ? raw : null;
      return { raw, manifestUrl };
    },
  };
}
