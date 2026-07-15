import { Command } from 'commander';

import type { Arch, Platform } from '@electron-ota/core';

import {
  runCloudPromote,
  runCloudRollback,
  runCloudRollout,
  runCloudSetup,
  runCloudStatus,
  runCloudUpdate,
  runLogin,
} from './commands/cloud';
import { runInit } from './commands/init';
import { runReleaseBinary } from './commands/release-binary';
import { runKeysGenerate, runKeysRotate } from './commands/keys';
import { runPromote, runRollback } from './commands/deploys';
import { runChannelList, runStatus } from './commands/status';
import { runSync } from './commands/sync';
import { runUpdate } from './commands/update';
import { loadConfig } from './config';
import { defaultContext, type CliContext } from './context';

/**
 * Mode routing: commands work on the static tree by default and switch to the
 * cloud API when the config has a `cloud.apiUrl` (docs/protocol.md is
 * identical either way — cloud is just a dynamic host for the same layout).
 */
async function isCloudMode(ctx: CliContext): Promise<boolean> {
  const config = await loadConfig(ctx);
  return config.cloud !== undefined;
}

export function buildProgram(ctx: CliContext = defaultContext()): Command {
  const program = new Command('electron-ota')
    .description('Renderer OTA updates for Electron apps — publish, promote, roll back')
    .configureOutput({
      writeOut: (s) => ctx.log(s.trimEnd()),
      writeErr: (s) => ctx.log(s.trimEnd()),
    });

  program
    .command('init')
    .description('scaffold electron-ota.config.json and generate a signing keypair')
    .option('--project <name>', 'project slug')
    .option('--runtime <version>', 'initial runtime version')
    .option('--renderer-dir <dir>', 'renderer build output directory')
    .option('--entrypoint <file>', 'entrypoint inside the renderer directory')
    .option('--static-out <dir>', 'static update tree output directory')
    .option('--public-url <url>', 'public base URL the update tree will be served from')
    .option('--force', 'overwrite an existing config')
    .action(async (opts) => {
      await runInit(
        {
          project: opts.project,
          runtime: opts.runtime,
          rendererDir: opts.rendererDir,
          entrypoint: opts.entrypoint,
          staticOut: opts.staticOut,
          publicUrl: opts.publicUrl,
          force: opts.force ?? false,
        },
        ctx,
      );
    });

  const keys = program.command('keys').description('manage Ed25519 signing keys');
  keys
    .command('generate')
    .description('generate a fresh signing keypair and make it active')
    .action(async () => void (await runKeysGenerate(ctx)));
  keys
    .command('rotate')
    .description('rotate the signing key (previous key is retired, see printed steps)')
    .action(async () => void (await runKeysRotate(ctx)));

  program
    .command('login')
    .description('store the cloud API token (or set ELECTRON_OTA_TOKEN in CI)')
    .requiredOption('--token <token>', 'bearer token from your cloud-api admin')
    .action(async (opts) => await runLogin({ token: opts.token }, ctx));

  program
    .command('cloud-setup')
    .description('create the project on the cloud API and register the signing key (admin token)')
    .action(async () => await runCloudSetup(ctx));

  program
    .command('update')
    .description('package, sign, and publish a renderer OTA update')
    .requiredOption('--channel <name>', 'channel to publish to')
    .option('--dir <dir>', 'renderer build output directory (default: config)')
    .option('--entrypoint <file>', 'entrypoint inside the bundle (default: config)')
    .option('--runtime <versions>', 'comma-separated compatible runtime versions (default: config)')
    .option('--renderer-version <version>', 'display version for this renderer build')
    .option('--app-version-range <range>', 'semver range of app versions allowed to apply this OTA')
    .option('--platforms <list>', 'comma-separated platforms (default: config)', splitList)
    .option('--arches <list>', 'comma-separated arches (default: config)', splitList)
    .option('--message <text>', 'release note stored in manifest metadata')
    .option(
      '--sequence <n>',
      'manifest sequence (downgrade guard; default: sign-time epoch ms)',
      (v) => Number(v),
    )
    .option('--rollout <percent>', 'cloud mode: initial rollout percentage', (v) => Number(v))
    .option('--no-deploy', 'cloud mode: publish without deploying')
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .option('--public-url <url>', 'public base URL override (default: config)')
    .action(async (opts) => {
      if (await isCloudMode(ctx)) {
        await runCloudUpdate(
          {
            channel: opts.channel,
            dir: opts.dir,
            entrypoint: opts.entrypoint,
            runtime: opts.runtime,
            rendererVersion: opts.rendererVersion,
            appVersionRange: opts.appVersionRange,
            message: opts.message,
            rollout: opts.rollout,
            noDeploy: opts.deploy === false,
            sequence: opts.sequence,
          },
          ctx,
        );
        return;
      }
      await runUpdate(
        {
          channel: opts.channel,
          dir: opts.dir,
          entrypoint: opts.entrypoint,
          runtime: opts.runtime,
          rendererVersion: opts.rendererVersion,
          appVersionRange: opts.appVersionRange,
          platforms: opts.platforms as Platform[] | undefined,
          arches: opts.arches as Arch[] | undefined,
          message: opts.message,
          staticOut: opts.staticOut,
          publicUrl: opts.publicUrl,
          sequence: opts.sequence,
        },
        ctx,
      );
    });

  program
    .command('promote')
    .description('point a channel at an already-published update')
    .argument('<updateId>', 'update to promote')
    .requiredOption('--channel <name>', 'target channel')
    .option('--rollout <percent>', 'cloud mode: rollout percentage', (v) => Number(v))
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .action(async (updateId, opts) => {
      if (await isCloudMode(ctx)) {
        await runCloudPromote({ updateId, channel: opts.channel, rollout: opts.rollout }, ctx);
        return;
      }
      await runPromote({ updateId, channel: opts.channel, staticOut: opts.staticOut }, ctx);
    });

  program
    .command('rollout')
    .description('cloud mode: change the rollout percentage of the active deployment')
    .argument('<channel>', 'channel to adjust')
    .requiredOption('--percent <n>', 'new rollout percentage', (v) => Number(v))
    .option('--runtime <version>', 'runtime line (default: config)')
    .action(async (channel, opts) => {
      await runCloudRollout({ channel, percent: opts.percent, runtime: opts.runtime }, ctx);
    });

  program
    .command('rollback')
    .description(
      'roll a channel back to a previous update, a specific update, or the embedded bundle. ' +
        'Update rollbacks re-sign the target manifest with a fresh sequence. ' +
        'rollback-to-embedded directives are one-shot per device and EXPIRE ' +
        '(default 48h) — re-issue the rollback if the incident outlasts the window',
    )
    .argument('<channel>', 'channel to roll back')
    .option('--to <target>', 'updateId to roll back to, or "embedded"')
    .option('--directive <name>', 'publish a directive instead (rollback-to-embedded)')
    .option('--runtime <version>', 'runtime line to roll back (default: config)')
    .option('--reason <text>', 'reason recorded in history (and in the directive)')
    .option(
      '--expires-hours <n>',
      'directive lifetime in hours (default 48, max 720; only with --to embedded)',
      (v) => Number(v),
    )
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .action(async (channel, opts) => {
      if (await isCloudMode(ctx)) {
        await runCloudRollback(
          {
            channel,
            to: opts.directive === 'rollback-to-embedded' ? 'embedded' : opts.to,
            runtime: opts.runtime,
            reason: opts.reason,
            expiresHours: opts.expiresHours,
          },
          ctx,
        );
        return;
      }
      await runRollback(
        {
          channel,
          to: opts.to,
          directive: opts.directive,
          runtime: opts.runtime,
          reason: opts.reason,
          staticOut: opts.staticOut,
          expiresHours: opts.expiresHours,
        },
        ctx,
      );
    });

  program
    .command('release-binary')
    .description(
      'register full-binary release metadata (installers stay with your CI). ' +
        'With --updater-feed (static mode), also writes an electron-updater feed at ' +
        '<static-out>/binaries/<channel>/<platform>/<arch>/latest.yml ' +
        '(latest-mac.yml on darwin, latest-linux.yml on linux)',
    )
    .requiredOption('--version <semver>', 'app version of the binary release')
    .requiredOption('--runtime <version>', 'runtimeVersion this binary ships')
    .requiredOption('--platform <name>', 'darwin | win32 | linux')
    .requiredOption('--arch <name>', 'x64 | arm64 | ia32 | armv7l')
    .requiredOption('--url <url>', 'installer download URL')
    .option(
      '--sha512 <hash>',
      'installer checksum (base64 SHA-512; computed when --installer is given)',
    )
    .option(
      '--installer <path>',
      'local installer file — its SHA-512 and size are computed and registered',
    )
    .option(
      '--updater-feed',
      'static mode: emit/update the electron-updater feed (requires --installer)',
    )
    .option('--channel <name>', 'channel this binary serves (feed path default: production)')
    .option('--notes <text>', 'release notes')
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .action(async (opts) => {
      await runReleaseBinary(
        {
          version: opts.version,
          runtime: opts.runtime,
          platform: opts.platform,
          arch: opts.arch,
          url: opts.url,
          sha512: opts.sha512,
          installer: opts.installer,
          updaterFeed: opts.updaterFeed ?? false,
          channel: opts.channel,
          notes: opts.notes,
          staticOut: opts.staticOut,
        },
        ctx,
      );
    });

  program
    .command('sync')
    .description(
      'upload the static tree to S3 in a safe order: immutable content (u/, binaries/) first, ' +
        'then channel manifest pointers, then index.json — so a device can never fetch a ' +
        'manifest whose bundle is not uploaded yet. Sets Cache-Control: immutable on u/ and ' +
        'no-cache on pointers. Never deletes remote objects (the tree is immutable; ' +
        'pruning old updates is a separate GC concern). Credentials come from the ' +
        'standard AWS environment/config chain',
    )
    .argument('<s3-uri>', 'destination, e.g. s3://my-bucket/updates')
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .option('--region <region>', 'AWS region override')
    .option('--endpoint <url>', 'custom S3 endpoint (MinIO, Cloudflare R2)')
    .option('--force-path-style', 'use path-style addressing (MinIO)')
    .option('--dry-run', 'print the phased upload plan without uploading')
    .action(async (s3Uri, opts) => {
      await runSync(
        {
          s3Uri,
          staticOut: opts.staticOut,
          region: opts.region,
          endpoint: opts.endpoint,
          forcePathStyle: opts.forcePathStyle,
          dryRun: opts.dryRun,
        },
        ctx,
      );
    });

  const channel = program.command('channel').description('inspect channels');
  channel
    .command('list')
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .description('list channels and their runtime lines')
    .action(async (opts) => void (await runChannelList({ staticOut: opts.staticOut }, ctx)));

  program
    .command('status')
    .description('show active updates and recent history per channel')
    .option('--channel <name>', 'limit to one channel')
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .action(async (opts) => {
      if (await isCloudMode(ctx)) {
        await runCloudStatus({ channel: opts.channel }, ctx);
        return;
      }
      await runStatus({ channel: opts.channel, staticOut: opts.staticOut }, ctx);
    });

  return program;
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}
