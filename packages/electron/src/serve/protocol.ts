import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';

import type { Logger } from '../util/logger';
import { mimeTypeFor } from './mime';
import { resolveBundlePath } from './resolve';

export interface BundleHandlerOptions {
  /** Absolute path of the active bundle directory — resolved ONCE at start(). */
  bundleRoot: string;
  host: string;
  logger: Logger;
}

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

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.host !== host) {
      return new Response('not found', { status: 404 });
    }

    const filePath = resolveBundlePath(bundleRoot, url.pathname);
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

    const stream = Readable.toWeb(createReadStream(filePath)) as unknown as ReadableStream;
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': mimeTypeFor(filePath),
        'content-length': String(stat.size),
      },
    });
  };
}
