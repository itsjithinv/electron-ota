import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';

import type { Logger } from '../util/logger';
import { mimeTypeFor } from './mime';
import { resolveBundlePath } from './resolve';

export interface BundleHandlerOptions {
  /**
   * Absolute path of the active bundle directory. Pass a function to let the
   * root change while the app runs (live activation re-points it at the newly
   * promoted bundle without re-registering the scheme).
   */
  bundleRoot: string | (() => string);
  host: string;
  logger: Logger;
  /**
   * Files at or below this size are read fully into memory instead of being
   * streamed, so no file descriptor outlives the response. Chromium can hold a
   * streamed body open long after the request (media elements, service-worker
   * caches, aborted fetches), and on Windows an open handle makes the bundle
   * directory undeletable (EBUSY/EPERM) — which breaks GC after a rollback or
   * a live swap. Renderer assets are almost all well under this bound.
   * Default 8 MiB; larger files still stream, with the fd closed on abort.
   */
  maxInMemoryBytes?: number;
}

const DEFAULT_MAX_IN_MEMORY_BYTES = 8 * 1024 * 1024;

/**
 * Request handler for the privileged `app://bundle/...` scheme. Serves the
 * active bundle's files as opaque bytes. `lstat` (not stat) is used so a
 * symlink that somehow appeared inside the bundle after extraction is refused
 * rather than followed out of the sandbox.
 */
export function createBundleProtocolHandler(
  options: BundleHandlerOptions,
): (request: Request) => Promise<Response> {
  const { bundleRoot, host, logger } = options;
  const maxInMemoryBytes = options.maxInMemoryBytes ?? DEFAULT_MAX_IN_MEMORY_BYTES;
  const rootOf = typeof bundleRoot === 'function' ? bundleRoot : (): string => bundleRoot;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.host !== host) {
      return new Response('not found', { status: 404 });
    }

    const filePath = resolveBundlePath(rootOf(), url.pathname);
    if (filePath === null) {
      logger.warn('blocked bundle request outside active bundle', { path: url.pathname });
      return new Response('forbidden', { status: 403 });
    }

    let stat;
    try {
      stat = await fs.lstat(filePath);
    } catch {
      return new Response('not found', { status: 404 });
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      logger.warn('blocked non-regular file in bundle', { path: url.pathname });
      return new Response('forbidden', { status: 403 });
    }

    const headers = {
      'content-type': mimeTypeFor(filePath),
      'content-length': String(stat.size),
    };

    // Small files: read and close immediately. No descriptor survives the
    // response, so the bundle directory stays deletable.
    if (stat.size <= maxInMemoryBytes) {
      try {
        const body = await fs.readFile(filePath);
        return new Response(body, { status: 200, headers });
      } catch {
        return new Response('not found', { status: 404 });
      }
    }

    // Large files still stream, but the descriptor is tied to the request's
    // abort signal so a cancelled load cannot leak it.
    const readable = createReadStream(filePath);
    request.signal?.addEventListener('abort', () => readable.destroy(), { once: true });
    const stream = Readable.toWeb(readable) as unknown as ReadableStream;
    return new Response(stream, { status: 200, headers });
  };
}
