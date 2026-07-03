import path from 'node:path';

/**
 * On-disk layout under `<userData>/electron-ota/`. Everything lives outside
 * the app bundle: rewriting files inside `.app`/`Program Files` would break
 * macOS code signature / ASAR integrity and require elevation on Windows.
 */
export interface OtaPaths {
  root: string;
  stateFile: string;
  updatesDir: string;
  downloadsDir: string;
  locksDir: string;
  logsDir: string;
}

export function otaPaths(storageRoot: string): OtaPaths {
  const root = path.join(storageRoot, 'electron-ota');
  return {
    root,
    stateFile: path.join(root, 'state.json'),
    updatesDir: path.join(root, 'updates'),
    downloadsDir: path.join(root, 'downloads'),
    locksDir: path.join(root, 'locks'),
    logsDir: path.join(root, 'logs'),
  };
}

export function updateDir(paths: OtaPaths, updateId: string): string {
  return path.join(paths.updatesDir, updateId);
}

/**
 * Served files live under `bundle/` with the signed manifest beside them, so
 * the app:// handler root never exposes update metadata by accident.
 */
export function bundleDir(paths: OtaPaths, updateId: string): string {
  return path.join(updateDir(paths, updateId), 'bundle');
}

export function updateManifestFile(paths: OtaPaths, updateId: string): string {
  return path.join(updateDir(paths, updateId), 'manifest.json');
}

export function downloadFile(paths: OtaPaths, updateId: string): string {
  return path.join(paths.downloadsDir, `${updateId}.zip.partial`);
}
