import fs from 'node:fs/promises';
import path from 'node:path';

import { sha256Hex } from '@electron-ota/core';
import { describe, expect, it } from 'vitest';

import { CliError } from '../src/context';
import { createDeterministicZip } from '../src/zip';
import { tmpProject, writeRenderer } from './helpers';

describe('createDeterministicZip', () => {
  it('same input produces the same sha256, regardless of file creation order', async () => {
    const { cwd } = await tmpProject();
    const dirA = path.join(cwd, 'a');
    const dirB = path.join(cwd, 'b');

    await fs.mkdir(path.join(dirA, 'assets'), { recursive: true });
    await fs.writeFile(path.join(dirA, 'index.html'), '<html/>');
    await fs.writeFile(path.join(dirA, 'assets', 'app.js'), 'js');

    // Same content, opposite creation order.
    await fs.mkdir(path.join(dirB, 'assets'), { recursive: true });
    await fs.writeFile(path.join(dirB, 'assets', 'app.js'), 'js');
    await fs.writeFile(path.join(dirB, 'index.html'), '<html/>');

    const a = await createDeterministicZip(dirA);
    const b = await createDeterministicZip(dirB);
    expect(sha256Hex(a.zip)).toBe(sha256Hex(b.zip));
    expect(a.files).toEqual(['assets/app.js', 'index.html']);

    // And stable across repeated runs (mtimes on disk differ — zip must not care).
    const again = await createDeterministicZip(dirA);
    expect(sha256Hex(again.zip)).toBe(sha256Hex(a.zip));
  });

  it('different content produces a different sha256', async () => {
    const { cwd } = await tmpProject();
    const dir = await writeRenderer(cwd);
    const first = await createDeterministicZip(dir);
    await fs.writeFile(path.join(dir, 'index.html'), '<html><title>changed</title></html>');
    const second = await createDeterministicZip(dir);
    expect(sha256Hex(first.zip)).not.toBe(sha256Hex(second.zip));
  });

  it('rejects empty and missing directories with guidance', async () => {
    const { cwd } = await tmpProject();
    await expect(createDeterministicZip(path.join(cwd, 'nope'))).rejects.toThrow(CliError);
    const empty = path.join(cwd, 'empty');
    await fs.mkdir(empty);
    await expect(createDeterministicZip(empty)).rejects.toThrow(/build your renderer/);
  });

  it('rejects symlinked files instead of silently dropping them', async () => {
    const { cwd } = await tmpProject();
    const dir = await writeRenderer(cwd);
    await fs.symlink(path.join(dir, 'index.html'), path.join(dir, 'assets', 'linked.html'));

    const error = await createDeterministicZip(dir).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CliError);
    expect(String(error)).toContain('assets/linked.html');
    expect(String(error)).toMatch(/self-contained/);
  });

  it('rejects symlinked directories (the pnpm node_modules layout)', async () => {
    const { cwd } = await tmpProject();
    const dir = await writeRenderer(cwd);
    const real = path.join(cwd, 'real-pkg');
    await fs.mkdir(real, { recursive: true });
    await fs.writeFile(path.join(real, 'lib.js'), 'lib');
    await fs.symlink(real, path.join(dir, 'node_modules'), 'dir');

    await expect(createDeterministicZip(dir)).rejects.toThrow(/node_modules/);
  });

  it('names every offending entry in one error', async () => {
    const { cwd } = await tmpProject();
    const dir = await writeRenderer(cwd);
    await fs.symlink(path.join(dir, 'index.html'), path.join(dir, 'a.html'));
    await fs.symlink(path.join(dir, 'index.html'), path.join(dir, 'b.html'));

    const error = await createDeterministicZip(dir).then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(error)).toContain('a.html');
    expect(String(error)).toContain('b.html');
  });
});
