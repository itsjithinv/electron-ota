import { loadConfig, saveConfig } from '../config';
import type { CliContext } from '../context';
import { ensureKeysGitignored, generateKeys, writePrivateKeyFile } from '../keys';

/** `keys generate` — mint a fresh keypair and make it the active signing key. */
export async function runKeysGenerate(ctx: CliContext): Promise<{ keyId: string }> {
  const config = await loadConfig(ctx);
  const keys = generateKeys();
  const privateKeyFile = await writePrivateKeyFile(ctx, keys);
  // Re-ensure on every key write, not just init — a .gitignore edited since
  // init must not leave a fresh private key one `git add .` from public.
  await ensureKeysGitignored(ctx);
  config.keys = { keyId: keys.keyId, publicKey: keys.publicKey, privateKeyFile };
  await saveConfig(ctx, config);
  ctx.log(`✓ generated ${keys.keyId}; config now signs with it`);
  ctx.log(`  public key: ${keys.publicKey}`);
  ctx.log(`  Embed this public key in your app before publishing updates signed with it.`);
  return { keyId: keys.keyId };
}

/**
 * `keys rotate` — new active key, previous key retained in `retiredKeys`.
 * Rotation is a three-step dance the CLI cannot do alone:
 *   1. rotate (here) and ship a BINARY update embedding BOTH public keys
 *   2. once adoption allows, publish OTAs signed with the new key
 *   3. eventually drop the old key from the app's trust list
 */
export async function runKeysRotate(ctx: CliContext): Promise<{ keyId: string }> {
  const config = await loadConfig(ctx);
  const previous = { keyId: config.keys.keyId, publicKey: config.keys.publicKey };
  const keys = generateKeys();
  const privateKeyFile = await writePrivateKeyFile(ctx, keys);
  await ensureKeysGitignored(ctx);
  config.retiredKeys = [...config.retiredKeys, previous];
  config.keys = { keyId: keys.keyId, publicKey: keys.publicKey, privateKeyFile };
  await saveConfig(ctx, config);
  ctx.log(`✓ rotated signing key: ${previous.keyId} → ${keys.keyId}`);
  ctx.log(`  new public key: ${keys.publicKey}`);
  ctx.log('');
  ctx.log('  Next steps:');
  ctx.log(
    `  1. Ship a binary update whose publicKey list contains BOTH ${previous.keyId} and ${keys.keyId}`,
  );
  ctx.log(`  2. Publish renderer updates as usual (they now sign with ${keys.keyId})`);
  ctx.log(
    `  3. Installed apps without the new key will reject new updates until they take the binary update`,
  );
  return { keyId: keys.keyId };
}
