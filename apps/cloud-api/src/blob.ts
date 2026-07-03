import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Bundle blob storage. The filesystem implementation covers self-hosting
 * (bundles live under the API's data dir and are served by the API with
 * Range support); an S3/MinIO implementation slots in behind this interface
 * for CDN-fronted deployments (follow-up — see docs/PLAN.md).
 */
export interface BlobStore {
  put(key: string, data: Uint8Array): Promise<void>;
  /** Returns null when the blob does not exist. */
  stat(key: string): Promise<{ size: number } | null>;
  createReadStream(key: string, start?: number): NodeJS.ReadableStream;
  delete(key: string): Promise<void>;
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

  async put(key: string, data: Uint8Array): Promise<void> {
    const file = this.resolve(key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  }

  async stat(key: string): Promise<{ size: number } | null> {
    try {
      const stat = await fs.stat(this.resolve(key));
      return stat.isFile() ? { size: stat.size } : null;
    } catch {
      return null;
    }
  }

  createReadStream(key: string, start = 0): NodeJS.ReadableStream {
    return createReadStream(this.resolve(key), start > 0 ? { start } : {});
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.resolve(key), { force: true });
  }
}

export function bundleBlobKey(projectSlug: string, updateId: string): string {
  return `${projectSlug}/u/${updateId}/bundle.zip`;
}
