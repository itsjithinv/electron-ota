import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { sha256Hex } from '@electron-ota/core';
import { afterEach, describe, expect, it } from 'vitest';

import { DownloadError, downloadBundle } from '../src/download/download';
import { silentLogger } from '../src/util/logger';
import { tmpdir } from './helpers';

interface TestServer {
  url: string;
  requests: { range: string | null }[];
  close(): Promise<void>;
}

const servers: TestServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

/** Static byte server with Range support and an optional first-request cutoff/stall. */
async function serveBytes(
  body: Buffer,
  options?: {
    supportRange?: boolean;
    cutFirstRequestAfter?: number;
    /** Send this many bytes on the FIRST request, then go silent (never end). */
    stallFirstRequestAfter?: number;
  },
): Promise<TestServer> {
  const requests: { range: string | null }[] = [];
  let first = true;
  const server = http.createServer((req, res) => {
    requests.push({ range: req.headers.range ?? null });
    const cut = first ? options?.cutFirstRequestAfter : undefined;
    const stall = first ? options?.stallFirstRequestAfter : undefined;
    first = false;

    let start = 0;
    let status = 200;
    if (req.headers.range && (options?.supportRange ?? true)) {
      const match = /^bytes=(\d+)-$/.exec(req.headers.range);
      if (match) {
        start = Number(match[1]);
        status = 206;
      }
    }
    const slice = body.subarray(start);
    res.writeHead(status, { 'content-length': slice.length });
    if (stall !== undefined && stall < slice.length) {
      // Simulate a silently hung connection: flush some bytes, then nothing.
      res.write(slice.subarray(0, stall));
    } else if (cut !== undefined && cut < slice.length) {
      // Simulate a dropped connection mid-download: flush some bytes, give
      // the client a beat to receive them, then kill the socket.
      res.write(slice.subarray(0, cut), () => {
        setTimeout(() => res.destroy(), 25);
      });
    } else {
      res.end(slice);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const testServer: TestServer = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/bundle.zip`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  servers.push(testServer);
  return testServer;
}

function bundleBytes(size = 64 * 1024): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buffer[i] = i % 251;
  return buffer;
}

describe('downloadBundle', () => {
  it('downloads and verifies a bundle', async () => {
    const body = bundleBytes();
    const server = await serveBytes(body);
    const dir = await tmpdir();
    const dest = path.join(dir, 'u1.zip.partial');
    await downloadBundle({
      url: server.url,
      expectedSha256: sha256Hex(body),
      expectedSize: body.length,
      destFile: dest,
      logger: silentLogger,
    });
    expect(sha256Hex(await fs.readFile(dest))).toBe(sha256Hex(body));
  });

  it('reports progress', async () => {
    const body = bundleBytes(8 * 1024);
    const server = await serveBytes(body);
    const dir = await tmpdir();
    const progress: number[] = [];
    await downloadBundle({
      url: server.url,
      expectedSha256: sha256Hex(body),
      expectedSize: body.length,
      destFile: path.join(dir, 'u.zip.partial'),
      logger: silentLogger,
      onProgress: (bytes) => progress.push(bytes),
    });
    expect(progress.at(-1)).toBe(body.length);
  });

  it('resumes an interrupted download with a Range request', async () => {
    const body = bundleBytes(128 * 1024);
    const server = await serveBytes(body, { cutFirstRequestAfter: 40 * 1024 });
    const dir = await tmpdir();
    const dest = path.join(dir, 'u.zip.partial');
    const options = {
      url: server.url,
      expectedSha256: sha256Hex(body),
      expectedSize: body.length,
      destFile: dest,
      logger: silentLogger,
    };

    // First attempt dies mid-stream but keeps the partial file.
    await expect(downloadBundle(options)).rejects.toThrow(DownloadError);
    const partialSize = (await fs.stat(dest)).size;
    expect(partialSize).toBeGreaterThan(0);
    expect(partialSize).toBeLessThan(body.length);

    // Second attempt resumes from the partial and completes.
    await downloadBundle(options);
    expect(sha256Hex(await fs.readFile(dest))).toBe(sha256Hex(body));
    expect(server.requests[1]?.range).toMatch(/^bytes=\d+-$/);
  });

  it('restarts cleanly when the server ignores Range', async () => {
    const body = bundleBytes(64 * 1024);
    const server = await serveBytes(body, { supportRange: false, cutFirstRequestAfter: 10 * 1024 });
    const dir = await tmpdir();
    const dest = path.join(dir, 'u.zip.partial');
    const options = {
      url: server.url,
      expectedSha256: sha256Hex(body),
      expectedSize: body.length,
      destFile: dest,
      logger: silentLogger,
    };
    await expect(downloadBundle(options)).rejects.toThrow();
    await downloadBundle(options);
    expect(sha256Hex(await fs.readFile(dest))).toBe(sha256Hex(body));
  });

  it('deletes the file and fails on sha256 mismatch (tampered bundle)', async () => {
    const body = bundleBytes();
    const tampered = Buffer.from(body);
    tampered[100] ^= 0xff;
    const server = await serveBytes(tampered);
    const dir = await tmpdir();
    const dest = path.join(dir, 'u.zip.partial');
    await expect(
      downloadBundle({
        url: server.url,
        expectedSha256: sha256Hex(body), // manifest hash of the REAL bundle
        expectedSize: body.length,
        destFile: dest,
        logger: silentLogger,
      }),
    ).rejects.toMatchObject({ code: 'sha256-mismatch' });
    await expect(fs.access(dest)).rejects.toThrow(); // nothing verifiable left behind
  });

  it('aborts when the server sends more bytes than the manifest size', async () => {
    const body = bundleBytes(32 * 1024);
    const server = await serveBytes(body);
    const dir = await tmpdir();
    await expect(
      downloadBundle({
        url: server.url,
        expectedSha256: sha256Hex(body),
        expectedSize: 1024, // manifest claims far less
        destFile: path.join(dir, 'u.zip.partial'),
        logger: silentLogger,
      }),
    ).rejects.toMatchObject({ code: 'size-exceeded' });
  });

  it('fails upfront on insufficient disk space', async () => {
    const body = bundleBytes(1024);
    const server = await serveBytes(body);
    const dir = await tmpdir();
    await expect(
      downloadBundle({
        url: server.url,
        expectedSha256: sha256Hex(body),
        expectedSize: body.length,
        destFile: path.join(dir, 'u.zip.partial'),
        logger: silentLogger,
        getFreeBytes: async () => 100, // < 2x bundle size
      }),
    ).rejects.toMatchObject({ code: 'insufficient-disk-space' });
  });

  it('aborts a stalled download and keeps the partial for resume', async () => {
    const body = bundleBytes(64 * 1024);
    const server = await serveBytes(body, { stallFirstRequestAfter: 16 * 1024 });
    const dir = await tmpdir();
    const dest = path.join(dir, 'u.zip.partial');
    const options = {
      url: server.url,
      expectedSha256: sha256Hex(body),
      expectedSize: body.length,
      destFile: dest,
      logger: silentLogger,
    };

    // First attempt: bytes stop arriving → stall watchdog aborts.
    await expect(downloadBundle({ ...options, stallTimeoutMs: 150 })).rejects.toMatchObject({
      code: 'stall-timeout',
    });
    const partialSize = (await fs.stat(dest)).size;
    expect(partialSize).toBeGreaterThan(0);
    expect(partialSize).toBeLessThan(body.length);

    // Second attempt resumes the surviving partial and completes.
    await downloadBundle(options);
    expect(sha256Hex(await fs.readFile(dest))).toBe(sha256Hex(body));
    expect(server.requests[1]?.range).toMatch(/^bytes=\d+-$/);
  });

  it('does not stall out a healthy download (timer resets per chunk)', async () => {
    const body = bundleBytes(256 * 1024);
    const server = await serveBytes(body);
    const dir = await tmpdir();
    const dest = path.join(dir, 'u.zip.partial');
    await downloadBundle({
      url: server.url,
      expectedSha256: sha256Hex(body),
      expectedSize: body.length,
      destFile: dest,
      logger: silentLogger,
      stallTimeoutMs: 1_000,
    });
    expect(sha256Hex(await fs.readFile(dest))).toBe(sha256Hex(body));
  });

  it('external abort settles with code "aborted" and keeps the partial', async () => {
    const body = bundleBytes(64 * 1024);
    // Never-ending first response so the abort is what ends the attempt.
    const server = await serveBytes(body, { stallFirstRequestAfter: 16 * 1024 });
    const dir = await tmpdir();
    const dest = path.join(dir, 'u.zip.partial');
    const controller = new AbortController();
    const options = {
      url: server.url,
      expectedSha256: sha256Hex(body),
      expectedSize: body.length,
      destFile: dest,
      logger: silentLogger,
    };

    // Cancel shortly after the first chunk, once it has flushed to disk.
    let cancelScheduled = false;
    await expect(
      downloadBundle({
        ...options,
        signal: controller.signal,
        onProgress: () => {
          if (cancelScheduled) return;
          cancelScheduled = true;
          setTimeout(() => controller.abort(), 30);
        },
      }),
    ).rejects.toMatchObject({ code: 'aborted' });

    // Partial survives and a later attempt resumes it to completion.
    expect((await fs.stat(dest)).size).toBeGreaterThan(0);
    await downloadBundle(options);
    expect(sha256Hex(await fs.readFile(dest))).toBe(sha256Hex(body));
    expect(server.requests[1]?.range).toMatch(/^bytes=\d+-$/);
  });

  it('fails immediately with "aborted" when the signal is already aborted', async () => {
    const body = bundleBytes(1024);
    const server = await serveBytes(body);
    const dir = await tmpdir();
    await expect(
      downloadBundle({
        url: server.url,
        expectedSha256: sha256Hex(body),
        expectedSize: body.length,
        destFile: path.join(dir, 'u.zip.partial'),
        logger: silentLogger,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ code: 'aborted' });
  });

  it('fails on HTTP errors', async () => {
    const dir = await tmpdir();
    const server = await serveBytes(Buffer.alloc(0));
    await expect(
      downloadBundle({
        url: server.url.replace('/bundle.zip', '/missing.zip'),
        expectedSha256: 'a'.repeat(64),
        expectedSize: 10,
        destFile: path.join(dir, 'u.zip.partial'),
        logger: silentLogger,
        fetchImpl: async () => new Response('nope', { status: 404 }),
      }),
    ).rejects.toMatchObject({ code: 'http-error' });
  });
});
