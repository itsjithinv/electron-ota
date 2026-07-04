import fs from 'node:fs/promises';
import path from 'node:path';

import { sha256Hex, verifyCheckResponse } from '@electron-ota/core';
import { describe, expect, it } from 'vitest';

import { runInit } from '../src/commands/init';
import { runPromote, runRollback } from '../src/commands/deploys';
import { runStatus } from '../src/commands/status';
import { runUpdate } from '../src/commands/update';
import { loadConfig } from '../src/config';
import type { CliContext } from '../src/context';
import { readIndex } from '../src/tree';
import { tmpProject, writeRenderer } from './helpers';

async function initProject() {
  const project = await tmpProject();
  await writeRenderer(project.cwd);
  await runInit(
    { project: 'acme', runtime: 'runtime-7', publicUrl: 'https://updates.acme.dev' },
    project.ctx,
  );
  return project;
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

function trustedKeys(config: { keys: { keyId: string; publicKey: string } }) {
  return [{ keyId: config.keys.keyId, publicKey: config.keys.publicKey }];
}

describe('update (publish to static tree)', () => {
  it('publishes a signed update the SDK verification pipeline accepts', async () => {
    const { ctx, cwd } = await initProject();
    const result = await runUpdate({ channel: 'production', message: 'first' }, ctx);
    const config = await loadConfig(ctx);
    const root = path.join(cwd, 'updates-site');

    // /u/<id>/ artifacts
    const zip = await fs.readFile(path.join(root, 'u', result.updateId, 'bundle.zip'));
    expect(sha256Hex(zip)).toBe(result.sha256);

    // Channel manifests for every default platform × arch (3 × 2)
    expect(result.pointersWritten).toBe(6);
    const checkResponse = await readJson(
      path.join(root, 'production', 'darwin', 'arm64', 'runtime-7', 'manifest.json'),
    );

    // The exact verification an installed app runs:
    const verdict = verifyCheckResponse(checkResponse, trustedKeys(config));
    expect(verdict.ok).toBe(true);
    if (verdict.ok && verdict.response.type === 'update') {
      expect(verdict.response.manifest.updateId).toBe(result.updateId);
      expect(verdict.response.manifest.bundle.url).toBe(
        `https://updates.acme.dev/u/${result.updateId}/bundle.zip`,
      );
      expect(verdict.response.manifest.metadata).toEqual({ message: 'first' });
      expect(verdict.response.manifest.projectId).toBe('acme');
      expect(Number.isInteger(verdict.response.manifest.sequence)).toBe(true);
      expect(verdict.response.manifest.sequence).toBeGreaterThan(0);
    }

    const index = await readIndex(root);
    expect(index.channels['production']?.runtimes['runtime-7']?.active).toEqual({
      type: 'update',
      updateId: result.updateId,
    });
  });

  it('is deterministic: unchanged renderer → identical bundle sha256', async () => {
    const { ctx } = await initProject();
    const first = await runUpdate({ channel: 'production' }, ctx);
    const second = await runUpdate({ channel: 'production' }, ctx);
    expect(second.sha256).toBe(first.sha256);
    expect(second.updateId).not.toBe(first.updateId);
  });

  it('refuses to publish when the entrypoint is missing', async () => {
    const { ctx } = await initProject();
    await expect(
      runUpdate({ channel: 'production', entrypoint: 'missing.html' }, ctx),
    ).rejects.toThrow(/entrypoint/);
  });

  it('honors a --sequence override and rejects invalid values', async () => {
    const { ctx, cwd } = await initProject();
    const result = await runUpdate({ channel: 'production', sequence: 42 }, ctx);
    const envelope = (await readJson(
      path.join(cwd, 'updates-site', 'u', result.updateId, 'manifest.json'),
    )) as { manifest: { sequence: number } };
    expect(envelope.manifest.sequence).toBe(42);

    await expect(runUpdate({ channel: 'production', sequence: -1 }, ctx)).rejects.toThrow(
      /non-negative integer/,
    );
    await expect(runUpdate({ channel: 'production', sequence: 1.5 }, ctx)).rejects.toThrow(
      /non-negative integer/,
    );
  });

  it('refuses a non-https publicUrl (http is allowed only on localhost)', async () => {
    const { ctx } = await initProject();
    await expect(
      runUpdate({ channel: 'production', publicUrl: 'http://updates.acme.dev' }, ctx),
    ).rejects.toThrow(/https/);
    // Loopback http stays allowed for local development.
    await expect(
      runUpdate({ channel: 'production', publicUrl: 'http://localhost:8080' }, ctx),
    ).resolves.toBeTruthy();
    await expect(
      runUpdate({ channel: 'production', publicUrl: 'http://127.0.0.1:9000' }, ctx),
    ).resolves.toBeTruthy();
  });

  it('refuses to publish when config publicKey does not match the signing key', async () => {
    const { ctx } = await initProject();
    const config = await loadConfig(ctx);
    // Sabotage: config claims a different public key than the private key file.
    const { saveConfig } = await import('../src/config');
    const { generateSigningKeyPair } = await import('@electron-ota/core');
    config.keys.publicKey = generateSigningKeyPair().publicKey;
    await saveConfig(ctx, config);
    await expect(runUpdate({ channel: 'production' }, ctx)).rejects.toThrow(/does not verify/);
  });
});

/** Wall-clock sequences are millisecond-granular; guarantee strict increase. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('promote / rollback', () => {
  it('promote points another channel at the update, re-signed with a fresh sequence', async () => {
    const { ctx, cwd } = await initProject();
    const published = await runUpdate({ channel: 'preview' }, ctx);
    await tick();
    await runPromote({ updateId: published.updateId, channel: 'production' }, ctx);

    const config = await loadConfig(ctx);
    const original = (await readJson(
      path.join(cwd, 'updates-site', 'u', published.updateId, 'manifest.json'),
    )) as { manifest: { sequence: number; createdAt: string } };
    const checkResponse = await readJson(
      path.join(cwd, 'updates-site', 'production', 'linux', 'x64', 'runtime-7', 'manifest.json'),
    );
    const verdict = verifyCheckResponse(checkResponse, trustedKeys(config));
    expect(verdict.ok).toBe(true);
    if (verdict.ok && verdict.response.type === 'update') {
      expect(verdict.response.manifest.updateId).toBe(published.updateId);
      // Fresh sequence — devices holding the original would otherwise refuse.
      expect(verdict.response.manifest.sequence).toBeGreaterThan(original.manifest.sequence);
      // The build did not change: createdAt is preserved.
      expect(verdict.response.manifest.createdAt).toBe(original.manifest.createdAt);
    }
  });

  it('rollback with no --to returns to the previous update in history', async () => {
    const { ctx, cwd } = await initProject();
    const v1 = await runUpdate({ channel: 'production' }, ctx);
    await writeRenderer(cwd, 'dist/renderer', 'v2');
    const v2 = await runUpdate({ channel: 'production' }, ctx);
    expect(v2.updateId).not.toBe(v1.updateId);

    await runRollback({ channel: 'production' }, ctx);
    const index = await readIndex(path.join(cwd, 'updates-site'));
    expect(index.channels['production']?.runtimes['runtime-7']?.active).toEqual({
      type: 'update',
      updateId: v1.updateId,
    });
  });

  it('rollback re-signs the target manifest with a sequence newer than the bad deploy', async () => {
    const { ctx, cwd } = await initProject();
    const root = path.join(cwd, 'updates-site');
    const v1 = await runUpdate({ channel: 'production' }, ctx);
    await tick();
    await writeRenderer(cwd, 'dist/renderer', 'v2');
    const v2 = await runUpdate({ channel: 'production' }, ctx);
    await tick();
    await runRollback({ channel: 'production' }, ctx);

    const config = await loadConfig(ctx);
    const v1Original = (await readJson(path.join(root, 'u', v1.updateId, 'manifest.json'))) as {
      manifest: { sequence: number; createdAt: string };
    };
    const v2Envelope = (await readJson(path.join(root, 'u', v2.updateId, 'manifest.json'))) as {
      manifest: { sequence: number };
    };
    const pointer = await readJson(
      path.join(root, 'production', 'darwin', 'x64', 'runtime-7', 'manifest.json'),
    );

    // A device that already accepted v2's sequence must accept the rollback.
    const verdict = verifyCheckResponse(pointer, trustedKeys(config), {
      lastAcceptedSequence: v2Envelope.manifest.sequence,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok && verdict.response.type === 'update') {
      expect(verdict.response.manifest.updateId).toBe(v1.updateId);
      expect(verdict.response.manifest.sequence).toBeGreaterThan(v2Envelope.manifest.sequence);
      expect(verdict.response.manifest.createdAt).toBe(v1Original.manifest.createdAt);
    }

    // The immutable /u/<id>/ record keeps its original signature and sequence.
    const v1After = (await readJson(path.join(root, 'u', v1.updateId, 'manifest.json'))) as {
      manifest: { sequence: number };
    };
    expect(v1After.manifest.sequence).toBe(v1Original.manifest.sequence);
  });

  it('rollback to an update fails clearly when the private key is unavailable', async () => {
    const { ctx, cwd } = await initProject();
    const v1 = await runUpdate({ channel: 'production' }, ctx);
    await writeRenderer(cwd, 'dist/renderer', 'v2');
    await runUpdate({ channel: 'production' }, ctx);
    await fs.rm(path.join(cwd, '.electron-ota'), { recursive: true, force: true });
    await expect(runRollback({ channel: 'production', to: v1.updateId }, ctx)).rejects.toThrow(
      /signing key/,
    );
  });

  it('rollback --to embedded publishes a signed, scoped, expiring directive', async () => {
    const { ctx, cwd } = await initProject();
    await runUpdate({ channel: 'production' }, ctx);
    await runRollback({ channel: 'production', to: 'embedded', reason: 'bad-deploy' }, ctx);

    const config = await loadConfig(ctx);
    const response = await readJson(
      path.join(cwd, 'updates-site', 'production', 'win32', 'x64', 'runtime-7', 'manifest.json'),
    );
    const verdict = verifyCheckResponse(response, trustedKeys(config));
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.response.type).toBe('rollBackToEmbedded');
      if (verdict.response.type === 'rollBackToEmbedded') {
        expect(verdict.response.reason).toBe('bad-deploy');
        expect(verdict.response.projectId).toBe('acme');
        expect(verdict.response.channel).toBe('production');
        const issued = Date.parse(verdict.response.parameters.issuedAt);
        const expires = Date.parse(verdict.response.parameters.expiresAt);
        expect(expires - issued).toBe(48 * 3_600_000); // default 48h window
      }
    }
  });

  it('rollback --to embedded honors --expires-hours and rejects bad values', async () => {
    const { ctx, cwd } = await initProject();
    await runUpdate({ channel: 'production' }, ctx);
    await runRollback({ channel: 'production', to: 'embedded', expiresHours: 6 }, ctx);

    const response = (await readJson(
      path.join(cwd, 'updates-site', 'production', 'darwin', 'arm64', 'runtime-7', 'manifest.json'),
    )) as { parameters: { issuedAt: string; expiresAt: string } };
    expect(
      Date.parse(response.parameters.expiresAt) - Date.parse(response.parameters.issuedAt),
    ).toBe(6 * 3_600_000);

    await expect(
      runRollback({ channel: 'production', to: 'embedded', expiresHours: 0 }, ctx),
    ).rejects.toThrow(/--expires-hours/);
    await expect(
      runRollback({ channel: 'production', to: 'embedded', expiresHours: 100_000 }, ctx),
    ).rejects.toThrow(/--expires-hours/);
  });

  it('rollback refuses an update from a different runtime line', async () => {
    const { ctx } = await initProject();
    const other = await runUpdate({ channel: 'production', runtime: 'runtime-8' }, ctx);
    await expect(
      runRollback({ channel: 'production', to: other.updateId, runtime: 'runtime-7' }, ctx),
    ).rejects.toThrow(/does not support runtime/);
  });

  it('rollback with no history explains what to do', async () => {
    const { ctx } = await initProject();
    await expect(runRollback({ channel: 'production' }, ctx)).rejects.toThrow(/--to/);
  });
});

describe('publish-time name validation (core schema reuse)', () => {
  it('rejects a Windows-reserved or path-unsafe channel with a clear message', async () => {
    const { ctx } = await initProject();
    await expect(runUpdate({ channel: 'NUL' }, ctx)).rejects.toThrow(/invalid channel "NUL"/);
    await expect(runUpdate({ channel: 'prod/../../etc' }, ctx)).rejects.toThrow(
      /invalid channel/,
    );
  });

  it('rejects a bad runtime version at publish time, naming the value', async () => {
    const { ctx } = await initProject();
    await expect(runUpdate({ channel: 'production', runtime: 'COM1' }, ctx)).rejects.toThrow(
      /invalid runtime version "COM1"/,
    );
    await expect(
      runUpdate({ channel: 'production', runtime: 'runtime 7' }, ctx),
    ).rejects.toThrow(/invalid runtime version "runtime 7"/);
    await expect(
      runUpdate({ channel: 'production', runtime: 'runtime-7.' }, ctx),
    ).rejects.toThrow(/invalid runtime version "runtime-7\."/);
  });

  it('rejects a bad --runtime at init time before writing anything', async () => {
    const { ctx, cwd } = await tmpProject();
    await expect(runInit({ project: 'acme', runtime: 'CON' }, ctx)).rejects.toThrow(
      /invalid --runtime "CON"/,
    );
    await expect(fs.access(path.join(cwd, 'electron-ota.config.json'))).rejects.toThrow();
  });
});

describe('post-rotation publish warning', () => {
  const ROTATION_WARNING = 'PUBLISHING WITH A ROTATED KEY';

  it('never warns before any rotation', async () => {
    const { ctx } = await initProject();
    const logs: string[] = [];
    await runUpdate({ channel: 'production' }, { ...ctx, log: (m) => logs.push(m) });
    expect(logs.join('\n')).not.toContain(ROTATION_WARNING);
  });

  it('warns on the first publish after a rotation, then goes quiet', async () => {
    const { ctx } = await initProject();
    await runUpdate({ channel: 'production' }, ctx); // history for the original key
    const { runKeysRotate } = await import('../src/commands/keys');
    await runKeysRotate(ctx);

    const firstLogs: string[] = [];
    await runUpdate({ channel: 'production' }, { ...ctx, log: (m) => firstLogs.push(m) });
    const firstOutput = firstLogs.join('\n');
    expect(firstOutput).toContain(ROTATION_WARNING);
    expect(firstOutput).toContain('REJECT');
    // Warn-only: the publish itself succeeded.
    expect(firstOutput).toContain('✓ published');

    // The new keyId is now recorded in index.json — no more warning.
    const secondLogs: string[] = [];
    await runUpdate({ channel: 'production' }, { ...ctx, log: (m) => secondLogs.push(m) });
    expect(secondLogs.join('\n')).not.toContain(ROTATION_WARNING);
  });

  it('treats pre-existing history without keyId as unknown → warns', async () => {
    const { ctx, cwd } = await initProject();
    await runUpdate({ channel: 'production' }, ctx);
    const { runKeysRotate } = await import('../src/commands/keys');
    await runKeysRotate(ctx);
    await runUpdate({ channel: 'production' }, ctx); // records the new keyId

    // Simulate an index written by an older CLI: strip all keyId fields.
    const root = path.join(cwd, 'updates-site');
    const index = await readIndex(root);
    for (const record of Object.values(index.updates)) delete record.keyId;
    const { writeIndex } = await import('../src/tree');
    await writeIndex(root, index);

    const logs: string[] = [];
    await runUpdate({ channel: 'production' }, { ...ctx, log: (m) => logs.push(m) });
    expect(logs.join('\n')).toContain(ROTATION_WARNING);
  });

  it('records the signing keyId per published update', async () => {
    const { ctx, cwd } = await initProject();
    const result = await runUpdate({ channel: 'production' }, ctx);
    const config = await loadConfig(ctx);
    const index = await readIndex(path.join(cwd, 'updates-site'));
    expect(index.updates[result.updateId]?.keyId).toBe(config.keys.keyId);
  });
});

describe('status', () => {
  it('reports active update and history', async () => {
    const project = await initProject();
    const { ctx } = project;
    const published = await runUpdate({ channel: 'production' }, ctx);
    const logs: string[] = [];
    const quietCtx: CliContext = { ...ctx, log: (m) => logs.push(m) };
    await runStatus({}, quietCtx);
    const output = logs.join('\n');
    expect(output).toContain('production');
    expect(output).toContain(published.updateId);
  });
});
