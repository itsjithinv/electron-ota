import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runInit } from '../src/commands/init';
import { runKeysGenerate, runKeysRotate } from '../src/commands/keys';
import { loadConfig } from '../src/config';
import { CliError } from '../src/context';
import { loadPrivateKey } from '../src/keys';
import { tmpProject } from './helpers';

describe('init', () => {
  it('scaffolds config, keypair, and gitignore', async () => {
    const { ctx, cwd, logs } = await tmpProject();
    const config = await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);

    expect(config.project).toBe('acme');
    expect(config.runtimeVersion).toBe('runtime-7');
    expect(config.keys.keyId).toMatch(/^key_/);

    const keyFile = path.join(cwd, config.keys.privateKeyFile);
    const stat = await fs.stat(keyFile);
    if (process.platform !== 'win32') expect(stat.mode & 0o077).toBe(0);

    const gitignore = await fs.readFile(path.join(cwd, '.gitignore'), 'utf8');
    expect(gitignore).toContain('.electron-ota/keys/');

    // Printed snippet contains the public key for app embedding.
    expect(logs.join('\n')).toContain(config.keys.publicKey);

    // Round-trips through loadConfig.
    expect((await loadConfig(ctx)).keys.keyId).toBe(config.keys.keyId);
  });

  it('refuses to overwrite an existing config without --force', async () => {
    const { ctx } = await tmpProject();
    await runInit({}, ctx);
    await expect(runInit({}, ctx)).rejects.toThrow(CliError);
    await expect(runInit({ force: true }, ctx)).resolves.toBeTruthy();
  });

  it('derives the project name from package.json', async () => {
    const { ctx, cwd } = await tmpProject();
    await fs.writeFile(path.join(cwd, 'package.json'), JSON.stringify({ name: '@acme/desktop' }));
    const config = await runInit({}, ctx);
    expect(config.project).toBe('acme-desktop');
  });
});

describe('keys', () => {
  it('generate replaces the active key', async () => {
    const { ctx } = await tmpProject();
    const initial = await runInit({}, ctx);
    const next = await runKeysGenerate(ctx);
    expect(next.keyId).not.toBe(initial.keys.keyId);
    const config = await loadConfig(ctx);
    expect(config.keys.keyId).toBe(next.keyId);
  });

  it('rotate retires the previous public key', async () => {
    const { ctx } = await tmpProject();
    const initial = await runInit({}, ctx);
    await runKeysRotate(ctx);
    const config = await loadConfig(ctx);
    expect(config.retiredKeys).toEqual([
      { keyId: initial.keys.keyId, publicKey: initial.keys.publicKey },
    ]);
    expect(config.keys.keyId).not.toBe(initial.keys.keyId);
  });

  it('rotating twice accumulates retiredKeys in order', async () => {
    const { ctx } = await tmpProject();
    const initial = await runInit({}, ctx);
    const first = await runKeysRotate(ctx);
    await runKeysRotate(ctx);
    const config = await loadConfig(ctx);
    expect(config.retiredKeys.map((k) => k.keyId)).toEqual([initial.keys.keyId, first.keyId]);
  });

  it('generate re-ensures the keys dir is gitignored', async () => {
    const { ctx, cwd } = await tmpProject();
    await runInit({}, ctx);
    await fs.rm(path.join(cwd, '.gitignore')); // someone deleted the entry since init
    await runKeysGenerate(ctx);
    const gitignore = await fs.readFile(path.join(cwd, '.gitignore'), 'utf8');
    expect(gitignore).toContain('.electron-ota/keys/');
  });

  it('rotate re-ensures the keys dir is gitignored', async () => {
    const { ctx, cwd } = await tmpProject();
    await runInit({}, ctx);
    await fs.writeFile(path.join(cwd, '.gitignore'), 'node_modules/\n'); // entry lost
    await runKeysRotate(ctx);
    const gitignore = await fs.readFile(path.join(cwd, '.gitignore'), 'utf8');
    expect(gitignore).toContain('.electron-ota/keys/');
    expect(gitignore).toContain('node_modules/'); // existing content preserved
  });
});

describe('private key hygiene', () => {
  it('loads from ELECTRON_OTA_PRIVATE_KEY env first (CI path)', async () => {
    const { ctx } = await tmpProject();
    const config = await runInit({}, ctx);
    const loaded = await loadPrivateKey(config, {
      ...ctx,
      env: { ELECTRON_OTA_PRIVATE_KEY: 'ZnJvbS1jaQ==' },
    });
    expect(loaded.privateKey).toBe('ZnJvbS1jaQ==');
  });

  it.skipIf(process.platform === 'win32')('refuses a world-readable private key', async () => {
    const { ctx, cwd } = await tmpProject();
    const config = await runInit({}, ctx);
    await fs.chmod(path.join(cwd, config.keys.privateKeyFile), 0o644);
    await expect(loadPrivateKey(config, ctx)).rejects.toThrow(/world-readable/);
  });

  it('fails with guidance when no key is available', async () => {
    const { ctx } = await tmpProject();
    const config = await runInit({}, ctx);
    config.keys.privateKeyFile = '.electron-ota/keys/missing.key';
    await expect(loadPrivateKey(config, ctx)).rejects.toThrow(/ELECTRON_OTA_PRIVATE_KEY/);
  });
});
