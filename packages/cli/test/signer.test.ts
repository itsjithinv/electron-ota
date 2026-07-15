import {
  generateSigningKeyPair,
  verifyCheckResponse,
  type UpdateManifest,
} from '@electron-ota/core';
import { describe, expect, it, vi } from 'vitest';

import type { CliConfig } from '../src/config';
import type { CliContext } from '../src/context';
import {
  createSigner,
  LocalKeySigner,
  SecretsManagerSigner,
  type SecretsManagerClientLike,
} from '../src/signer';
import { tmpProject } from './helpers';
import { runInit } from '../src/commands/init';
import { loadConfig } from '../src/config';
import { writePrivateKeyFile } from '../src/keys';

/** A minimal but schema-valid manifest, signed and then verified end-to-end. */
function manifestFor(config: CliConfig): UpdateManifest {
  return {
    protocolVersion: 1,
    updateId: 'u_0001',
    projectId: config.project,
    sequence: 1,
    rendererVersion: '1.2.3',
    runtimeCompatibility: { runtimeVersions: ['runtime-7'] },
    channel: 'production',
    entrypoint: 'index.html',
    bundle: {
      url: 'https://updates.acme.dev/u/u_0001/bundle.zip',
      sha256: 'a'.repeat(64),
      size: 10,
    },
    createdAt: '2026-07-04T00:00:00.000Z',
  } as UpdateManifest;
}

function trustedKeys(config: CliConfig) {
  return [{ keyId: config.keys.keyId, publicKey: config.keys.publicKey }];
}

async function initProject(): Promise<{ ctx: CliContext; cwd: string; config: CliConfig }> {
  const project = await tmpProject();
  await runInit({ project: 'acme', runtime: 'runtime-7' }, project.ctx);
  const config = await loadConfig(project.ctx);
  return { ctx: project.ctx, cwd: project.cwd, config };
}

describe('LocalKeySigner', () => {
  it('signs a manifest that verifies against the configured public key (file backend)', async () => {
    const { ctx, config } = await initProject();
    const signer = new LocalKeySigner(config, ctx);
    expect(signer.keyId).toBe(config.keys.keyId);

    const manifest = manifestFor(config);
    const signature = await signer.signManifest(manifest);
    const verdict = verifyCheckResponse(
      { type: 'update', manifest, signature },
      trustedKeys(config),
    );
    expect(verdict.ok).toBe(true);
    if (verdict.ok && verdict.response.type === 'update') {
      expect(verdict.response.manifest.updateId).toBe('u_0001');
    }
  });

  it('signs a rollback directive that verifies', async () => {
    const { ctx, config } = await initProject();
    const signer = new LocalKeySigner(config, ctx);
    const directive = {
      type: 'rollBackToEmbedded' as const,
      projectId: config.project,
      channel: 'production',
      parameters: { issuedAt: '2026-07-04T00:00:00.000Z', expiresAt: '2026-07-06T00:00:00.000Z' },
    };
    const signature = await signer.signDirective(directive);
    const verdict = verifyCheckResponse({ ...directive, signature }, trustedKeys(config));
    expect(verdict.ok).toBe(true);
  });

  it('reads the seed from ELECTRON_OTA_PRIVATE_KEY when set (CI path, no file)', async () => {
    const { ctx, config } = await initProject();
    // A DIFFERENT keypair supplied via env; the env seed must be what signs.
    const envKeys = generateSigningKeyPair();
    const envCtx: CliContext = { ...ctx, env: { ELECTRON_OTA_PRIVATE_KEY: envKeys.privateKey } };
    const signer = new LocalKeySigner(config, envCtx);
    const manifest = manifestFor(config);
    const signature = await signer.signManifest(manifest);

    // Verifies against the ENV key (attributed to the config keyId), not the file key.
    const verdict = verifyCheckResponse({ type: 'update', manifest, signature }, [
      { keyId: config.keys.keyId, publicKey: envKeys.publicKey },
    ]);
    expect(verdict.ok).toBe(true);
    // And NOT against the file's public key.
    const wrong = verifyCheckResponse({ type: 'update', manifest, signature }, trustedKeys(config));
    expect(wrong.ok).toBe(false);
  });

  it('surfaces the keys.ts guards (missing key file, no env) as a clear error', async () => {
    const { ctx, config } = await initProject();
    const badConfig: CliConfig = {
      ...config,
      keys: { ...config.keys, privateKeyFile: '.electron-ota/keys/does-not-exist.key' },
    };
    const signer = new LocalKeySigner(badConfig, { ...ctx, env: {} });
    await expect(signer.signManifest(manifestFor(config))).rejects.toThrow(/private key not found/);
  });
});

describe('createSigner (backend selection)', () => {
  it('defaults to the local backend when no signer is configured', async () => {
    const { ctx, config } = await initProject();
    const signer = await createSigner(config, ctx);
    expect(signer).toBeInstanceOf(LocalKeySigner);
  });

  it('selects the local backend when explicitly configured', async () => {
    const { ctx, config } = await initProject();
    const withLocal: CliConfig = {
      ...config,
      keys: { ...config.keys, signer: { backend: 'local' } },
    };
    const signer = await createSigner(withLocal, ctx);
    expect(signer).toBeInstanceOf(LocalKeySigner);
  });

  it('selects the secrets-manager backend from config', async () => {
    const { ctx, config } = await initProject();
    const withSm: CliConfig = {
      ...config,
      keys: {
        ...config.keys,
        signer: { backend: 'secrets-manager', secretId: 'desktop/electron-ota/signing-key' },
      },
    };
    const signer = await createSigner(withSm, ctx);
    expect(signer).toBeInstanceOf(SecretsManagerSigner);
    expect(signer.keyId).toBe(config.keys.keyId);
  });

  it('ELECTRON_OTA_PRIVATE_KEY short-circuits to local even when secrets-manager is configured', async () => {
    const { ctx, config } = await initProject();
    const envKeys = generateSigningKeyPair();
    const withSm: CliConfig = {
      ...config,
      keys: {
        ...config.keys,
        signer: { backend: 'secrets-manager', secretId: 'unused' },
      },
    };
    const signer = await createSigner(withSm, {
      ...ctx,
      env: { ELECTRON_OTA_PRIVATE_KEY: envKeys.privateKey },
    });
    expect(signer).toBeInstanceOf(LocalKeySigner);
  });
});

