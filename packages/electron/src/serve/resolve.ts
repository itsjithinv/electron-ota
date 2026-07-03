import path from 'node:path';

import { isSafeRelativePath } from '@electron-ota/core';

/**
 * Maps an `app://bundle/...` URL path onto a file inside the active bundle
 * directory, or returns null for anything that is not a plain confined
 * relative path. This is the request-time half of the traversal defense —
 * extraction already rejected hostile archives, but the handler trusts
 * nothing anyway.
 */
export function resolveBundlePath(bundleRoot: string, urlPathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPathname);
  } catch {
    return null;
  }
  const relative = decoded.replace(/^\/+/, '');
  if (relative === '' || !isSafeRelativePath(relative)) return null;

  const root = path.resolve(bundleRoot);
  const resolved = path.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}
