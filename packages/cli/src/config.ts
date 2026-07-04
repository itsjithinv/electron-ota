import fs from 'node:fs/promises';
import path from 'node:path';

import {
  archSchema,
  channelSchema,
  platformSchema,
  runtimeVersionSchema,
} from '@electron-ota/core';
import { z } from 'zod';

import { CliError, type CliContext } from './context';

export const CONFIG_FILENAME = 'electron-ota.config.json';

export const cliConfigSchema = z.object({
  project: z.string().min(1),
  /**
   * Core's schema (not a bare string): runtime versions become path segments
   * in the static tree and check URLs, so a bad one must fail here — at
   * init/config load — with a message naming the field, not deep inside a
   * manifest build at publish time.
   */
  runtimeVersion: runtimeVersionSchema,
  renderer: z.object({
    dir: z.string().min(1),
    entrypoint: z.string().min(1).default('index.html'),
  }),
  /** Absolute base URL the update site will be served from (embedded in bundle URLs). */
  publicUrl: z.string().url(),
  static: z.object({
    out: z.string().min(1),
  }),
  channels: z.array(channelSchema).default(['production', 'preview', 'development']),
  platforms: z.array(platformSchema).default(['darwin', 'win32', 'linux']),
  arches: z.array(archSchema).default(['x64', 'arm64']),
  /** Present = cloud mode: publish/promote/rollback talk to a cloud-api instead of the static tree. */
  cloud: z
    .object({
      apiUrl: z.string().url(),
    })
    .optional(),
  keys: z.object({
    keyId: z.string().min(1),
    publicKey: z.string().min(1),
    privateKeyFile: z.string().min(1),
    /**
     * Optional signing-backend selector. Absent → the historical `local`
     * backend (private seed from `privateKeyFile` or `ELECTRON_OTA_PRIVATE_KEY`).
     * Present → chooses where the seed comes from at sign time. This is the
     * OTA-manifest signing key only; it is unrelated to OS code-signing.
     */
    signer: z
      .discriminatedUnion('backend', [
        /** Explicit form of the default: file/env private-seed loading. */
        z.object({ backend: z.literal('local') }),
        /**
         * Fetch the base64 private seed from AWS Secrets Manager, then sign
         * locally. Keeps the key off disk (IAM + audit) but still materializes
         * the seed in process memory at sign time — NOT remote/HSM signing.
         */
        z.object({
          backend: z.literal('secrets-manager'),
          secretId: z.string().min(1),
          region: z.string().min(1).optional(),
          endpoint: z.string().url().optional(),
        }),
      ])
      .optional(),
  }),
  /** Older public keys still embedded in shipped binaries (kept for reference). */
  retiredKeys: z.array(z.object({ keyId: z.string(), publicKey: z.string() })).default([]),
});

export type CliConfig = z.infer<typeof cliConfigSchema>;

export function configPath(ctx: CliContext): string {
  return path.join(ctx.cwd, CONFIG_FILENAME);
}

export async function loadConfig(ctx: CliContext): Promise<CliConfig> {
  let raw: string;
  try {
    raw = await fs.readFile(configPath(ctx), 'utf8');
  } catch {
    throw new CliError(`no ${CONFIG_FILENAME} found in ${ctx.cwd} — run "electron-ota init" first`);
  }
  const parsed = cliConfigSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    throw new CliError(
      `${CONFIG_FILENAME} is invalid: ${where}${issue?.message ?? 'unknown error'}`,
    );
  }
  return parsed.data;
}

export async function saveConfig(ctx: CliContext, config: CliConfig): Promise<void> {
  await fs.writeFile(configPath(ctx), `${JSON.stringify(config, null, 2)}\n`);
}