describe('SecretsManagerSigner (mocked client)', () => {
  /** Build a config whose signing key lives only in the mocked secret store. */
  async function smSetup() {
    const { ctx, cwd, config } = await initProject();
    // The seed the secret store returns — a fresh keypair whose file we never write.
    const keys = generateSigningKeyPair();
    const smConfig: CliConfig = {
      ...config,
      keys: {
        keyId: keys.keyId,
        publicKey: keys.publicKey,
        // Point the file at a non-existent path so ONLY the secret store can work.
        privateKeyFile: '.electron-ota/keys/absent.key',
        signer: { backend: 'secrets-manager', secretId: 'desktop/electron-ota/signing-key' },
      },
    };
    return { ctx, cwd, config: smConfig, secretSeed: keys.privateKey };
  }

  it('fetches the seed by secretId and produces a verifiable signature', async () => {
    const { config, secretSeed } = await smSetup();
    const send = vi.fn(async (command: unknown) => {
      expect((command as { SecretId: string }).SecretId).toBe('desktop/electron-ota/signing-key');
      return { SecretString: secretSeed };
    });
    const client: SecretsManagerClientLike = { send };
    const signer = new SecretsManagerSigner({
      keyId: config.keys.keyId,
      secretId: 'desktop/electron-ota/signing-key',
      client,
    });

    const manifest = manifestFor(config);
    const signature = await signer.signManifest(manifest);
    const verdict = verifyCheckResponse(
      { type: 'update', manifest, signature },
      trustedKeys(config),
    );
    expect(verdict.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('fetches the secret once and caches it for the process lifetime', async () => {
    const { config, secretSeed } = await smSetup();
    const send = vi.fn(async () => ({ SecretString: secretSeed }));
    const signer = new SecretsManagerSigner({
      keyId: config.keys.keyId,
      secretId: 'desktop/electron-ota/signing-key',
      client: { send },
    });

    await signer.signManifest(manifestFor(config));
    await signer.signManifest(manifestFor(config));
    await signer.signDirective({
      type: 'rollBackToEmbedded',
      projectId: config.project,
      channel: 'production',
      parameters: { issuedAt: '2026-07-04T00:00:00.000Z', expiresAt: '2026-07-06T00:00:00.000Z' },
    });
    // Three signs, one fetch.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('accepts SecretBinary as well as SecretString', async () => {
    const { config, secretSeed } = await smSetup();
    const send = vi.fn(async () => ({ SecretBinary: new TextEncoder().encode(secretSeed) }));
    const signer = new SecretsManagerSigner({
      keyId: config.keys.keyId,
      secretId: 'desktop/electron-ota/signing-key',
      client: { send },
    });
    const manifest = manifestFor(config);
    const signature = await signer.signManifest(manifest);
    expect(
      verifyCheckResponse({ type: 'update', manifest, signature }, trustedKeys(config)).ok,
    ).toBe(true);
  });

  it('raises a clear error when the secret is empty', async () => {
    const { config } = await smSetup();
    const signer = new SecretsManagerSigner({
      keyId: config.keys.keyId,
      secretId: 'desktop/electron-ota/signing-key',
      client: { send: vi.fn(async () => ({ SecretString: '' })) },
    });
    await expect(signer.signManifest(manifestFor(config))).rejects.toThrow(/is empty/);
  });

  it('wraps a client fetch failure with the secretId', async () => {
    const { config } = await smSetup();
    const signer = new SecretsManagerSigner({
      keyId: config.keys.keyId,
      secretId: 'desktop/electron-ota/signing-key',
      client: {
        send: vi.fn(async () => {
          throw new Error('AccessDeniedException');
        }),
      },
    });
    await expect(signer.signManifest(manifestFor(config))).rejects.toThrow(
      /failed to fetch signing key.*desktop\/electron-ota\/signing-key.*AccessDenied/s,
    );
  });
});

describe('createSigner + LocalKeySigner integration through the file path', () => {
  it('a signer built from a written key file round-trips', async () => {
    const { ctx, config } = await initProject();
    // Re-write the key file explicitly to exercise writePrivateKeyFile + load.
    const keys = generateSigningKeyPair();
    const relative = await writePrivateKeyFile(ctx, keys);
    const cfg: CliConfig = {
      ...config,
      keys: { keyId: keys.keyId, publicKey: keys.publicKey, privateKeyFile: relative },
    };
    const signer = await createSigner(cfg, { ...ctx, env: {} });
    const manifest = manifestFor(cfg);
    const signature = await signer.signManifest(manifest);
    expect(verifyCheckResponse({ type: 'update', manifest, signature }, trustedKeys(cfg)).ok).toBe(
      true,
    );
  });
});
