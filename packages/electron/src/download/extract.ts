import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { isSafeRelativePath } from '@electron-ota/core';
import yauzl from 'yauzl';

import { isTransientFsError, withRetries, type RetryOptions } from '../util/retry';

export class ExtractionError extends Error {
  constructor(
    readonly code: 'unsafe-path' | 'symlink' | 'zip-error' | 'escape' | 'too-large' | 'duplicate',
    message: string,
  ) {
    super(message);
    this.name = 'ExtractionError';
  }
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** 500 MB. */
const DEFAULT_ABSOLUTE_CAP = 500 * 1024 * 1024;
/** Decompressed budget granted as a multiple of the compressed zip size. */
const DEFAULT_COMPRESSED_MULTIPLE = 20;

/**
 * Resolve the decompressed-size cap for a bundle.
 *
 * A renderer bundle is a signed zip, but signing only proves *who* published
 * it — not that the *content* is safe. A pathological or buggy bundle (a
 * 100 MB zip inflating to 50 GB) would fill the user's disk to zero during
 * extraction, and for an accounting app a full disk can corrupt the live
 * database. So we cap total decompressed output independently of the
 * signature.
 *
 * Default policy: `max(500 MB, 20× compressed zip size)`.
 *  - The 500 MB floor is generous for a renderer bundle (JS/CSS/images/fonts)
 *    while still bounding worst-case disk use to something a user can recover
 *    from; a legitimate renderer bundle is nowhere near this.
 *  - The 20× multiple lets a genuinely large-but-compressible bundle through
 *    (typical web assets compress well below 20:1), while the multiple itself
 *    is the classic zip-bomb signal: bombs achieve ratios in the thousands, so
 *    anything past 20× is rejected outright. We do NOT add a separate
 *    per-entry ratio check — the absolute floor plus the whole-archive
 *    multiple already bounds total output, which is the resource we actually
 *    care about, and a per-entry ratio adds false-positives on small highly
 *    compressible files without tightening the real bound.
 */
export function resolveMaxDecompressedBytes(
  compressedZipSize: number,
  maxDecompressedBytes?: number,
): number {
  if (maxDecompressedBytes !== undefined) return maxDecompressedBytes;
  return Math.max(DEFAULT_ABSOLUTE_CAP, compressedZipSize * DEFAULT_COMPRESSED_MULTIPLE);
}

export interface ExtractOptions {
  /** Retry policy for the per-entry write (Windows AV EBUSY/EPERM locks). */
  retry?: RetryOptions;
  /**
   * Hard ceiling on the *total* decompressed bytes written across all entries.
   * When omitted it is derived from the zip's own size via
   * {@link resolveMaxDecompressedBytes} (`max(500 MB, 20× compressed size)`).
   */
  maxDecompressedBytes?: number;
}

/**
 * Extracts a verified bundle zip with a hostile-archive posture:
 * - entry names must be safe relative paths (no `..`, `\`, absolute, drive letters)
 * - symlink entries are rejected outright (no symlink may exist inside a bundle)
 * - every resolved destination must stay inside `destDir` (checked again on
 *   the real path, independent of the name validation)
 * - two entries that normalize to the same output path are rejected (a
 *   last-writer-wins overwrite is a tampering/ambiguity signal, not something
 *   a legitimate bundle ever contains)
 * - total decompressed output is capped (zip-bomb / runaway-disk protection),
 *   enforced BOTH from the declared central-directory sizes (a fast reject
 *   before any byte is written) AND from the actual bytes streamed out (the
 *   declared sizes are attacker-controllable metadata; the streaming counter
 *   is the real protection and aborts mid-extraction)
 * - writes retry with backoff on EBUSY/EPERM for Windows antivirus locks
 * Bundle contents are opaque bytes: nothing is parsed or transformed.
 *
 * On any rejection the caller (updater) rms the destination directory, so a
 * partial extraction never survives and the failure surfaces as verify-failed.
 */
export async function extractZipSafely(
  zipFile: string,
  destDir: string,
  options?: ExtractOptions,
): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const root = path.resolve(destDir);

