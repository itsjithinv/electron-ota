import path from 'node:path';

import { loadConfig } from '../config';
import type { CliContext } from '../context';
import { readIndex, type TreeIndex } from '../tree';

export interface StatusOptions {
  channel?: string;
  staticOut?: string;
}

export async function runStatus(options: StatusOptions, ctx: CliContext): Promise<TreeIndex> {
  const config = await loadConfig(ctx);
  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const index = await readIndex(staticRoot);

  const channels = Object.entries(index.channels).filter(
    ([name]) => options.channel === undefined || name === options.channel,
  );
  if (channels.length === 0) {
    ctx.log(
      options.channel
        ? `channel ${options.channel}: nothing published yet`
        : 'nothing published yet',
    );
    return index;
  }

  for (const [name, channel] of channels) {
    ctx.log(`${name}`);
    for (const [runtime, state] of Object.entries(channel.runtimes)) {
      const active =
        state.active.type === 'update'
          ? `${state.active.updateId} (${index.updates[state.active.updateId]?.rendererVersion ?? '?'})`
          : 'rollback-to-embedded directive';
      ctx.log(`  ${runtime}: ${active}`);
      for (const entry of state.history.slice(-3)) {
        ctx.log(
          `    ${entry.at}  ${entry.action}${entry.updateId ? ` ${entry.updateId}` : ''}${entry.reason ? ` (${entry.reason})` : ''}`,
        );
      }
    }
  }
  return index;
}

export async function runChannelList(
  options: { staticOut?: string },
  ctx: CliContext,
): Promise<string[]> {
  const config = await loadConfig(ctx);
  const staticRoot = path.resolve(ctx.cwd, options.staticOut ?? config.static.out);
  const index = await readIndex(staticRoot);
  const published = Object.keys(index.channels);
  const names = [...new Set([...config.channels, ...published])];
  for (const name of names) {
    const state = index.channels[name];
    const runtimes = state ? Object.keys(state.runtimes).join(', ') : '—';
    ctx.log(`${name}  (runtimes: ${runtimes})`);
  }
  return names;
}
