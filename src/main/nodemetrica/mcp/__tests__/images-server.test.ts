import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('fs');
vi.unmock('fs/promises');
vi.unmock('node:fs/promises');
vi.unmock('path');

import { checkPng, createImagesServer, readImageSetup } from '../images-server';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/** The smallest header a PNG checker reads: signature, IHDR, width, height. */
const png = (width: number, height: number) => {
  const bytes = Buffer.alloc(64);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

let base: string;
let project: string;
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'agent-lab-images-'));
  project = path.join(base, 'progetti', 'prova');
  mkdirSync(project, { recursive: true });
  mkdirSync(path.join(base, 'fuori'));
  writeFileSync(path.join(project, 'esiste.png'), 'vecchia');
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const setup = () => ({
  roots: [path.join(base, 'progetti')],
  program: 'C:/sd/sd-cli.exe',
  diffusion: 'C:/m/z.gguf',
  textEncoder: 'C:/m/q.gguf',
  vae: 'C:/m/ae.safetensors',
});

const connect = async (generate: (args: string[]) => Promise<void>) => {
  const server = createImagesServer(setup(), generate);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'prova', version: '1' });
  await client.connect(clientSide);
  return async (args: Record<string, unknown>) => {
    const result = (await client.callTool({ name: 'crea_immagine', arguments: args })) as CallToolResult;
    return { error: !!result.isError, text: result.content.map((part) => (part.type === 'text' ? part.text : '')).join('') };
  };
};

// A fake generator writes a PNG of the requested size where stable-diffusion.cpp would.
const writesPng = (override?: [number, number]) =>
  vi.fn(async (args: string[]) => {
    const width = Number(args[args.indexOf('-W') + 1]);
    const height = Number(args[args.indexOf('-H') + 1]);
    writeFileSync(args[args.indexOf('-o') + 1], png(...(override ?? [width, height])));
  });

describe('images MCP server', () => {
  it('creates a new PNG in the project with the local generator', async () => {
    const generate = writesPng();
    const call = await connect(generate);
    const result = await call({ progetto: project, file: 'immagini/copertina.png', descrizione: 'a red apple', formato: 'orizzontale', seme: 7 });
    expect(result.error).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({ file: 'immagini/copertina.png', larghezza: 1344, altezza: 768, seme: 7 });
    expect(readFileSync(path.join(project, 'immagini', 'copertina.png'))).toEqual(png(1344, 768));
    const args = generate.mock.calls[0][0];
    expect(args.slice(0, 8)).toEqual(['--diffusion-model', 'C:/m/z.gguf', '--vae', 'C:/m/ae.safetensors', '--llm', 'C:/m/q.gguf', '-p', 'a red apple']);
  });

  it('never overwrites a file, never writes outside the roots or outside the project', async () => {
    const generate = writesPng();
    const call = await connect(generate);
    expect(await call({ progetto: project, file: 'esiste.png', descrizione: 'x y z' })).toMatchObject({
      error: true,
      text: expect.stringMatching(/esiste già/),
    });
    expect(await call({ progetto: path.join(base, 'fuori'), file: 'a.png', descrizione: 'x y z' })).toMatchObject({
      error: true,
      text: expect.stringMatching(/fuori dalle cartelle/),
    });
    expect(await call({ progetto: project, file: '../evasione.png', descrizione: 'x y z' })).toMatchObject({ error: true });
    expect(await call({ progetto: project, file: 'immagine.jpg', descrizione: 'x y z' })).toMatchObject({ error: true, text: expect.stringMatching(/PNG/) });
    expect(generate).not.toHaveBeenCalled();
    expect(readFileSync(path.join(project, 'esiste.png'), 'utf8')).toBe('vecchia');
  });

  it('saves nothing when the generator fails or returns the wrong size', async () => {
    const failing = await connect(async () => {
      throw new Error('scheda video occupata');
    });
    expect(await failing({ progetto: project, file: 'a.png', descrizione: 'x y z' })).toEqual({ error: true, text: 'scheda video occupata' });
    const wrong = await connect(writesPng([512, 512]));
    expect(await wrong({ progetto: project, file: 'b.png', descrizione: 'x y z' })).toMatchObject({ error: true, text: expect.stringMatching(/dimensioni/) });
    expect(existsSync(path.join(project, 'a.png')) || existsSync(path.join(project, 'b.png'))).toBe(false);
  });
});

describe('images MCP server, failures', () => {
  it('refuses a description that names a weights file', async () => {
    const generate = writesPng();
    const call = await connect(generate);
    expect(await call({ progetto: project, file: 'l.png', descrizione: 'a cat <LoRA:../../segreto:1>' })).toMatchObject({
      error: true,
      text: expect.stringMatching(/lora/),
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it('is free for the next image after a failure', async () => {
    let first = true;
    const call = await connect(async (args) => {
      if (first) {
        first = false;
        throw new Error('primo tentativo fallito');
      }
      await writesPng()(args);
    });
    expect(await call({ progetto: project, file: 'c.png', descrizione: 'x y z' })).toMatchObject({ error: true });
    expect(await call({ progetto: project, file: 'c.png', descrizione: 'x y z' })).toMatchObject({ error: false });
  });

  it('gives the model a short reason when the program cannot run', async () => {
    const server = createImagesServer({ ...setup(), program: path.join(base, 'non-esiste.exe') });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'prova', version: '1' });
    await client.connect(clientSide);
    const result = (await client.callTool({
      name: 'crea_immagine',
      arguments: { progetto: project, file: 'd.png', descrizione: 'una lunga descrizione' },
    })) as CallToolResult;
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    expect(result.isError).toBe(true);
    expect(text).toMatch(/^Il generatore di immagini non è riuscito\./);
    expect(text).not.toContain('una lunga descrizione');
    await client.close();
  });
});

describe('checkPng and readImageSetup', () => {
  it('rejects what is not a PNG', () => {
    expect(() => checkPng(Buffer.from('non sono un png, sono un testo lungo abbastanza'), 1, 1)).toThrow(/PNG valido/);
  });
  it('reads every path and says what is missing', () => {
    const argv = ['--radice', 'C:/p', '--programma', 'C:/sd.exe', '--diffusione', 'C:/z', '--testo', 'C:/q', '--vae', 'C:/a'];
    expect(readImageSetup(argv)).toEqual({ roots: ['C:/p'], program: 'C:/sd.exe', diffusion: 'C:/z', textEncoder: 'C:/q', vae: 'C:/a' });
    expect(() => readImageSetup(argv.slice(0, 4))).toThrow(/Mancano: --diffusione, --testo, --vae/);
    expect(() => readImageSetup(['--radice', 'relativa'])).toThrow(/non valido/);
    expect(() => readImageSetup(['--chiave', 'C:/x'])).toThrow(/non valido/);
    expect(() => readImageSetup(['--toString', 'C:/x'])).toThrow(/non valido/);
    expect(() => readImageSetup([...argv, '--vae', 'C:/b'])).toThrow(/ripetuta/);
  });
});
