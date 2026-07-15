import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import { Sha256Stream } from '@electron-ota/core';

import type { FetchLike } from '../source/http-source';
import { resolveFetch } from '../util/fetch';
import type { Logger } from '../util/logger';

export class DownloadError extends Error {
  constructor(
    readonly code:
      | 'http-error'
      | 'sha256-mismatch'
      | 'size-exceeded'
      | 'size-mismatch'
      | 'insufficient-disk-space'
      | 'network-error'
      | 'aborted'
      | 'stall-timeout',
    message: string,
  ) {
    super(message);
    this.name = 'DownloadError';
  }
}

export const DEFAULT_STALL_TIMEOUT_MS = 30_000;

export interface DownloadOptions {
  url: string;
  expectedSha256: string;
  expectedSize: number;
  destFile: string;
  fetchImpl?: FetchLike;
  logger: Logger;
  onProgress?: (bytesDownloaded: number, totalBytes: number) => void;
  /** Injectable for tests; defaults to fs.statfs on the destination volume. */
  getFreeBytes?: (dir: string) => Promise<number | null>;
  /** Free space required as a multiple of bundle size. Default 2. */
  freeSpaceFactor?: number;
  /**
   * The decompressed-size cap the extractor will enforce for this bundle
   * (`max(500 MB, 20× compressed)` by default). The free-space check reserves
   * enough room for BOTH the compressed download and the decompressed output,
   * so a bundle whose extraction cannot possibly fit is rejected before it is
   * pointlessly downloaded, and a legitimate large bundle has room to extract.
   */
  maxDecompressedBytes?: number;
  /**
   * External cancellation (cancelDownload()). Aborting keeps the `.partial`
   * on disk — the next attempt re-hashes and resumes it.
   */
  signal?: AbortSignal;
  /**
   * Stall watchdog: abort when no bytes arrive for this long (a proxy or AV
   * can hang a socket silently forever). Reset on every chunk.
   * Default 30_000.
   */
  stallTimeoutMs?: number;
}

/**
 * Downloads a bundle to `<updateId>.zip.partial`, hashing while streaming.
 * If a partial file exists, its bytes are re-hashed and a Range request
 * resumes where it stopped (servers answering 200 restart cleanly). The
 * partial only ever becomes a real artifact after the sha256 matches — a
 * mismatch deletes it and fails, per the "never execute unverified bytes"
 * rule. Returns the verified file path.
 */
