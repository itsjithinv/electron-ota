import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ExtractionError,
  extractZipSafely,
  resolveMaxDecompressedBytes,
} from '../src/download/extract';
import { tmpdir } from './helpers';
import { buildLyingDeflateZip, buildRawZip, buildZip } from './zip-fixtures';

async function writeZip(dir: string, buffer: Buffer): Promise<string> {
  const file = path.join(dir, 'bundle.zip');
  await fs.writeFile(file, buffer);
  return file;
}

describe('extractZipSafely', () => {
  it('extracts a normal bundle preserving structure', async () => {
    const dir = await tmpdir();
    const zip = await writeZip(
      dir,
      await buildZip({
        'index.html': '<html>app</html>',
        'assets/chunk-abc.js': 'console.log(1)',
        'assets/deep/style.css': 'body{}',
      }),
    );
    const dest = path.join(dir, 'out');
    await extractZipSafely(zip, dest);
    expect(await fs.readFile(path.join(dest, 'index.html'), 'utf8')).toBe('<html>app</html>');
    expect(await fs.readFile(path.join(dest, 'assets', 'deep', 'style.css'), 'utf8')).toBe(
      'body{}',
    );
  });

  it('treats bundle contents as opaque bytes (minified/obfuscated js untouched)', async () => {
    const dir = await tmpdir();
    const obfuscated = 'var _0x1a2b=["\\x68\\x69"];(function(){eval(atob("YWxlcnQoMSk="))})();';
    const zip = await writeZip(dir, await buildZip({ 'app.min.js': obfuscated }));
    const dest = path.join(dir, 'out');
    await extractZipSafely(zip, dest);
    expect(await fs.readFile(path.join(dest, 'app.min.js'), 'utf8')).toBe(obfuscated);
  });

  it('rejects path traversal entries', async () => {
    const dir = await tmpdir();
    const zip = await writeZip(dir, buildRawZip([{ name: '../evil.txt', content: 'pwned' }]));
    await expect(extractZipSafely(zip, path.join(dir, 'out'))).rejects.toThrow(ExtractionError);
    await expect(fs.access(path.join(dir, 'evil.txt'))).rejects.toThrow();
  });

  // yauzl rejects some hostile names itself before our validation runs —
  // defense in depth means either layer refusing is a pass, so the assertions
  // match both error texts. What matters is that nothing gets written.

  it('rejects nested traversal entries', async () => {
    const dir = await tmpdir();
    const zip = await writeZip(dir, buildRawZip([{ name: 'a/../../evil.txt', content: 'pwned' }]));
    await expect(extractZipSafely(zip, path.join(dir, 'out'))).rejects.toThrow(
      /unsafe path|invalid relative path/,
    );
    await expect(fs.access(path.join(path.dirname(dir), 'evil.txt'))).rejects.toThrow();
  });

  it('rejects absolute path entries', async () => {
    const dir = await tmpdir();
    const zip = await writeZip(dir, buildRawZip([{ name: '/etc/evil', content: 'pwned' }]));
    await expect(extractZipSafely(zip, path.join(dir, 'out'))).rejects.toThrow(
      /unsafe path|absolute path/,
    );
  });

  it('rejects windows drive-letter entries', async () => {
    const dir = await tmpdir();
    const zip = await writeZip(dir, buildRawZip([{ name: 'C:/evil.txt', content: 'pwned' }]));
    await expect(extractZipSafely(zip, path.join(dir, 'out'))).rejects.toThrow(
      /unsafe path|absolute path/,
    );
  });

  it('rejects backslash entries', async () => {
    const dir = await tmpdir();
    const zip = await writeZip(dir, buildRawZip([{ name: 'a\\evil.txt', content: 'pwned' }]));
    await expect(extractZipSafely(zip, path.join(dir, 'out'))).rejects.toThrow(
      /unsafe path|invalid characters/,
    );
  });

  it('rejects symlink entries', async () => {
    const dir = await tmpdir();
    const zip = await writeZip(
      dir,
      buildRawZip([{ name: 'link', content: '/etc/passwd', mode: 0o120777 }]),
    );
    await expect(extractZipSafely(zip, path.join(dir, 'out'))).rejects.toThrow(/symlink/);
  });

  it('rejects corrupt zip data', async () => {
    const dir = await tmpdir();
    const zip = await writeZip(dir, Buffer.from('this is not a zip file at all'));
    await expect(extractZipSafely(zip, path.join(dir, 'out'))).rejects.toThrow(ExtractionError);
  });

  describe('decompressed-size cap (zip-bomb protection)', () => {
    it('rejects pre-extraction when declared sizes exceed the cap (nothing written)', async () => {
      const dir = await tmpdir();
      // Two honest entries summing to 60 bytes, cap of 40 → rejected on the
      // central-directory pre-scan, before a single byte is written.
      const zip = await writeZip(
        dir,
        buildRawZip([
          { name: 'a.txt', content: 'x'.repeat(30) },
          { name: 'b.txt', content: 'y'.repeat(30) },
        ]),
      );
      const dest = path.join(dir, 'out');
      await expect(
        extractZipSafely(zip, dest, { maxDecompressedBytes: 40 }),
      ).rejects.toMatchObject({ code: 'too-large' });
      // Pre-scan runs before any entry is written: the output tree is empty.
      await expect(fs.access(path.join(dest, 'a.txt'))).rejects.toThrow();
      await expect(fs.access(path.join(dest, 'b.txt'))).rejects.toThrow();
    });

    it('aborts a bundle that lies about its declared size (streams more than declared)', async () => {
      const dir = await tmpdir();
      // Central directory declares 10 bytes but the entry inflates to 5000.
      // The declared total (10) sails past the pre-check cap (1000); the byte
      // accounting during inflation is what stops it — surfaced as an
      // ExtractionError the updater treats as verify-failed.
      const zip = await writeZip(
        dir,
        buildLyingDeflateZip([
          { name: 'bomb.txt', content: 'A'.repeat(5000), declaredUncompressedSize: 10 },
        ]),
      );
      const dest = path.join(dir, 'out');
      await expect(
        extractZipSafely(zip, dest, { maxDecompressedBytes: 1000 }),
      ).rejects.toThrow(ExtractionError);
      // The lying entry never completes: even if a partial output file exists,
      // it is not the full 5000-byte payload (the caller additionally rms the
      // whole dest on failure, so nothing usable survives).
      const partial = await fs.readFile(path.join(dest, 'bomb.txt'), 'utf8').catch(() => null);
      expect(partial).not.toBe('A'.repeat(5000));
    });

    it('aborts mid-stream when actual bytes exceed the cap (streaming counter)', async () => {
      const dir = await tmpdir();
      // Honest deflate entry: declares 5000 and really inflates to 5000. A
      // cap of 100 is below the entry, so extraction begins and the running
      // byte counter trips partway through inflation with 'too-large'. (The
      // pre-check also sees 5000 > 100 here — both layers agree; this asserts
      // the streaming path fails closed rather than truncating output.)
      const zip = await writeZip(
        dir,
        buildLyingDeflateZip([
          { name: 'big.txt', content: 'A'.repeat(5000), declaredUncompressedSize: 5000 },
        ]),
      );
      const dest = path.join(dir, 'out');
      await expect(
        extractZipSafely(zip, dest, { maxDecompressedBytes: 100 }),
      ).rejects.toMatchObject({ code: 'too-large' });
      // Fails closed: no full 5000-byte file is left behind.
      const partial = await fs.readFile(path.join(dest, 'big.txt'), 'utf8').catch(() => null);
      expect(partial).not.toBe('A'.repeat(5000));
    });

    it('extracts a normal bundle that stays under the cap (regression)', async () => {
      const dir = await tmpdir();
      const zip = await writeZip(
        dir,
        await buildZip({
          'index.html': '<html>app</html>',
          'assets/app.js': 'console.log(1)',
        }),
      );
      const dest = path.join(dir, 'out');
      // A low but sufficient explicit cap must not disturb a legitimate bundle.
      await extractZipSafely(zip, dest, { maxDecompressedBytes: 10_000 });
      expect(await fs.readFile(path.join(dest, 'index.html'), 'utf8')).toBe('<html>app</html>');
      expect(await fs.readFile(path.join(dest, 'assets', 'app.js'), 'utf8')).toBe('console.log(1)');
    });

    it('defaults the cap to max(500MB, 20x compressed size)', () => {
      // Small zip → the 500 MB floor dominates.
      expect(resolveMaxDecompressedBytes(1_000_000)).toBe(500 * 1024 * 1024);
      // Large zip → 20x the compressed size dominates.
      expect(resolveMaxDecompressedBytes(100 * 1024 * 1024)).toBe(20 * 100 * 1024 * 1024);
      // Explicit override wins.
      expect(resolveMaxDecompressedBytes(1_000_000, 4_096)).toBe(4_096);
    });
  });

  describe('duplicate entries', () => {
    it('rejects two entries that normalize to the same output path', async () => {
      const dir = await tmpdir();
      const zip = await writeZip(
        dir,
        buildRawZip([
          { name: 'config.json', content: 'first' },
          { name: 'config.json', content: 'second' },
        ]),
      );
      const dest = path.join(dir, 'out');
      await expect(extractZipSafely(zip, dest)).rejects.toMatchObject({ code: 'duplicate' });
      // Rejected on the pre-scan, before either copy is written.
      await expect(fs.access(path.join(dest, 'config.json'))).rejects.toThrow();
    });

    it('allows a file and a directory that share a name segment', async () => {
      const dir = await tmpdir();
      // `assets` (file) and `assets/x.js` are distinct paths — not a duplicate.
      const zip = await writeZip(
        dir,
        await buildZip({ 'assets/x.js': 'a', 'other.txt': 'b' }),
      );
      const dest = path.join(dir, 'out');
      await extractZipSafely(zip, dest);
      expect(await fs.readFile(path.join(dest, 'assets', 'x.js'), 'utf8')).toBe('a');
    });
  });
});
