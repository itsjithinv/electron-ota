import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FsBlobStore, S3BlobStore, bundleBlobKey } from '../src/blob';

async function drain(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

describe('FsBlobStore', () => {
  const dirs: string[] = [];
  async function store(): Promise<{ blobs: FsBlobStore; dir: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ota-blob-test-'));
    dirs.push(dir);
    return { blobs: new FsBlobStore(dir), dir };
  }
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it('puts bytes and reads them back with head/get', async () => {
    const { blobs } = await store();
    const data = Buffer.from('hello blob world');
    await blobs.put('a/b/blob.zip', data);

    expect(await blobs.head('a/b/blob.zip')).toEqual({ size: data.length });
    const got = await blobs.get('a/b/blob.zip');
    expect(got).not.toBeNull();
    expect(got?.size).toBe(data.length);
    expect(got?.totalSize).toBe(data.length);
    expect((await drain(got!.stream)).equals(data)).toBe(true);
  });

  it('puts a stream via temp-file + rename (no partial blob on failure)', async () => {
    const { blobs, dir } = await store();
    const data = Buffer.from('streamed-bytes-here');
    await blobs.put('k.zip', Readable.from(data));
    expect((await drain((await blobs.get('k.zip'))!.stream)).equals(data)).toBe(true);

    // A failing stream must leave neither the final blob nor a temp file.
    const boom = new Readable({
      read() {
        this.emit('error', new Error('upload interrupted'));
      },
    });
    await expect(blobs.put('broken.zip', boom)).rejects.toThrow('upload interrupted');
    expect(await blobs.head('broken.zip')).toBeNull();
    const leftovers = (await readdir(dir)).filter((f) => f.includes('tmp'));
    expect(leftovers).toEqual([]);
  });

  it('serves inclusive byte ranges', async () => {
    const { blobs } = await store();
    const data = Buffer.from('0123456789');
    await blobs.put('r.zip', data);

    const middle = await blobs.get('r.zip', { start: 2, end: 5 });
    expect((await drain(middle!.stream)).toString()).toBe('2345');
    expect(middle?.size).toBe(4);
    expect(middle?.totalSize).toBe(10);

    const tail = await blobs.get('r.zip', { start: 7 });
    expect((await drain(tail!.stream)).toString()).toBe('789');

    // end past the blob is clamped; start past the blob is null.
    const clamped = await blobs.get('r.zip', { start: 8, end: 999 });
    expect((await drain(clamped!.stream)).toString()).toBe('89');
    expect(await blobs.get('r.zip', { start: 10 })).toBeNull();
  });

  it('returns null for missing blobs and deletes idempotently', async () => {
    const { blobs } = await store();
    expect(await blobs.head('ghost.zip')).toBeNull();
    expect(await blobs.get('ghost.zip')).toBeNull();
    await blobs.delete('ghost.zip'); // no throw
    await blobs.put('gone.zip', Buffer.from('x'));
    await blobs.delete('gone.zip');
    expect(await blobs.head('gone.zip')).toBeNull();
  });

  it('refuses keys that escape the store root', async () => {
    const { blobs } = await store();
    await expect(blobs.put('../escape.zip', Buffer.from('x'))).rejects.toThrow(/escapes/);
  });
});

describe('S3BlobStore (mocked S3Client)', () => {
  function mockedClient(objects: Map<string, Buffer>): S3Client {
    const client = new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
    vi.spyOn(client, 'send').mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      const input = (command as { input: Record<string, unknown> }).input;
      const key = input['Key'] as string;
      if (name === 'PutObjectCommand') {
        const body = input['Body'];
        const data =
          body instanceof Readable ? await drain(body) : Buffer.from(body as Uint8Array);
        objects.set(key, data);
        return { ETag: '"mock"' };
      }
      if (name === 'HeadObjectCommand') {
        const data = objects.get(key);
        if (!data) throw Object.assign(new Error('not found'), { name: 'NotFound' });
        return { ContentLength: data.length };
      }
      if (name === 'GetObjectCommand') {
        const data = objects.get(key);
        if (!data) throw Object.assign(new Error('no key'), { name: 'NoSuchKey' });
        const range = input['Range'] as string | undefined;
        if (range) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(range);
          const start = Number(match?.[1] ?? 0);
          const end = match?.[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
          const slice = data.subarray(start, end + 1);
          return {
            Body: Readable.from(slice),
            ContentLength: slice.length,
            ContentRange: `bytes ${start}-${end}/${data.length}`,
            ContentType: 'application/zip',
          };
        }
        return {
          Body: Readable.from(data),
          ContentLength: data.length,
          ContentType: 'application/zip',
        };
      }
      if (name === 'DeleteObjectCommand') {
        objects.delete(key);
        return {};
      }
      throw new Error(`unexpected command ${name}`);
    });
    return client;
  }

  it('round-trips put/head/get/delete with the key prefix applied', async () => {
    const objects = new Map<string, Buffer>();
    const blobs = new S3BlobStore({
      bucket: 'ota-bundles',
      prefix: 'ota/',
      client: mockedClient(objects),
    });
    const data = Buffer.from('s3-bundle-bytes');

    await blobs.put('acme/u/u1/bundle.zip', data, { contentType: 'application/zip' });
    expect([...objects.keys()]).toEqual(['ota/acme/u/u1/bundle.zip']);

    expect(await blobs.head('acme/u/u1/bundle.zip')).toEqual({ size: data.length });
    const got = await blobs.get('acme/u/u1/bundle.zip');
    expect((await drain(got!.stream)).equals(data)).toBe(true);
    expect(got?.totalSize).toBe(data.length);

    await blobs.delete('acme/u/u1/bundle.zip');
    expect(await blobs.head('acme/u/u1/bundle.zip')).toBeNull();
    expect(await blobs.get('acme/u/u1/bundle.zip')).toBeNull();
  });

  it('translates ranged gets into S3 Range requests', async () => {
    const objects = new Map<string, Buffer>();
    const blobs = new S3BlobStore({ bucket: 'b', client: mockedClient(objects) });
    await blobs.put('k.zip', Buffer.from('0123456789'));

    const ranged = await blobs.get('k.zip', { start: 3, end: 6 });
    expect((await drain(ranged!.stream)).toString()).toBe('3456');
    expect(ranged?.size).toBe(4);
    expect(ranged?.totalSize).toBe(10);

    const openEnded = await blobs.get('k.zip', { start: 8 });
    expect((await drain(openEnded!.stream)).toString()).toBe('89');
  });

  it('streams unknown-length uploads (multipart path for small streams)', async () => {
    const objects = new Map<string, Buffer>();
    const blobs = new S3BlobStore({ bucket: 'b', client: mockedClient(objects) });
    const data = Buffer.from('streamed to s3');
    await blobs.put('s.zip', Readable.from(data), { contentType: 'application/zip' });
    expect(objects.get('s.zip')?.equals(data)).toBe(true);
  });

  it('presigns PUT upload URLs and exposes public URLs', async () => {
    const objects = new Map<string, Buffer>();
    const blobs = new S3BlobStore({
      bucket: 'ota-bundles',
      prefix: 'ota',
      publicBaseUrl: 'https://cdn.acme.dev/',
      client: mockedClient(objects),
    });

    expect(blobs.publicUrl('acme/u/u1/bundle.zip')).toBe(
      'https://cdn.acme.dev/ota/acme/u/u1/bundle.zip',
    );

    const presigned = await blobs.createUploadUrl('acme/u/u1/bundle.zip', {
      contentType: 'application/zip',
      expiresSeconds: 900,
    });
    expect(presigned).not.toBeNull();
    const url = new URL(presigned!.url);
    expect(url.pathname).toContain('ota/acme/u/u1/bundle.zip');
    expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy();
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(presigned!.headers).toMatchObject({ 'content-type': 'application/zip' });
  });

  it('without publicBaseUrl publicUrl is null (API keeps serving bundles)', async () => {
    const blobs = new S3BlobStore({ bucket: 'b', client: mockedClient(new Map()) });
    expect(blobs.publicUrl('k.zip')).toBeNull();
  });
});

describe('bundleBlobKey', () => {
  it('is stable — device URLs and blob keys must agree', () => {
    expect(bundleBlobKey('acme', 'update_1')).toBe('acme/u/update_1/bundle.zip');
  });
});