export async function downloadBundle(options: DownloadOptions): Promise<string> {
  const { url, expectedSha256, expectedSize, destFile, logger } = options;
  const fetchImpl = resolveFetch(options.fetchImpl);
  await fs.mkdir(path.dirname(destFile), { recursive: true });

  await ensureFreeSpace(options);

  // Re-hash any existing partial bytes so the streaming hash always covers
  // the whole file, resumed or not.
  const hash = new Sha256Stream();
  let offset = 0;
  const existing = await statSize(destFile);
  if (existing !== null && existing > 0 && existing < expectedSize) {
    for await (const chunk of createReadStream(destFile)) hash.update(chunk as Buffer);
    offset = existing;
    logger.info('resuming download', { offset, expectedSize });
  } else if (existing !== null) {
    await fs.rm(destFile, { force: true });
  }

  const headers: Record<string, string> = {};
  if (offset > 0) headers['range'] = `bytes=${offset}-`;

  // Abort plumbing: one internal controller fans in the caller's signal
  // (cancelDownload()) and the stall watchdog, and is wired through both the
  // fetch and the stream pipeline. An abort keeps the partial file — resume
  // re-hashes it on the next attempt.
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const aborter = new AbortController();
  let stalled = false;
  const armStallTimer = (): NodeJS.Timeout => {
    const timer = setTimeout(() => {
      stalled = true;
      aborter.abort();
    }, stallTimeoutMs);
    timer.unref?.();
    return timer;
  };
  let stallTimer = armStallTimer();
  const onCallerAbort = () => aborter.abort();
  if (options.signal?.aborted) aborter.abort();
  else options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const abortError = (): DownloadError | null => {
    if (stalled) {
      return new DownloadError(
        'stall-timeout',
        `download stalled: no data received for ${stallTimeoutMs}ms`,
      );
    }
    if (aborter.signal.aborted) return new DownloadError('aborted', 'download aborted by caller');
    return null;
  };

  try {
    let response: Response;
    try {
      response = await fetchImpl(url, { headers, signal: aborter.signal });
    } catch (error) {
      throw abortError() ?? new DownloadError('network-error', `download failed: ${String(error)}`);
    }

    let append = false;
    if (response.status === 206 && offset > 0) {
      append = true;
    } else if (response.status === 200) {
      if (offset > 0) {
        // Server ignored the Range request — restart from scratch.
        logger.info('server does not support ranges; restarting download');
        await fs.rm(destFile, { force: true });
        offset = 0;
        return downloadBundle({ ...options, getFreeBytes: async () => null });
      }
    } else {
      throw new DownloadError('http-error', `download failed: HTTP ${response.status} for ${url}`);
    }
    if (response.body === null) {
      throw new DownloadError('network-error', 'download failed: empty response body');
    }

    let bytesDownloaded = offset;
    const out = createWriteStream(destFile, { flags: append ? 'a' : 'w' });
    try {
      // Readable.fromWeb (not the web stream directly): pipeline's abort only
      // reliably tears down Node streams — a web-stream source whose fetch
      // ignores the signal would leave the pipeline hanging forever.
      await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
        async function* (chunks) {
          for await (const chunk of chunks) {
            clearTimeout(stallTimer);
            stallTimer = armStallTimer();
            const buffer = chunk as Buffer;
            bytesDownloaded += buffer.byteLength;
            if (bytesDownloaded > expectedSize) {
              throw new DownloadError(
                'size-exceeded',
                `server sent more than the manifest's ${expectedSize} bytes`,
              );
            }
            hash.update(buffer);
            options.onProgress?.(bytesDownloaded, expectedSize);
            yield buffer;
          }
        },
        out,
        { signal: aborter.signal },
      );
    } catch (error) {
      if (error instanceof DownloadError && error.code === 'size-exceeded') {
        await fs.rm(destFile, { force: true });
        throw error;
      }
      // Stall/cancel keep the partial for a future resume, exactly like any
      // dropped connection.
      const aborted = abortError();
      if (aborted) throw aborted;
      throw error instanceof DownloadError
        ? error
        : new DownloadError('network-error', `download interrupted: ${String(error)}`);
    }

    if (bytesDownloaded !== expectedSize) {
      // Short body with a clean end: keep the partial, let the caller retry/resume.
      throw new DownloadError(
        'size-mismatch',
        `download ended at ${bytesDownloaded} of ${expectedSize} bytes`,
      );
    }

    const digest = hash.digestHex();
    if (digest !== expectedSha256) {
      await fs.rm(destFile, { force: true });
      throw new DownloadError(
        'sha256-mismatch',
        `bundle hash ${digest} does not match manifest ${expectedSha256}`,
      );
    }

    return destFile;
  } finally {
    clearTimeout(stallTimer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}

async function ensureFreeSpace(options: DownloadOptions): Promise<void> {
  const factor = options.freeSpaceFactor ?? 2;
  const getFreeBytes = options.getFreeBytes ?? defaultGetFreeBytes;
  const free = await getFreeBytes(path.dirname(options.destFile));
  if (free === null) return; // unknown (statfs unsupported/failed): proceed rather than brick updates.
  // Room for the compressed download itself (factor covers the .partial plus
  // the rename slack) AND for the bytes extraction will write. We don't know
  // the real decompressed size yet, so we reserve the smaller of the extractor
  // cap and factor×compressed: an honest bundle extracts to something in the
  // same order as its download (so factor×compressed is the realistic figure
  // and we don't demand a machine hold the whole worst-case cap), while an
  // explicitly-tightened low cap makes the reservation drop to the cap — a
  // bundle whose extraction can't fit is then refused before it downloads for
  // nothing. Kept consistent with extract.ts's cap policy.
  const decompressedReserve = Math.min(
    resolveDecompressedCap(options.expectedSize, options.maxDecompressedBytes),
    options.expectedSize * factor,
  );
  const required = options.expectedSize * factor + decompressedReserve;
  if (free < required) {
    throw new DownloadError(
      'insufficient-disk-space',
      `need ${required} free bytes, volume has ${free}`,
    );
  }
}

/**
 * The decompressed cap the extractor will enforce for a bundle of this
 * compressed size. Kept in sync with extract.ts's `resolveMaxDecompressedBytes`
 * default of `max(500 MB, 20× compressed)`.
 */
function resolveDecompressedCap(compressedSize: number, override?: number): number {
  if (override !== undefined) return override;
  return Math.max(500 * 1024 * 1024, compressedSize * 20);
}

async function defaultGetFreeBytes(dir: string): Promise<number | null> {
  try {
    const stats = await fs.statfs(dir);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

async function statSize(file: string): Promise<number | null> {
  try {
    return (await fs.stat(file)).size;
  } catch {
    return null;
  }
}
