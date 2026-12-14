import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The shared test setup mocks fs and path; these tests use real folders.
vi.unmock('fs');
vi.unmock('fs/promises');
vi.unmock('node:fs/promises');
vi.unmock('path');

import { readRoots, resolveProject } from '../project-roots';

let base: string;
let root: string;
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'agent-lab-roots-'));
  root = path.join(base, 'progetti');
  mkdirSync(path.join(root, 'prova'), { recursive: true });
  mkdirSync(path.join(root, '..puntini'));
  mkdirSync(path.join(base, 'fuori'));
  writeFileSync(path.join(root, 'file.txt'), 'x');
  symlinkSync(path.join(base, 'fuori'), path.join(root, 'collegamento'), 'junction');
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('readRoots', () => {
  it('reads one or more absolute roots', () => {
    expect(readRoots(['--radice', root, '--radice', base])).toEqual([root, base]);
  });
  it('refuses no root, a relative root and unknown arguments', () => {
    expect(() => readRoots([])).toThrow(/almeno una --radice/);
    expect(() => readRoots(['--radice', 'relativa'])).toThrow(/assoluto/);
    expect(() => readRoots(['--radice'])).toThrow(/assoluto/);
    expect(() => readRoots(['--altro', root])).toThrow(/sconosciuto/);
  });
});

describe('resolveProject', () => {
  it('accepts a folder inside a root', async () => {
    expect(path.basename(await resolveProject(path.join(root, 'prova'), [root]))).toBe('prova');
  });
  it('refuses a relative path, a missing folder, a file and a folder outside the roots', async () => {
    await expect(resolveProject('prova', [root])).rejects.toThrow(/assoluto/);
    await expect(resolveProject(path.join(root, 'manca'), [root])).rejects.toThrow(/non esiste/);
    await expect(resolveProject(path.join(root, 'file.txt'), [root])).rejects.toThrow(/Non è una cartella/);
    await expect(resolveProject(path.join(base, 'fuori'), [root])).rejects.toThrow(/fuori dalle cartelle/);
    await expect(resolveProject(path.join(root, '..', 'fuori'), [root])).rejects.toThrow(/fuori dalle cartelle/);
  });
  it('refuses a link inside a root that points outside', async () => {
    await expect(resolveProject(path.join(root, 'collegamento'), [root])).rejects.toThrow(/fuori dalle cartelle/);
  });
  it('refuses the root itself: it only contains projects', async () => {
    await expect(resolveProject(root, [root])).rejects.toThrow(/fuori dalle cartelle/);
  });
  it('accepts another letter case on Windows and a folder whose name starts with two dots', async () => {
    if (process.platform === 'win32') {
      await expect(resolveProject(path.join(root, 'PROVA'), [root.toUpperCase()])).resolves.toBeTruthy();
    }
    await expect(resolveProject(path.join(root, '..puntini'), [root])).resolves.toBeTruthy();
  });
  it('ignores a root that does not exist', async () => {
    await expect(resolveProject(path.join(root, 'prova'), [path.join(base, 'non-ce'), root])).resolves.toBeTruthy();
  });
});
