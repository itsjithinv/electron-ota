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

describe('promote / rollback', () => {
  it('promote points another channel at an existing update', async () => {
    const { ctx, cwd } = await initProject();
    const published = await runUpdate({ channel: 'preview' }, ctx);
    await runPromote({ updateId: published.updateId, channel: 'production' }, ctx);

    const config = await loadConfig(ctx);
    const checkResponse = await readJson(
      path.join(cwd, 'updates-site', 'production', 'linux', 'x64', 'runtime-7', 'manifest.json'),
    );
    const verdict = verifyCheckResponse(checkResponse, trustedKeys(config));
    expect(verdict.ok).toBe(true);
    if (verdict.ok && verdict.response.type === 'update') {
      expect(verdict.response.manifest.updateId).toBe(published.updateId);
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

  it('rollback --to embedded publishes a signed directive the SDK accepts', async () => {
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
      }
    }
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
