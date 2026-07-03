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
});
