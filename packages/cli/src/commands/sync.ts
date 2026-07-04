import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';

import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';

import { loadConfig } from '../config';
import { CliError, type CliContext } from '../context';

/**
 * `electron-ota sync <s3-uri>` — ordered publish of the static tree.
 *
 * A plain `aws s3 sync` uploads in arbitrary order, so a device can fetch a
 * channel manifest.json that points at a bundle.zip which has not landed yet —
 * a fleet-wide window of failed checks in the middle of every deploy. This
 * command uploads in three strictly ordered phases with a hard barrier
 * between them:
 *
 *   1. immutable content: everything under u/ and binaries/ (bundles,
 *      per-update manifest copies, updater feeds)
 *   2. channel pointers: <channel>/<platform>/<arch>/<runtime>/manifest.json
 *   3. index.json (publish history) last
 *
 * If phase 1 fails, nothing device-visible has changed; the pointers still
 * reference only content that already exists.
 */

/** Files at or above this size are uploaded via @aws-sdk/lib-storage multipart. */
const MULTIPART_THRESHOLD = 64 * 1024 * 1024;

export type SyncPhase = 'immutable' | 'pointers' | 'index';

export interface PlannedUpload {
  /** posix-style path relative to the static root (doubles as the S3 key suffix). */
  relPath: string;
  phase: SyncPhase;
  cacheControl: string;
  contentType: string;
}

export interface SyncPlan {
  immutable: PlannedUpload[];
  pointers: PlannedUpload[];
  index: PlannedUpload[];
}

/** Minimal S3 surface the uploader needs — injected in tests. */
export interface S3LikeClient {
  send(command: unknown): Promise<unknown>;
}

export interface SyncOptions {
  s3Uri: string;
  staticOut?: string;
  region?: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  dryRun?: boolean;
}

export function parseS3Uri(uri: string): { bucket: string; prefix: string } {
  const match = /^s3:\/\/([^/]+)(?:\/(.*))?$/.exec(uri);
  if (!match || !match[1]) {
    throw new CliError(`"${uri}" is not an s3:// URI — expected s3://bucket[/prefix]`);
  }
  const prefix = (match[2] ?? '').replace(/\/+$/, '');
  return { bucket: match[1], prefix };
}

export function contentTypeFor(relPath: string): string {
  switch (path.posix.extname(relPath).toLowerCase()) {
    case '.zip':
      return 'application/zip';
    case '.json':
      return 'application/json';
    case '.yml':
    case '.yaml':
      return 'text/yaml';
    case '.html':
      return 'text/html';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Cache split: /u/<id>/ artifacts never change once published — let CDNs and
 * devices cache them forever. Everything else (channel pointers, updater
 * feeds under binaries/, index.json) is a mutable pointer that devices must
 * revalidate on every check.
 */
export function cacheControlFor(relPath: string): string {
  return relPath.startsWith('u/') ? 'public, max-age=31536000, immutable' : 'no-cache';
}

/**
 * Pure phase partitioning over relative file paths (posix separators).
 * Anything that is neither immutable content nor index.json is treated as a
 * channel pointer — unknown files are safer in the later phase.
 */
export function planSync(relPaths: readonly string[]): SyncPlan {
  const plan: SyncPlan = { immutable: [], pointers: [], index: [] };
  for (const relPath of [...relPaths].sort()) {
    const phase: SyncPhase =
      relPath.startsWith('u/') || relPath.startsWith('binaries/')
        ? 'immutable'
        : relPath === 'index.json'
          ? 'index'
          : 'pointers';
    plan[phase].push({
      relPath,
      phase,
      cacheControl: cacheControlFor(relPath),
      contentType: contentTypeFor(relPath),
    });
  }
  return plan;
}

async function walkTree(root: string, dir = root): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    // Skip dotfiles: writeFileAtomic temp files and editor droppings.
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkTree(root, abs)));
    } else if (entry.isFile()) {
      out.push(path.relative(root, abs).split(path.sep).join('/'));
    }
  }
  return out;
}

async function md5Hex(file: string): Promise<string> {
  const hash = createHash('md5');
  await new Promise<void>((resolve, reject) => {
    createReadStream(file)
      .on('data', (c) => hash.update(c))
      .on('end', resolve)
      .on('error', reject);
  });
  return hash.digest('hex');
}

/**
 * Skip-unchanged heuristic: for single-part objects S3's ETag IS the MD5 of
 * the body, so a matching size + MD5 means the object is already there and we
 * skip it. Multipart ETags (they contain a "-") are not a content hash, and
 * we do not reconstruct the part-level checksum — for those, and for any
 * HeadObject error other than a clean 404, we upload again. Re-uploading an
 * identical immutable file is harmless; serving a stale one is not.
 * Correctness over cleverness.
 */
