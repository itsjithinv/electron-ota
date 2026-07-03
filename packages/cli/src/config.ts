import fs from 'node:fs/promises';
import path from 'node:path';

import { archSchema, channelSchema, platformSchema } from '@electron-ota/core';
import { z } from 'zod';

import { CliError, type CliContext } from './context';

export const CONFIG_FILENAME = 'electron-ota.config.json';

export const cliConfigSchema = z.object({
  project: z.string().min(1),
  runtimeVersion: z.string().min(1),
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
    throw new CliError(
      `${CONFIG_FILENAME} is invalid: ${parsed.error.issues[0]?.message ?? 'unknown error'}`,
    );
  }
  return parsed.data;
}

export async function saveConfig(ctx: CliContext, config: CliConfig): Promise<void> {
  await fs.writeFile(configPath(ctx), `${JSON.stringify(config, null, 2)}\n`);
}
