import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExtractionError, extractZipSafely } from '../src/download/extract';
import { tmpdir } from './helpers';
import { buildRawZip, buildZip } from './zip-fixtures';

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
});