async function isAlreadyUploaded(
  client: S3LikeClient,
  bucket: string,
  key: string,
  file: string,
  size: number,
): Promise<boolean> {
  let head: { ETag?: string; ContentLength?: number };
  try {
    head = (await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))) as {
      ETag?: string;
      ContentLength?: number;
    };
  } catch {
    return false; // missing object (404) or transient head failure — upload.
  }
  const etag = head.ETag?.replace(/"/g, '') ?? '';
  if (head.ContentLength !== size) return false;
  if (etag.includes('-') || size >= MULTIPART_THRESHOLD) return false; // multipart — in doubt.
  return etag === (await md5Hex(file));
}

async function uploadFile(
  client: S3LikeClient,
  bucket: string,
  key: string,
  file: string,
  planned: PlannedUpload,
  size: number,
): Promise<void> {
  const common = {
    Bucket: bucket,
    Key: key,
    CacheControl: planned.cacheControl,
    ContentType: planned.contentType,
  };
  if (size >= MULTIPART_THRESHOLD) {
    await new Upload({
      client: client as S3Client,
      params: { ...common, Body: createReadStream(file) },
    }).done();
    return;
  }
  await client.send(new PutObjectCommand({ ...common, Body: await fs.readFile(file) }));
}

export interface SyncResult {
  uploaded: string[];
  skipped: string[];
  dryRun: boolean;
}

export async function runSync(
  options: SyncOptions,
  ctx: CliContext,
  clientFactory?: () => S3LikeClient,
): Promise<SyncResult> {
  const config = await loadConfig(ctx);
  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const { bucket, prefix } = parseS3Uri(options.s3Uri);

  let relPaths: string[];
  try {
    relPaths = await walkTree(staticRoot);
  } catch {
    throw new CliError(`static tree not found at ${staticRoot} — publish an update first`);
  }
  if (relPaths.length === 0) {
    throw new CliError(`static tree at ${staticRoot} is empty — publish an update first`);
  }

  const plan = planSync(relPaths);
  const phases: { name: string; files: PlannedUpload[] }[] = [
    { name: 'phase 1/3 immutable content (u/, binaries/)', files: plan.immutable },
    { name: 'phase 2/3 channel pointers', files: plan.pointers },
    { name: 'phase 3/3 index.json', files: plan.index },
  ];

  if (options.dryRun) {
    ctx.log(`dry run — would sync ${staticRoot} → s3://${bucket}${prefix ? `/${prefix}` : ''}`);
    for (const phase of phases) {
      ctx.log(`${phase.name}: ${phase.files.length} file(s)`);
      for (const f of phase.files) ctx.log(`  ${f.relPath} (${f.cacheControl})`);
    }
    ctx.log('nothing uploaded (--dry-run)');
    return { uploaded: [], skipped: [], dryRun: true };
  }

  const client =
    clientFactory?.() ??
    new S3Client({
      ...(options.region !== undefined && { region: options.region }),
      ...(options.endpoint !== undefined && { endpoint: options.endpoint }),
      ...(options.forcePathStyle !== undefined && { forcePathStyle: options.forcePathStyle }),
    });

  const uploaded: string[] = [];
  const skipped: string[] = [];
  ctx.log(`syncing ${staticRoot} → s3://${bucket}${prefix ? `/${prefix}` : ''}`);

  for (const [i, phase] of phases.entries()) {
    let phaseUploaded = 0;
    for (const planned of phase.files) {
      const file = path.join(staticRoot, ...planned.relPath.split('/'));
      const key = prefix ? `${prefix}/${planned.relPath}` : planned.relPath;
      const { size } = await fs.stat(file);
      if (await isAlreadyUploaded(client, bucket, key, file, size)) {
        skipped.push(planned.relPath);
        continue;
      }
      try {
        await uploadFile(client, bucket, key, file, planned, size);
      } catch (error) {
        // Hard barrier: a failure aborts before anything from a later phase
        // goes up. After phase 1 failures nothing device-visible changed.
        const detail = error instanceof Error ? error.message : String(error);
        throw new CliError(
          `upload failed in ${phase.name} at ${planned.relPath}: ${detail}. ` +
            (i === 0
              ? 'No channel pointers were touched — devices still see the previous deploy. Re-run sync.'
              : 'Some channel pointers may be updated and some not; re-run sync to converge.'),
        );
      }
      uploaded.push(planned.relPath);
      phaseUploaded += 1;
    }
    ctx.log(
      `✓ ${phase.name}: ${phaseUploaded} uploaded, ${phase.files.length - phaseUploaded} unchanged`,
    );
  }

  ctx.log(`✓ sync complete — ${uploaded.length} uploaded, ${skipped.length} unchanged`);
  return { uploaded, skipped, dryRun: false };
}
