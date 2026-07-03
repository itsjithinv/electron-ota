import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { Sha256Stream } from '@electron-ota/core';

import type { FetchLike } from '../source/http-source';
import type { Logger } from '../util/logger';

export class DownloadError extends Error {
  constructor(
    readonly code:
      | 'http-error'
      | 'sha256-mismatch'
      | 'size-exceeded'
      | 'size-mismatch'
      | 'insufficient-disk-space'
      | 'network-error',
    message: string,
  ) {
    super(message);
    this.name = 'DownloadError';
  }
}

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
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as FetchLike);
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

  let response: Response;
  try {
    response = await fetchImpl(url, { headers });
  } catch (error) {
    throw new DownloadError('network-error', `download failed: ${String(error)}`);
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
    await pipeline(
      response.body as unknown as NodeJS.ReadableStream,
      async function* (chunks) {
        for await (const chunk of chunks) {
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
    );
  } catch (error) {
    if (error instanceof DownloadError && error.code === 'size-exceeded') {
      await fs.rm(destFile, { force: true });
      throw error;
    }
    // Connection failures keep the partial for a future resume.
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
}

async function ensureFreeSpace(options: DownloadOptions): Promise<void> {
  const factor = options.freeSpaceFactor ?? 2;
  const getFreeBytes = options.getFreeBytes ?? defaultGetFreeBytes;
  const free = await getFreeBytes(path.dirname(options.destFile));
  // null = unknown (statfs unsupported/failed): proceed rather than brick updates.
  if (free !== null && free < options.expectedSize * factor) {
    throw new DownloadError(
      'insufficient-disk-space',
      `need ${options.expectedSize * factor} free bytes, volume has ${free}`,
    );
  }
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
