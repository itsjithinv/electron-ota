import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { mimeTypeFor } from '../src/serve/mime';
import { createBundleProtocolHandler } from '../src/serve/protocol';
import { resolveBundlePath } from '../src/serve/resolve';
import { silentLogger } from '../src/util/logger';
import { tmpdir } from './helpers';

describe('resolveBundlePath', () => {
  const root = path.resolve('/bundle/root');

  it('resolves normal relative paths', () => {
    expect(resolveBundlePath(root, '/index.html')).toBe(path.join(root, 'index.html'));
    expect(resolveBundlePath(root, '/assets/x.js')).toBe(path.join(root, 'assets', 'x.js'));
    expect(resolveBundlePath(root, '/assets/ch%20unk.js')).toBe(
      path.join(root, 'assets', 'ch unk.js'),
    );
  });

  it('blocks traversal, absolute and malformed paths', () => {
    expect(resolveBundlePath(root, '/../outside')).toBeNull();
    expect(resolveBundlePath(root, '/a/../../outside')).toBeNull();
    expect(resolveBundlePath(root, '/%2e%2e/outside')).toBeNull();
    expect(resolveBundlePath(root, '/a\\b')).toBeNull();
    expect(resolveBundlePath(root, '/')).toBeNull();
    expect(resolveBundlePath(root, '/%zz')).toBeNull(); // undecodable
    expect(resolveBundlePath(root, '/C:/windows')).toBeNull();
  });
});

describe('createBundleProtocolHandler', () => {
  async function makeHandler() {
    const dir = await tmpdir();
    await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(dir, 'index.html'), '<html>v1</html>');
    await fs.writeFile(path.join(dir, 'assets', 'app.js'), 'console.log("hi")');
    const handler = createBundleProtocolHandler({
      bundleRoot: dir,
      host: 'bundle',
      logger: silentLogger,
    });
    return { dir, handler };
  }

  it('serves files with content types', async () => {
    const { handler } = await makeHandler();
    const response = await handler(new Request('app://bundle/index.html'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toBe('<html>v1</html>');

    const js = await handler(new Request('app://bundle/assets/app.js'));
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('text/javascript');
  });

  it('404s on missing files and wrong hosts', async () => {
    const { handler } = await makeHandler();
    expect((await handler(new Request('app://bundle/nope.js'))).status).toBe(404);
    expect((await handler(new Request('app://other/index.html'))).status).toBe(404);
  });

  it('never serves paths outside the bundle root', async () => {
    const { handler } = await makeHandler();
    // WHATWG URL parsing normalizes dot segments — literal AND percent-encoded
    // — before the handler runs (same in Electron), so traversal lands safely
    // inside the bundle root and 404s on the nonexistent file.
    expect((await handler(new Request('app://bundle/../state.json'))).status).toBe(404);
    expect((await handler(new Request('app://bundle/%2e%2e/%2e%2e/etc/passwd'))).status).toBe(404);
    // Hostile paths that survive URL normalization must hit our own guard → 403.
    expect((await handler(new Request('app://bundle/a%5Cb.js'))).status).toBe(403); // backslash
    expect((await handler(new Request('app://bundle/a%00.js'))).status).toBe(403); // NUL byte
  });

  it('refuses to follow symlinks out of the bundle', async () => {
    const { dir, handler } = await makeHandler();
    const secret = path.join(path.dirname(dir), `secret-${path.basename(dir)}.txt`);
    await fs.writeFile(secret, 'top secret');
    try {
      await fs.symlink(secret, path.join(dir, 'leak.txt'));
    } catch {
      return; // symlink creation not permitted (e.g. Windows CI) — skip
    }
    const response = await handler(new Request('app://bundle/leak.txt'));
    expect(response.status).toBe(403);
    await fs.rm(secret, { force: true });
  });
});

describe('mimeTypeFor', () => {
  it('maps common bundle extensions and falls back to octet-stream', () => {
    expect(mimeTypeFor('a/index.html')).toContain('text/html');
    expect(mimeTypeFor('chunk.mjs')).toContain('text/javascript');
    expect(mimeTypeFor('style.css')).toContain('text/css');
    expect(mimeTypeFor('font.woff2')).toBe('font/woff2');
    expect(mimeTypeFor('data.unknownext')).toBe('application/octet-stream');
  });
});

describe('bundle protocol handler — fd hygiene and live re-pointing', () => {
  it('serves small files without leaving the directory locked', async () => {
    const root = await tmpdir();
    await fs.writeFile(path.join(root, 'index.html'), '<html>small</html>');
    const handler = createBundleProtocolHandler({ bundleRoot: root, host: 'bundle', logger: silentLogger });

    const res = await handler(new Request('app://bundle/index.html'));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<html>small</html>');

    // Body fully materialised, so nothing holds the file: the directory must be
    // removable immediately (this is what breaks on Windows when a stream is
    // handed to Chromium instead).
    await fs.rm(root, { recursive: true, force: true });
    await expect(fs.stat(root)).rejects.toThrow();
  });

  it('streams files above the in-memory threshold', async () => {
    const root = await tmpdir();
    const big = 'x'.repeat(4096);
    await fs.writeFile(path.join(root, 'big.js'), big);
    const handler = createBundleProtocolHandler({
      bundleRoot: root,
      host: 'bundle',
      logger: silentLogger,
      maxInMemoryBytes: 1024,
    });

    const res = await handler(new Request('app://bundle/big.js'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(big.length));
    expect(await res.text()).toBe(big);
  });

  it('follows a bundleRoot function so live activation can re-point it', async () => {
    const oldRoot = await tmpdir();
    const newRoot = await tmpdir();
    await fs.writeFile(path.join(oldRoot, 'index.html'), 'OLD');
    await fs.writeFile(path.join(newRoot, 'index.html'), 'NEW');

    const ref = { current: oldRoot };
    const handler = createBundleProtocolHandler({
      bundleRoot: () => ref.current,
      host: 'bundle',
      logger: silentLogger,
    });

    expect(await (await handler(new Request('app://bundle/index.html'))).text()).toBe('OLD');
    ref.current = newRoot;
    expect(await (await handler(new Request('app://bundle/index.html'))).text()).toBe('NEW');
  });

  it('still enforces the host check and misses after re-pointing', async () => {
    const root = await tmpdir();
    await fs.writeFile(path.join(root, 'index.html'), 'NEW');
    const handler = createBundleProtocolHandler({
      bundleRoot: () => root,
      host: 'bundle',
      logger: silentLogger,
    });

    // Wrong host must not be served from the re-pointed root.
    expect((await handler(new Request('app://other/index.html'))).status).toBe(404);
    expect((await handler(new Request('app://bundle/missing.js'))).status).toBe(404);
    // Traversal itself is enforced in resolveBundlePath (covered above): a
    // Request can never carry `..` this far, since URL parsing normalises both
    // the literal and percent-encoded forms before the handler runs.
    expect((await handler(new Request('app://bundle/../index.html'))).status).toBe(200);
  });
});
