import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';

import { runInit } from '../src/commands/init';
import {
  cacheControlFor,
  contentTypeFor,
  parseS3Uri,
  planSync,
  runSync,
  type S3LikeClient,
} from '../src/commands/sync';
import { CliError } from '../src/context';
import { tmpProject } from './helpers';

const TREE_FILES: Record<string, string> = {
  'u/update_1/bundle.zip': 'zip-bytes-1',
  'u/update_1/manifest.json': '{"manifest":1}',
  'u/update_2/bundle.zip': 'zip-bytes-2',
  'u/update_2/manifest.json': '{"manifest":2}',
  'binaries/production/darwin/arm64/latest-mac.yml': 'version: 1.2.3',
  'production/darwin/arm64/runtime-7/manifest.json': '{"pointer":true}',
  'production/win32/x64/runtime-7/manifest.json': '{"pointer":true}',
  'index.json': '{"updates":{}}',
};

async function projectWithTree() {
  const project = await tmpProject();
  await runInit({ project: 'acme', runtime: 'runtime-7' }, project.ctx);
  const root = path.join(project.cwd, 'updates-site');
  for (const [rel, body] of Object.entries(TREE_FILES)) {
    const file = path.join(root, ...rel.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  return project;
}

/** Mock S3: HeadObject → NotFound by default (everything uploads); records order. */
function mockS3(options?: {
  head?: (key: string) => { ETag: string; ContentLength: number } | undefined;
  failPut?: (key: string) => boolean;
}) {
  const puts: { key: string; cacheControl?: string; contentType?: string }[] = [];
  const heads: string[] = [];
  const client: S3LikeClient = {
    async send(command: unknown) {
      if (command instanceof HeadObjectCommand) {
        const key = command.input.Key as string;
        heads.push(key);
        const found = options?.head?.(key);
        if (found) return found;
        throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
      }
      if (command instanceof PutObjectCommand) {
        const key = command.input.Key as string;
        if (options?.failPut?.(key)) throw new Error(`injected failure for ${key}`);
        puts.push({
          key,
          cacheControl: command.input.CacheControl,
          contentType: command.input.ContentType,
        });
        return {};
      }
      throw new Error(`unexpected command ${String((command as object)?.constructor?.name)}`);
    },
  };
  return { client, puts, heads };
}

describe('parseS3Uri', () => {
  it('splits bucket and prefix, trimming trailing slashes', () => {
    expect(parseS3Uri('s3://bucket')).toEqual({ bucket: 'bucket', prefix: '' });
    expect(parseS3Uri('s3://bucket/updates/')).toEqual({ bucket: 'bucket', prefix: 'updates' });
    expect(parseS3Uri('s3://bucket/a/b')).toEqual({ bucket: 'bucket', prefix: 'a/b' });
  });

  it('rejects non-s3 URIs', () => {
    expect(() => parseS3Uri('https://bucket.s3.amazonaws.com')).toThrow(CliError);
    expect(() => parseS3Uri('s3://')).toThrow(CliError);
  });
});

describe('planSync (pure phase partitioning)', () => {
  it('splits the tree into immutable → pointers → index phases', () => {
    const plan = planSync(Object.keys(TREE_FILES));
    expect(plan.immutable.map((f) => f.relPath).sort()).toEqual([
      'binaries/production/darwin/arm64/latest-mac.yml',
      'u/update_1/bundle.zip',
      'u/update_1/manifest.json',
      'u/update_2/bundle.zip',
      'u/update_2/manifest.json',
    ]);
    expect(plan.pointers.map((f) => f.relPath).sort()).toEqual([
      'production/darwin/arm64/runtime-7/manifest.json',
      'production/win32/x64/runtime-7/manifest.json',
    ]);
    expect(plan.index.map((f) => f.relPath)).toEqual(['index.json']);
  });

  it('treats unknown files as pointers (later phase = safer)', () => {
    const plan = planSync(['weird/extra.txt']);
    expect(plan.pointers.map((f) => f.relPath)).toEqual(['weird/extra.txt']);
    expect(plan.immutable).toEqual([]);
  });

  it('only root index.json is the index phase — u/…/index.json stays immutable', () => {
    const plan = planSync(['index.json', 'u/update_1/index.json']);
    expect(plan.index.map((f) => f.relPath)).toEqual(['index.json']);
    expect(plan.immutable.map((f) => f.relPath)).toEqual(['u/update_1/index.json']);
  });
});

describe('cache-control and content-type', () => {
  it('u/ artifacts are immutable, everything else must revalidate', () => {
    expect(cacheControlFor('u/update_1/bundle.zip')).toBe('public, max-age=31536000, immutable');
    expect(cacheControlFor('u/update_1/manifest.json')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(cacheControlFor('production/darwin/arm64/runtime-7/manifest.json')).toBe('no-cache');
    expect(cacheControlFor('binaries/production/darwin/arm64/latest-mac.yml')).toBe('no-cache');
    expect(cacheControlFor('index.json')).toBe('no-cache');
  });

  it('content types follow the extension', () => {
    expect(contentTypeFor('u/x/bundle.zip')).toBe('application/zip');
    expect(contentTypeFor('index.json')).toBe('application/json');
    expect(contentTypeFor('binaries/p/d/a/latest-mac.yml')).toBe('text/yaml');
    expect(contentTypeFor('u/x/blob.bin')).toBe('application/octet-stream');
  });
});

describe('runSync', () => {
  it('uploads every file in strict phase order with the right headers', async () => {
    const { ctx } = await projectWithTree();
    const { client, puts } = mockS3();
    const result = await runSync({ s3Uri: 's3://bucket/updates' }, ctx, () => client);

    expect(result.uploaded).toHaveLength(Object.keys(TREE_FILES).length);
    expect(puts).toHaveLength(Object.keys(TREE_FILES).length);

    // Phase boundaries: all immutable keys strictly before all pointer keys,
    // and index.json dead last.
    const phaseOf = (key: string) =>
      key.startsWith('updates/u/') || key.startsWith('updates/binaries/')
        ? 0
        : key === 'updates/index.json'
          ? 2
          : 1;
    const phases = puts.map((p) => phaseOf(p.key));
    expect([...phases].sort((a, b) => a - b)).toEqual(phases); // never decreases
    expect(puts.at(-1)?.key).toBe('updates/index.json');

    // Keys carry the prefix; headers match the plan.
    const bundle = puts.find((p) => p.key === 'updates/u/update_1/bundle.zip');
    expect(bundle?.cacheControl).toBe('public, max-age=31536000, immutable');
    expect(bundle?.contentType).toBe('application/zip');
    const pointer = puts.find(
      (p) => p.key === 'updates/production/darwin/arm64/runtime-7/manifest.json',
    );
    expect(pointer?.cacheControl).toBe('no-cache');
    expect(pointer?.contentType).toBe('application/json');
    const feed = puts.find((p) => p.key.endsWith('latest-mac.yml'));
    expect(feed?.contentType).toBe('text/yaml');
    expect(feed?.cacheControl).toBe('no-cache');
  });

  it('skips objects whose S3 ETag matches the local MD5', async () => {
    const { ctx } = await projectWithTree();
    const { createHash } = await import('node:crypto');
    const unchangedKey = 'updates/u/update_1/bundle.zip';
    const body = TREE_FILES['u/update_1/bundle.zip']!;
    const md5 = createHash('md5').update(body).digest('hex');
    const { client, puts } = mockS3({
      head: (key) =>
        key === unchangedKey ? { ETag: `"${md5}"`, ContentLength: body.length } : undefined,
    });

    const result = await runSync({ s3Uri: 's3://bucket/updates' }, ctx, () => client);
    expect(result.skipped).toEqual(['u/update_1/bundle.zip']);
    expect(puts.map((p) => p.key)).not.toContain(unchangedKey);
    expect(puts).toHaveLength(Object.keys(TREE_FILES).length - 1);
  });

  it('re-uploads when the remote ETag is multipart (contains a dash)', async () => {
    const { ctx } = await projectWithTree();
    const body = TREE_FILES['u/update_1/bundle.zip']!;
    const { client, puts } = mockS3({
      head: (key) =>
        key === 'updates/u/update_1/bundle.zip'
          ? { ETag: '"abc123-4"', ContentLength: body.length }
          : undefined,
    });
    await runSync({ s3Uri: 's3://bucket/updates' }, ctx, () => client);
    expect(puts.map((p) => p.key)).toContain('updates/u/update_1/bundle.zip');
  });

  it('a phase-1 failure aborts before any channel pointer is touched', async () => {
    const { ctx } = await projectWithTree();
    const { client, puts } = mockS3({ failPut: (key) => key.startsWith('updates/u/') });

    await expect(runSync({ s3Uri: 's3://bucket/updates' }, ctx, () => client)).rejects.toThrow(
      /phase 1.*No channel pointers were touched/s,
    );
    expect(puts.every((p) => p.key.startsWith('updates/u/') || p.key.startsWith('updates/binaries/'))).toBe(
      true,
    );
    expect(puts.map((p) => p.key)).not.toContain('updates/index.json');
  });

  it('--dry-run prints the phased plan and performs zero S3 calls', async () => {
    const { ctx, logs } = await projectWithTree();
    let factoryCalls = 0;
    const { client, puts, heads } = mockS3();

    const result = await runSync({ s3Uri: 's3://bucket/updates', dryRun: true }, ctx, () => {
      factoryCalls += 1;
      return client;
    });

    expect(result).toEqual({ uploaded: [], skipped: [], dryRun: true });
    expect(factoryCalls).toBe(0);
    expect(puts).toHaveLength(0);
    expect(heads).toHaveLength(0);
    const output = logs.join('\n');
    expect(output).toContain('phase 1/3');
    expect(output).toContain('phase 2/3');
    expect(output).toContain('phase 3/3');
    expect(output).toContain('u/update_1/bundle.zip');
    expect(output).toContain('nothing uploaded');
  });

  it('fails clearly when the static tree does not exist', async () => {
    const { ctx } = await tmpProject();
    await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
    const { client } = mockS3();
    await expect(runSync({ s3Uri: 's3://bucket' }, ctx, () => client)).rejects.toThrow(
      /static tree not found/,
    );
  });
});
