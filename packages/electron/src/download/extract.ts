import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { isSafeRelativePath } from '@electron-ota/core';
import yauzl from 'yauzl';

import { withRetries, type RetryOptions } from '../util/retry';

export class ExtractionError extends Error {
  constructor(
    readonly code: 'unsafe-path' | 'symlink' | 'zip-error' | 'escape',
    message: string,
  ) {
    super(message);
    this.name = 'ExtractionError';
  }
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/**
 * Extracts a verified bundle zip with a hostile-archive posture:
 * - entry names must be safe relative paths (no `..`, `\`, absolute, drive letters)
 * - symlink entries are rejected outright (no symlink may exist inside a bundle)
 * - every resolved destination must stay inside `destDir` (checked again on
 *   the real path, independent of the name validation)
 * - writes retry with backoff on EBUSY/EPERM for Windows antivirus locks
 * Bundle contents are opaque bytes: nothing is parsed or transformed.
 */
export async function extractZipSafely(
  zipFile: string,
  destDir: string,
  retryOptions?: RetryOptions,
): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const root = path.resolve(destDir);

  const zip = await openZip(zipFile);
  try {
    for (;;) {
      const entry = await nextEntry(zip);
      if (entry === null) break;

      const rawName = entry.fileName;
      const isDirectory = rawName.endsWith('/');
      const name = isDirectory ? rawName.slice(0, -1) : rawName;

      if (!isSafeRelativePath(name)) {
        throw new ExtractionError('unsafe-path', `zip entry has unsafe path: ${rawName}`);
      }
      const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
      if ((mode & S_IFMT) === S_IFLNK) {
        throw new ExtractionError('symlink', `zip entry is a symlink: ${rawName}`);
      }

      const dest = path.resolve(root, name);
      if (dest !== root && !dest.startsWith(root + path.sep)) {
        throw new ExtractionError('escape', `zip entry escapes destination: ${rawName}`);
      }

      if (isDirectory) {
        await fs.mkdir(dest, { recursive: true });
        continue;
      }

      await fs.mkdir(path.dirname(dest), { recursive: true });
      await withRetries(async () => {
        const readStream = await openEntryStream(zip, entry);
        await pipeline(readStream, createWriteStream(dest));
      }, retryOptions);
    }
  } finally {
    zip.close();
  }
}

function openZip(zipFile: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    // strictFileNames makes yauzl reject backslashes in entry names instead
    // of silently converting them — one more layer before our own validation.
    yauzl.open(
      zipFile,
      { lazyEntries: true, autoClose: false, strictFileNames: true },
      (error, zip) => {
        if (error) reject(new ExtractionError('zip-error', `cannot open zip: ${error.message}`));
        else resolve(zip);
      },
    );
  });
}

function nextEntry(zip: yauzl.ZipFile): Promise<yauzl.Entry | null> {
  return new Promise((resolve, reject) => {
    const onEntry = (entry: yauzl.Entry) => {
      cleanup();
      resolve(entry);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(new ExtractionError('zip-error', `zip read failed: ${error.message}`));
    };
    const cleanup = () => {
      zip.removeListener('entry', onEntry);
      zip.removeListener('end', onEnd);
      zip.removeListener('error', onError);
    };
    zip.on('entry', onEntry);
    zip.on('end', onEnd);
    zip.on('error', onError);
    zip.readEntry();
  });
}

function openEntryStream(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error) reject(new ExtractionError('zip-error', `cannot read entry: ${error.message}`));
      else resolve(stream);
    });
  });
}
