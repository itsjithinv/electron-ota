import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach } from 'vitest';

import type { CliContext } from '../src/context';

const created: string[] = [];

export async function tmpProject(): Promise<{ ctx: CliContext; logs: string[]; cwd: string }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'electron-ota-cli-'));
  created.push(cwd);
  const logs: string[] = [];
  return { cwd, logs, ctx: { cwd, env: {}, log: (m) => logs.push(m) } };
}

export async function writeRenderer(
  cwd: string,
  dir = 'dist/renderer',
  label = 'v1',
): Promise<string> {
  const root = path.join(cwd, dir);
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await writeFile(path.join(root, 'index.html'), `<html><title>${label}</title></html>`);
  await writeFile(path.join(root, 'assets', 'app.js'), `console.log('${label}')`);
  return root;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
