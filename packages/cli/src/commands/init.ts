import fs from 'node:fs/promises';
import path from 'node:path';

import { runtimeVersionSchema } from '@electron-ota/core';

import { cliConfigSchema, configPath, saveConfig, type CliConfig } from '../config';
import { CliError, type CliContext } from '../context';
import { ensureKeysGitignored, generateKeys, writePrivateKeyFile } from '../keys';

export interface InitOptions {
  project?: string;
  runtime?: string;
  rendererDir?: string;
  entrypoint?: string;
  staticOut?: string;
  publicUrl?: string;
  force?: boolean;
}

export async function runInit(options: InitOptions, ctx: CliContext): Promise<CliConfig> {
  const file = configPath(ctx);
  if (!options.force && (await exists(file))) {
    throw new CliError(`${path.basename(file)} already exists — pass --force to overwrite`);
  }

  // Validate BEFORE generating keys or writing anything, with a message that
  // names the flag — core's schema rejects path-unsafe characters, Windows
  // reserved device names (CON, NUL, COM1…) and trailing dots.
  if (options.runtime !== undefined) {
    const runtime = runtimeVersionSchema.safeParse(options.runtime);
    if (!runtime.success) {
      throw new CliError(
        `invalid --runtime "${options.runtime}": ${runtime.error.issues[0]?.message ?? 'invalid value'}`,
      );
    }
  }

  const keys = generateKeys();
  const privateKeyFile = await writePrivateKeyFile(ctx, keys);
  await ensureKeysGitignored(ctx);

  const config = cliConfigSchema.parse({
    project: options.project ?? (await packageName(ctx)) ?? 'my-app',
    runtimeVersion: options.runtime ?? 'runtime-1',
    renderer: {
      dir: options.rendererDir ?? 'dist/renderer',
      entrypoint: options.entrypoint ?? 'index.html',
    },
    publicUrl: options.publicUrl ?? 'http://localhost:8080',
    static: { out: options.staticOut ?? 'updates-site' },
    keys: { keyId: keys.keyId, publicKey: keys.publicKey, privateKeyFile },
  } satisfies Record<string, unknown>);
  await saveConfig(ctx, config);

  ctx.log(`✓ wrote ${path.basename(file)}`);
  ctx.log(`✓ generated Ed25519 keypair ${keys.keyId}`);
  ctx.log(
    `✓ private key at ${privateKeyFile} (mode 600, gitignored — add it to your CI as ${'ELECTRON_OTA_PRIVATE_KEY'})`,
  );
  ctx.log('');
  ctx.log('Wire the SDK in your Electron main process:');
  ctx.log('');
  ctx.log(`  import { createElectronOtaUpdater } from '@electron-ota/electron';`);
  ctx.log('');
  ctx.log('  const updater = createElectronOtaUpdater({');
  ctx.log('    appVersion: app.getVersion(),');
  ctx.log(`    runtimeVersion: '${config.runtimeVersion}',`);
  ctx.log(`    channel: 'production',`);
  ctx.log(`    updateUrl: '${config.publicUrl}',`);
  ctx.log(`    publicKey: '${keys.publicKey}',`);
  ctx.log(`    embeddedBundlePath: path.join(process.resourcesPath, 'renderer'),`);
  ctx.log('  });');
  ctx.log('');
  ctx.log(`Publish your first update:  electron-ota update --channel preview`);
  return config;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function packageName(ctx: CliContext): Promise<string | null> {
  try {
    const raw = await fs.readFile(path.join(ctx.cwd, 'package.json'), 'utf8');
    const name = (JSON.parse(raw) as { name?: string }).name;
    return name ? name.replace(/^@/, '').replace('/', '-') : null;
  } catch {
    return null;
  }
}
