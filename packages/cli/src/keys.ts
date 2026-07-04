import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { generateSigningKeyPair, type SigningKeyPair } from '@electron-ota/core';

import type { CliConfig } from './config';
import { CliError, type CliContext } from './context';

export const KEYS_DIR = '.electron-ota/keys';
export const PRIVATE_KEY_ENV = 'ELECTRON_OTA_PRIVATE_KEY';

export async function writePrivateKeyFile(ctx: CliContext, keys: SigningKeyPair): Promise<string> {
  const relative = `${KEYS_DIR}/${keys.keyId}.key`;
  const file = path.join(ctx.cwd, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${keys.privateKey}\n`, { mode: 0o600 });
  return relative;
}

export function generateKeys(): SigningKeyPair {
  return generateSigningKeyPair();
}

/**
 * Loads the signing key with the hygiene rules from the security spec:
 * - `ELECTRON_OTA_PRIVATE_KEY` env always wins (the CI path — no key file on disk)
 * - a key file readable by other users is refused
 * - a key file tracked by git is refused (it is one push away from public)
 */
export async function loadPrivateKey(
  config: CliConfig,
  ctx: CliContext,
): Promise<{ keyId: string; privateKey: string }> {
  const fromEnv = ctx.env[PRIVATE_KEY_ENV];
  if (fromEnv && fromEnv.trim().length > 0) {
    return { keyId: config.keys.keyId, privateKey: fromEnv.trim() };
  }

  const file = path.resolve(ctx.cwd, config.keys.privateKeyFile);
  let content: string;
  try {
    content = await fs.readFile(file, 'utf8');
  } catch {
    throw new CliError(
      `private key not found at ${config.keys.privateKeyFile} and ${PRIVATE_KEY_ENV} is not set — ` +
        `run "electron-ota keys generate" or set the env var in CI`,
    );
  }

  if (process.platform !== 'win32') {
    const stat = await fs.stat(file);
    if ((stat.mode & 0o004) !== 0) {
      throw new CliError(
        `refusing to use world-readable private key ${config.keys.privateKeyFile} — run: chmod 600 ${config.keys.privateKeyFile}`,
      );
    }
    if ((stat.mode & 0o040) !== 0) {
      ctx.log(
        `⚠ private key ${config.keys.privateKeyFile} is group-readable; chmod 600 is recommended`,
      );
    }
  }

  if (isTrackedByGit(ctx.cwd, file)) {
    throw new CliError(
      `refusing to use git-tracked private key ${config.keys.privateKeyFile} — ` +
        `remove it from the index (git rm --cached) and rotate the key`,
    );
  }

  return { keyId: config.keys.keyId, privateKey: content.trim() };
}

function isTrackedByGit(cwd: string, file: string): boolean {
  try {
    const result = spawnSync('git', ['ls-files', '--error-unmatch', file], {
      cwd,
      stdio: 'ignore',
      timeout: 5_000,
    });
    return result.status === 0;
  } catch {
    return false; // git unavailable — nothing to check
  }
}

/**
 * Post-rotation guardrail: publishing with a freshly-rotated key is REJECTED
 * by every install whose binary does not yet embed the new public key —
 * verification fails and those devices stop updating until they take a binary
 * update. Warn (never block) on the first publish after a rotation:
 * `currentKeyInHistory` is true once the active keyId has appeared in a
 * previously published update, `false`/'unknown' otherwise (unknown = the
 * history predates keyId recording, or there is no history to consult).
 */
export function warnIfFreshlyRotatedKey(
  ctx: CliContext,
  config: CliConfig,
  currentKeyInHistory: boolean | 'unknown',
): void {
  if (config.retiredKeys.length === 0 || currentKeyInHistory === true) return;
  ctx.log('');
  ctx.log(`⚠  PUBLISHING WITH A ROTATED KEY (${config.keys.keyId})`);
  ctx.log(
    `   This looks like the first publish signed with ${config.keys.keyId} since a key rotation.`,
  );
  ctx.log(
    '   Installs whose binaries do NOT yet embed the new public key will REJECT this update',
  );
  ctx.log('   and stop updating until they take a binary update.');
  ctx.log(
    '   Confirm your fleet has adopted a binary embedding the new key before publishing.',
  );
  ctx.log('   Publishing anyway — this is a warning, not a gate.');
  ctx.log('');
}

/** Ensure `.electron-ota/keys/` is gitignored; create .gitignore if needed. */
export async function ensureKeysGitignored(ctx: CliContext): Promise<void> {
  const gitignore = path.join(ctx.cwd, '.gitignore');
  const line = `${KEYS_DIR}/`;
  let content = '';
  try {
    content = await fs.readFile(gitignore, 'utf8');
  } catch {
    /* no .gitignore yet */
  }
  if (content.split('\n').some((l) => l.trim() === line)) return;
  const banner = '# electron-ota signing keys must never be committed\n';
  await fs.writeFile(
    gitignore,
    `${content}${content.endsWith('\n') || content === '' ? '' : '\n'}${banner}${line}\n`,
  );
}
