import fs from 'node:fs/promises';
import path from 'node:path';

import { isSafeRelativePath } from '@electron-ota/core';
import yazl from 'yazl';

import { CliError } from './context';

// Any fixed date works for determinism; zip timestamps cannot represent
// pre-1980, so use a constant well after that.
const FIXED_MTIME = new Date('2000-01-01T00:00:00.000Z');
const FIXED_MODE = 0o100644;

/**
 * Deterministic zip of a renderer output directory: entries sorted by name,
 * fixed mtime and mode — identical input bytes always produce an identical
 * sha256, so republishing an unchanged build is detectable and CI artifacts
 * are reproducible. File contents are opaque bytes; nothing is parsed.
 */
export async function createDeterministicZip(
  dir: string,
): Promise<{ zip: Buffer; files: string[] }> {
  let entries;
  try {
    entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  } catch {
    throw new CliError(`renderer directory not found: ${dir}`);
  }

  const files: string[] = [];
  const rejected: string[] = [];
  for (const entry of entries) {
    const absolute = path.join(entry.parentPath, entry.name);
    const relative = path.relative(dir, absolute).split(path.sep).join('/');
    // Symlinks (and anything else that is not a plain file or directory —
    // sockets, FIFOs, devices) must fail the publish instead of silently
    // vanishing from the bundle. pnpm's node_modules layout is symlink-heavy,
    // so "it zipped fine" while dropping every linked file is a real trap.
    // Bundles must be self-contained: symlinks do not survive extraction and
    // are rejected by the SDK extractor anyway.
    if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) {
      rejected.push(relative);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!isSafeRelativePath(relative)) {
      throw new CliError(`renderer contains a file with an unsafe path: ${relative}`);
    }
    files.push(relative);
  }
  if (rejected.length > 0) {
    rejected.sort();
    throw new CliError(
      `renderer contains entries that cannot be published: ${rejected.join(', ')} — ` +
        `bundles must be self-contained regular files; symlinks (e.g. pnpm node_modules) and ` +
        `special files do not survive extraction and are rejected by the SDK extractor. ` +
        `Copy the real files into the renderer output instead.`,
    );
  }
  if (files.length === 0) {
    throw new CliError(`renderer directory is empty: ${dir} — build your renderer first`);
  }
  files.sort();

  const zip = new yazl.ZipFile();
  for (const relative of files) {
    zip.addFile(path.join(dir, ...relative.split('/')), relative, {
      mtime: FIXED_MTIME,
      mode: FIXED_MODE,
    });
  }
  zip.end();

  const chunks: Buffer[] = [];
  const buffer = await new Promise<Buffer>((resolve, reject) => {
    zip.outputStream.on('data', (chunk) => chunks.push(chunk as Buffer));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
  });
  return { zip: buffer, files };
}