  const compressedZipSize = await zipFileSize(zipFile);
  const maxDecompressedBytes = resolveMaxDecompressedBytes(
    compressedZipSize,
    options?.maxDecompressedBytes,
  );

  const zip = await openZip(zipFile);
  try {
    // Pass 1 — cheap pre-check off the central directory. Sum the declared
    // uncompressed sizes and reject before writing anything. This is only a
    // fast fail: the sizes are metadata an attacker controls, so it is NOT the
    // real safeguard (pass 2 is), but it avoids inflating a bomb we can already
    // see is oversized. It also collects the entries so we can dedupe names.
    const entries: yauzl.Entry[] = [];
    const seen = new Set<string>();
    let declaredTotal = 0;
    for (;;) {
      const entry = await nextEntry(zip);
      if (entry === null) break;
      entries.push(entry);

      const rawName = entry.fileName;
      const isDirectory = rawName.endsWith('/');
      const name = isDirectory ? rawName.slice(0, -1) : rawName;

      if (!isSafeRelativePath(name)) {
        throw new ExtractionError('unsafe-path', `zip entry has unsafe path: ${rawName}`);
      }
      // Detect names that collide after normalization (case is preserved; a
      // real bundle never ships two entries mapping to one file). Directory
      // and file entries are namespaced separately so `assets/` and a file
      // `assets` are the only genuine collision worth catching per-kind.
      const dest = path.resolve(root, name);
      const key = `${isDirectory ? 'd' : 'f'}:${dest}`;
      if (seen.has(key)) {
        throw new ExtractionError('duplicate', `zip contains duplicate entry: ${rawName}`);
      }
      seen.add(key);

      if (!isDirectory) {
        declaredTotal += entry.uncompressedSize;
        if (declaredTotal > maxDecompressedBytes) {
          throw new ExtractionError(
            'too-large',
            `bundle declares ${declaredTotal} decompressed bytes, over cap ${maxDecompressedBytes}`,
          );
        }
      }
    }

    // Pass 2 — extract, counting ACTUAL bytes written. yauzl's own
    // validateEntrySizes rejects a stored/deflate entry whose real size
    // exceeds its declared size, but the declared total itself can still be a
    // lie in the *other* direction (small declared sizes, more bytes on disk);
    // this cumulative counter is the authoritative ceiling and aborts the
    // extraction the moment it is crossed.
    let writtenTotal = 0;
    for (const entry of entries) {
      const rawName = entry.fileName;
      const isDirectory = rawName.endsWith('/');
      const name = isDirectory ? rawName.slice(0, -1) : rawName;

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
        try {
          await pipeline(
            readStream,
            async function* (chunks: AsyncIterable<string | Buffer>) {
              for await (const chunk of chunks) {
                const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                writtenTotal += buffer.byteLength;
                if (writtenTotal > maxDecompressedBytes) {
                  throw new ExtractionError(
                    'too-large',
                    `bundle extraction exceeded cap ${maxDecompressedBytes} bytes`,
                  );
                }
                yield buffer;
              }
            },
            createWriteStream(dest),
          );
        } catch (error) {
          // Let our own errors and transient FS errors (which withRetries may
          // want to retry) pass through untouched; wrap everything else — yauzl
          // surfaces its declared-vs-actual size assertion and inflate failures
          // as bare Errors on the stream — so an entry that lies about its size
          // or is otherwise corrupt fails as a normal Extraction('zip-error'),
          // which the updater treats as verify-failed and rms the dest.
          if (error instanceof ExtractionError || isTransientFsError(error)) throw error;
          throw new ExtractionError(
            'zip-error',
            `zip entry extraction failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }, options?.retry);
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

async function zipFileSize(zipFile: string): Promise<number> {
  try {
    return (await fs.stat(zipFile)).size;
  } catch {
    return 0;
  }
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
