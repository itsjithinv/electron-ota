import { Command } from 'commander';

import { runInit } from './commands/init';
import { runKeysGenerate, runKeysRotate } from './commands/keys';
import { runPromote, runRollback } from './commands/deploys';
import { runChannelList, runStatus } from './commands/status';
import { runUpdate } from './commands/update';
import { defaultContext, type CliContext } from './context';
import type { Arch, Platform } from '@electron-ota/core';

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
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .option('--public-url <url>', 'public base URL override (default: config)')
    .action(async (opts) => {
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
        },
        ctx,
      );
    });

  program
    .command('promote')
    .description('point a channel at an already-published update')
    .argument('<updateId>', 'update to promote')
    .requiredOption('--channel <name>', 'target channel')
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .action(async (updateId, opts) => {
      await runPromote({ updateId, channel: opts.channel, staticOut: opts.staticOut }, ctx);
    });

  program
    .command('rollback')
    .description(
      'roll a channel back to a previous update, a specific update, or the embedded bundle',
    )
    .argument('<channel>', 'channel to roll back')
    .option('--to <target>', 'updateId to roll back to, or "embedded"')
    .option('--directive <name>', 'publish a directive instead (rollback-to-embedded)')
    .option('--runtime <version>', 'runtime line to roll back (default: config)')
    .option('--reason <text>', 'reason recorded in history (and in the directive)')
    .option('--static-out <dir>', 'static tree output directory (default: config)')
    .action(async (channel, opts) => {
      await runRollback(
        {
          channel,
          to: opts.to,
          directive: opts.directive,
          runtime: opts.runtime,
          reason: opts.reason,
          staticOut: opts.staticOut,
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
    .action(
      async (opts) =>
        void (await runStatus({ channel: opts.channel, staticOut: opts.staticOut }, ctx)),
    );

  return program;
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}
