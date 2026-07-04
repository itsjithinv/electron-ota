import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * Bundle blob storage. The filesystem implementation covers self-hosting
 * (bundles live under the API's data dir and are served by the API with
 * Range support); S3BlobStore covers CDN-fronted deployments (S3, MinIO,
 * R2 — anything S3-compatible) with optional presigned direct uploads and
 * public/CDN download URLs.
 */
export interface BlobStore {
  put(
    key: string,
    data: Readable | Uint8Array,
    opts?: { contentType?: string; contentLength?: number },
  ): Promise<void>;
  /** Returns null when the blob does not exist. `range.end` is inclusive. */
  get(
    key: string,
    range?: { start: number; end?: number },
  ): Promise<{ stream: Readable; size: number; totalSize: number; contentType?: string } | null>;
  /** Returns null when the blob does not exist. */
  head(key: string): Promise<{ size: number } | null>;
  delete(key: string): Promise<void>;
  /** Optional: absolute URL clients can be 302'd to (CDN/public bucket). */
  publicUrl?(key: string): string | null;
  /** Optional: presigned PUT for direct-to-store uploads. */
  createUploadUrl?(
    key: string,
    opts: { contentType?: string; expiresSeconds?: number },
  ): Promise<{ url: string; headers?: Record<string, string> } | null>;
}

export class FsBlobStore implements BlobStore {
  constructor(private readonly root: string) {}

  private resolve(key: string): string {
    const file = path.resolve(this.root, key);
    if (file !== path.resolve(this.root) && !file.startsWith(path.resolve(this.root) + path.sep)) {
      throw new Error(`blob key escapes store root: ${key}`);
    }
    return file;
  }

  async put(key: string, data: Readable | Uint8Array): Promise<void> {
    const file = this.resolve(key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Stream to a temp file then rename, so a failed upload never leaves a
    // truncated blob at the final key.
    const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
    try {
      if (data instanceof Readable) {
        await pipeline(data, createWriteStream(temp));
      } else {
        await fs.writeFile(temp, data);
      }
      await fs.rename(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true });
      throw error;
    }
  }

  async get(
    key: string,
    range?: { start: number; end?: number },
  ): Promise<{ stream: Readable; size: number; totalSize: number } | null> {
    const stat = await this.head(key);
    if (!stat) return null;
    const totalSize = stat.size;
    const start = range?.start ?? 0;
    const end = Math.min(range?.end ?? totalSize - 1, totalSize - 1);
    if (start > end || start >= totalSize) return null;
    const stream =
      start === 0 && end === totalSize - 1
        ? createReadStream(this.resolve(key))
        : createReadStream(this.resolve(key), { start, end });
    return { stream, size: end - start + 1, totalSize };
  }

  async head(key: string): Promise<{ size: number } | null> {
    try {
      const stat = await fs.stat(this.resolve(key));
      return stat.isFile() ? { size: stat.size } : null;
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.resolve(key), { force: true });
  }
}

export interface S3BlobStoreOptions {
  bucket: string;
  region?: string;
  /** Custom endpoint for MinIO / Cloudflare R2. */
  endpoint?: string;
  forcePathStyle?: boolean;
  /** Key prefix inside the bucket (e.g. "ota/"). */
  prefix?: string;
  /** CDN / public-bucket base URL; set → device downloads 302 there. */
  publicBaseUrl?: string;
  /** Injected for tests (a mocked S3Client). */
  client?: import('@aws-sdk/client-s3').S3Client;
}

export class S3BlobStore implements BlobStore {
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly publicBaseUrl: string | null;
  private readonly clientPromise: Promise<import('@aws-sdk/client-s3').S3Client>;

  constructor(private readonly options: S3BlobStoreOptions) {
    this.bucket = options.bucket;
    this.prefix = options.prefix ? options.prefix.replace(/\/+$/, '') + '/' : '';
    this.publicBaseUrl = options.publicBaseUrl ? options.publicBaseUrl.replace(/\/+$/, '') : null;
    this.clientPromise = options.client
      ? Promise.resolve(options.client)
      : import('@aws-sdk/client-s3').then(
          ({ S3Client }) =>
            new S3Client({
              ...(options.region !== undefined && { region: options.region }),
              ...(options.endpoint !== undefined && { endpoint: options.endpoint }),
              ...(options.forcePathStyle !== undefined && {
                forcePathStyle: options.forcePathStyle,
              }),
            }),
        );
  }

  private objectKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  async put(
    key: string,
    data: Readable | Uint8Array,
    opts?: { contentType?: string; contentLength?: number },
  ): Promise<void> {
    const client = await this.clientPromise;
    if (data instanceof Readable) {
      // Streams of unknown length need multipart (lib-storage) — plain
      // PutObject requires Content-Length up front.
      const { Upload } = await import('@aws-sdk/lib-storage');
      const upload = new Upload({
        client,
        params: {
          Bucket: this.bucket,
          Key: this.objectKey(key),
          Body: data,
          ...(opts?.contentType !== undefined && { ContentType: opts.contentType }),
        },
      });
      await upload.done();
      return;
    }
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    await client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.objectKey(key),
        Body: data,
        ContentLength: opts?.contentLength ?? data.byteLength,
        ...(opts?.contentType !== undefined && { ContentType: opts.contentType }),
      }),
    );
  }

  async get(
    key: string,
    range?: { start: number; end?: number },
  ): Promise<{ stream: Readable; size: number; totalSize: number; contentType?: string } | null> {
    const client = await this.clientPromise;
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    try {
      const rangeHeader = range
        ? `bytes=${range.start}-${range.end !== undefined ? range.end : ''}`
        : undefined;
      const result = await client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.objectKey(key),
          ...(rangeHeader !== undefined && { Range: rangeHeader }),
        }),
      );
      if (!result.Body) return null;
      // Content-Range: bytes 4-9/100 → total size; absent on full responses.
      const totalSize = result.ContentRange
        ? Number(result.ContentRange.split('/')[1])
        : (result.ContentLength ?? 0);
      return {
        stream: result.Body as Readable,
        size: result.ContentLength ?? 0,
        totalSize,
        ...(result.ContentType !== undefined && { contentType: result.ContentType }),
      };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async head(key: string): Promise<{ size: number } | null> {
    const client = await this.clientPromise;
    const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
    try {
      const result = await client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }),
      );
      return { size: result.ContentLength ?? 0 };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    const client = await this.clientPromise;
    const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
    await client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }),
    );
  }

  publicUrl(key: string): string | null {
    if (!this.publicBaseUrl) return null;
    return `${this.publicBaseUrl}/${this.objectKey(key)}`;
  }

  async createUploadUrl(
    key: string,
    opts: { contentType?: string; expiresSeconds?: number },
  ): Promise<{ url: string; headers?: Record<string, string> } | null> {
    const client = await this.clientPromise;
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const contentType = opts.contentType ?? 'application/zip';
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: this.objectKey(key),
      ContentType: contentType,
    });
    const url = await getSignedUrl(client, command, {
      expiresIn: opts.expiresSeconds ?? 3600,
    });
    return { url, headers: { 'content-type': contentType } };
  }
}

function isNotFound(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  return name === 'NoSuchKey' || name === 'NotFound' || status === 404;
}

export function bundleBlobKey(projectSlug: string, updateId: string): string {
  return `${projectSlug}/u/${updateId}/bundle.zip`;
}
