/**
 * Pluggable signing abstraction for the CLI.
 *
 * The CLI only ever signs two things — update manifests and
 * rollback-to-embedded directives — so the {@link Signer} interface is
 * deliberately tiny. It is ASYNC so that a backend can fetch key material (or,
 * in the future, delegate to a true remote signer) without the call sites
 * caring where the key lives.
 *
 * Backends today:
 * - {@link LocalKeySigner} — the historical behavior: load a base64 Ed25519
 *   private seed from a file (or the `ELECTRON_OTA_PRIVATE_KEY` env var) and
 *   sign locally with core. Reuses `loadPrivateKey`, so the world-readable /
 *   git-tracked refusals are preserved unchanged.
 * - {@link SecretsManagerSigner} — fetch the SAME base64 seed from AWS Secrets
 *   Manager, then sign locally with core. This keeps the key off disk and under
 *   IAM + audit, but it is NOT remote/HSM signing: the seed is materialized in
 *   process memory at sign time (see the class comment).
 *
 * The interface intentionally does NOT assume "there is always a local seed":
 * a future KMS/Vault backend that never exposes the seed can implement
 * {@link Signer} directly (signing remotely) without touching this file's
 * seed-based backends.
 */
import {
  signManifest,
  signPayload,
  signRollbackDirective,
  type RollBackToEmbeddedResponse,
  type SignatureEnvelope,
  type UpdateManifest,
} from '@electron-ota/core';

import type { CliConfig } from './config';
import { CliError, type CliContext } from './context';
import { loadPrivateKey } from './keys';

export interface Signer {
  /** The keyId the produced signatures are attributed to. */
  readonly keyId: string;
  signManifest(manifest: UpdateManifest): Promise<SignatureEnvelope>;
  signDirective(
    directive: Omit<RollBackToEmbeddedResponse, 'signature'>,
  ): Promise<SignatureEnvelope>;
  /**
   * Sign an arbitrary canonicalized payload. Only needed by callers that sign
   * something other than a manifest or directive; kept optional so a
   * remote-only backend need not implement it.
   */
  signPayload?(payload: unknown): Promise<SignatureEnvelope>;
}

/**
 * The classic backend: a base64 Ed25519 private seed loaded from a file or the
 * `ELECTRON_OTA_PRIVATE_KEY` env var, signed locally with core. Delegates
 * loading to `loadPrivateKey`, so its hygiene guards (world-readable refusal,
 * git-tracked refusal, env-wins-in-CI) are preserved exactly.
 *
 * The seed is loaded once, lazily, and cached for the process lifetime.
 */
export class LocalKeySigner implements Signer {
  private seed: { keyId: string; privateKey: string } | undefined;

  constructor(
    private readonly config: CliConfig,
    private readonly ctx: CliContext,
  ) {}

  /**
   * `keyId` is known from config without loading the key. It matches what
   * `loadPrivateKey` returns (the env path also reports `config.keys.keyId`).
   */
  get keyId(): string {
    return this.config.keys.keyId;
  }

  private async load(): Promise<{ keyId: string; privateKey: string }> {
    if (!this.seed) {
      this.seed = await loadPrivateKey(this.config, this.ctx);
    }
    return this.seed;
  }

  async signManifest(manifest: UpdateManifest): Promise<SignatureEnvelope> {
    return signManifest(manifest, await this.load());
  }

  async signDirective(
    directive: Omit<RollBackToEmbeddedResponse, 'signature'>,
  ): Promise<SignatureEnvelope> {
    return signRollbackDirective(directive, await this.load());
  }

  async signPayload(payload: unknown): Promise<SignatureEnvelope> {
    return signPayload(payload, await this.load());
  }
}

/**
 * Minimal structural view of the AWS Secrets Manager client, so this file
 * type-checks without `@aws-sdk/client-secretsmanager` being installed and so
 * tests can inject a mock without pulling the real SDK. The real client's
 * `send(GetSecretValueCommand)` satisfies this shape.
 */
export interface SecretsManagerClientLike {
  send(command: unknown): Promise<{ SecretString?: string; SecretBinary?: Uint8Array }>;
}

export interface SecretsManagerSignerOptions {
  keyId: string;
  /** Secrets Manager secret id/ARN holding the base64 Ed25519 private seed. */
  secretId: string;
  /** Optional AWS region override; otherwise the standard AWS env chain wins. */
  region?: string;
  /** Optional endpoint override (e.g. a local Secrets Manager emulator). */
  endpoint?: string;
  /**
   * Optional pre-built client — injected by tests (a mock) or by an embedder
   * that manages its own AWS client. When absent, the real
   * `@aws-sdk/client-secretsmanager` is loaded lazily.
   */
  client?: SecretsManagerClientLike;
}

/**
 * Fetches a base64 Ed25519 private seed from AWS Secrets Manager, then signs
 * LOCALLY with core.
 *
 * SECURITY: this is NOT remote/HSM signing. The private seed is fetched into
 * this process's memory at first sign and cached for the process lifetime, so
 * signing happens on the host running the CLI — same cryptographic exposure as
 * a key file, just sourced from a managed store instead of disk. What it buys
 * you: the key is never written to disk, access is gated by IAM, and every
 * fetch is auditable in CloudTrail. A future KMS/Vault backend would keep the
 * seed inside the HSM and never expose it here; that backend would implement
 * {@link Signer} directly rather than extend this class.
 */
