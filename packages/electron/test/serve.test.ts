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