export class SecretsManagerSigner implements Signer {
  readonly keyId: string;
  private readonly secretId: string;
  private readonly region: string | undefined;
  private readonly endpoint: string | undefined;
  private injectedClient: SecretsManagerClientLike | undefined;
  private clientPromise: Promise<SecretsManagerClientLike> | undefined;
  /** Cached base64 seed — fetched once, reused for the process lifetime. */
  private seedPromise: Promise<string> | undefined;

  constructor(options: SecretsManagerSignerOptions) {
    this.keyId = options.keyId;
    this.secretId = options.secretId;
    this.region = options.region;
    this.endpoint = options.endpoint;
    this.injectedClient = options.client;
  }

  private async client(): Promise<SecretsManagerClientLike> {
    if (this.injectedClient) return this.injectedClient;
    if (!this.clientPromise) {
      // Lazy dynamic import mirrors apps/cloud-api/src/blob.ts: the AWS SDK is
      // only loaded when a backend actually needs a real client, never in the
      // default local-signing path. `@aws-sdk/client-secretsmanager` is NOT a
      // dependency of this CLI — most users never touch this backend, and the
      // SDK is large — so a consumer who chooses it installs the package into
      // their own project. The specifier is held in a variable so the
      // typechecker (and the bundler) do not require the package to be present.
      const moduleId = '@aws-sdk/client-secretsmanager';
      this.clientPromise = (
        import(/* @vite-ignore */ moduleId) as Promise<{
          SecretsManagerClient: new (config: {
            region?: string;
            endpoint?: string;
          }) => SecretsManagerClientLike;
        }>
      )
        .catch(() => {
          throw new CliError(
            'the "secrets-manager" signing backend needs @aws-sdk/client-secretsmanager — ' +
              'install it in your project (e.g. `pnpm add @aws-sdk/client-secretsmanager`)',
          );
        })
        .then(
          ({ SecretsManagerClient }) =>
            new SecretsManagerClient({
              ...(this.region !== undefined && { region: this.region }),
              ...(this.endpoint !== undefined && { endpoint: this.endpoint }),
            }),
        );
    }
    return this.clientPromise;
  }

  private async fetchSeed(): Promise<string> {
    if (!this.seedPromise) {
      this.seedPromise = this.doFetchSeed();
    }
    return this.seedPromise;
  }

  private async doFetchSeed(): Promise<string> {
    const client = await this.client();
    // GetSecretValueCommand is loaded from the same optional module; injected
    // (mock) clients ignore the command object's concrete type.
    let command: unknown = { SecretId: this.secretId };
    if (!this.injectedClient) {
      const moduleId = '@aws-sdk/client-secretsmanager';
      const { GetSecretValueCommand } = (await import(/* @vite-ignore */ moduleId)) as {
        GetSecretValueCommand: new (input: { SecretId: string }) => unknown;
      };
      command = new GetSecretValueCommand({ SecretId: this.secretId });
    }
    let result: { SecretString?: string; SecretBinary?: Uint8Array };
    try {
      result = await client.send(command);
    } catch (error) {
      throw new CliError(
        `failed to fetch signing key from AWS Secrets Manager secret "${this.secretId}": ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const seed =
      result.SecretString ??
      (result.SecretBinary ? Buffer.from(result.SecretBinary).toString('utf8') : undefined);
    if (!seed || seed.trim().length === 0) {
      throw new CliError(
        `AWS Secrets Manager secret "${this.secretId}" is empty — it must hold the base64 ` +
          `Ed25519 private seed produced by "electron-ota keys generate"`,
      );
    }
    return seed.trim();
  }

  private async signOptions(): Promise<{ keyId: string; privateKey: string }> {
    return { keyId: this.keyId, privateKey: await this.fetchSeed() };
  }

  async signManifest(manifest: UpdateManifest): Promise<SignatureEnvelope> {
    return signManifest(manifest, await this.signOptions());
  }

  async signDirective(
    directive: Omit<RollBackToEmbeddedResponse, 'signature'>,
  ): Promise<SignatureEnvelope> {
    return signRollbackDirective(directive, await this.signOptions());
  }

  async signPayload(payload: unknown): Promise<SignatureEnvelope> {
    return signPayload(payload, await this.signOptions());
  }
}

/**
 * Pick a signing backend from config. Defaults to the local file/env backend,
 * preserving existing behavior. `ELECTRON_OTA_PRIVATE_KEY` short-circuits to
 * the local backend (the CI path) regardless of the configured `signer`, so a
 * repo can carry a `secrets-manager` config and still be overridden in CI by
 * exporting the seed as an env var.
 */
export async function createSigner(config: CliConfig, ctx: CliContext): Promise<Signer> {
  const envSeed = ctx.env['ELECTRON_OTA_PRIVATE_KEY'];
  if (envSeed && envSeed.trim().length > 0) {
    return new LocalKeySigner(config, ctx);
  }

  const signer = config.keys.signer;
  if (!signer || signer.backend === 'local') {
    return new LocalKeySigner(config, ctx);
  }

  if (signer.backend === 'secrets-manager') {
    return new SecretsManagerSigner({
      keyId: config.keys.keyId,
      secretId: signer.secretId,
      ...(signer.region !== undefined && { region: signer.region }),
      ...(signer.endpoint !== undefined && { endpoint: signer.endpoint }),
    });
  }

  // Unreachable given the config schema, but keeps the switch exhaustive if a
  // backend is added to the schema without wiring it here.
  throw new CliError(
    `unknown signing backend "${(signer as { backend: string }).backend}" in keys.signer`,
  );
}
