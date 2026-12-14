import { execFile } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { resolveProject } from './project-roots';
import { failure, pointToAgentLabResources, ServerLifetime, startStdioServer, textResult } from './stdio-server';

import { saveNewImage, validateImageOutput } from '@/agent/tools/image-files';

const run = promisify(execFile);

/** Where the owner installed the local generator: program and model files, fixed in mcp.json. */
export interface LocalImageSetup {
  roots: string[];
  program: string;
  diffusion: string;
  textEncoder: string;
  vae: string;
}

export const imageSizes = { quadrata: [1024, 1024], orizzontale: [1344, 768], verticale: [768, 1344] } as const;
type ImageShape = keyof typeof imageSizes;

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxPngBytes = 32 * 1024 * 1024;
const generationTimeoutMs = 10 * 60_000;

/** A PNG of exactly the requested size, read from its header: anything else is not saved. */
export const checkPng = (bytes: Buffer, width: number, height: number) => {
  if (bytes.length < 33 || bytes.length > maxPngBytes || !bytes.subarray(0, 8).equals(pngSignature) || bytes.toString('latin1', 12, 16) !== 'IHDR') {
    throw new Error('Il generatore non ha prodotto un PNG valido.');
  }
  if (bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height) {
    throw new Error('Il generatore ha prodotto un’immagine di dimensioni diverse da quelle richieste.');
  }
};

/** Arguments for stable-diffusion.cpp with Z-Image-Turbo (8 steps, no guidance). The prompt is one argument, never shell text. */
export const generatorArgs = (setup: LocalImageSetup, prompt: string, shape: ImageShape, seed: number, output: string) => {
  const [width, height] = imageSizes[shape];
  return [
    '--diffusion-model',
    setup.diffusion,
    '--vae',
    setup.vae,
    '--llm',
    setup.textEncoder,
    '-p',
    prompt,
    '--cfg-scale',
    '1.0',
    '--steps',
    '8',
    '-W',
    String(width),
    '-H',
    String(height),
    '-s',
    String(seed),
    '-o',
    output,
  ];
};

type Generate = (args: string[], signal: AbortSignal) => Promise<void>;

// A short reason for the model: never the whole command line, only the end of what the generator wrote.
const runGenerator =
  (program: string): Generate =>
  async (args, signal) => {
    try {
      await run(program, args, { cwd: path.dirname(program), windowsHide: true, timeout: generationTimeoutMs, maxBuffer: 16 * 1024 * 1024, signal });
    } catch (error) {
      if (signal.aborted) {
        throw new Error('Generazione dell’immagine annullata.');
      }
      const { code, killed, stderr } = error as { code?: unknown; killed?: boolean; stderr?: string };
      const detail = String(stderr ?? '')
        .trim()
        .slice(-600);
      const timedOut = killed && code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      throw new Error((timedOut ? 'Tempo massimo della generazione superato.' : 'Il generatore di immagini non è riuscito.') + (detail ? '\n' + detail : ''));
    }
  };

// stable-diffusion.cpp reads «<lora:name:weight>» in a prompt as a file to load: a description never names files.
const loraTag = /<\s*lora\s*:/i;

/**
 * MCP server (stdio) for the NodeMetrica engine: images made on this PC with an open model (no paid API,
 * nothing leaves the computer). Saves only NEW PNG files inside a project under the owner's roots.
 */
export const createImagesServer = (setup: LocalImageSetup, generate: Generate = runGenerator(setup.program), lifetime = new ServerLifetime()) => {
  const server = new McpServer({ name: 'agent-lab-immagini', version: '1.0.0' });
  let busy = false;
  server.registerTool(
    'crea_immagine',
    {
      description:
        'Create one image locally (open model on this PC, free) and save it as a NEW PNG file in the project. ' +
        'Describe the image in detail in "descrizione" (English works best). Text inside images is often wrong: avoid it.',
      inputSchema: {
        progetto: z.string().min(1).max(400).describe('Absolute path of the project folder.'),
        file: z.string().min(5).max(240).describe('New PNG path relative to the project, e.g. immagini/copertina.png.'),
        descrizione: z.string().trim().min(3).max(4000),
        formato: z.enum(Object.keys(imageSizes) as [ImageShape, ...ImageShape[]]).optional(),
        seme: z.number().int().min(0).max(2_147_483_647).optional().describe('Same seed and description give the same image.'),
      },
    },
    lifetime.track(async ({ progetto, file, descrizione, formato = 'quadrata', seme }, signal) => {
      if (busy) {
        return failure('Un’altra immagine è in preparazione: attendi il suo esito.');
      }
      busy = true;
      let work: string | undefined;
      try {
        if (loraTag.test(descrizione)) {
          throw new Error('La descrizione non può contenere «<lora:…>».');
        }
        work = await fs.mkdtemp(path.join(os.tmpdir(), 'agentlab-immagine-'));
        const project = await resolveProject(progetto, setup.roots);
        await validateImageOutput(project, file);
        const seed = seme ?? randomInt(2_147_483_647);
        const output = path.join(work, 'immagine.png');
        const started = Date.now();
        await generate(generatorArgs(setup, descrizione, formato, seed, output), signal);
        const bytes = await fs.readFile(output);
        const [width, height] = imageSizes[formato];
        checkPng(bytes, width, height);
        await saveNewImage(project, file, bytes, signal, randomUUID(), () => undefined);
        return textResult({
          file,
          larghezza: width,
          altezza: height,
          seme: seed,
          secondi: Math.round((Date.now() - started) / 100) / 10,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        });
      } catch (error) {
        return failure(error);
      } finally {
        busy = false;
        // A file still locked right after the generator stopped must not turn a saved image into an error.
        if (work) {
          await fs.rm(work, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
        }
      }
    }),
  );
  return server;
};

/** `--radice <folder>` (repeatable) `--programma <sd-cli.exe>` `--diffusione <gguf>` `--testo <gguf>` `--vae <file>`. */
export const readImageSetup = (argv: string[]): LocalImageSetup => {
  const roots: string[] = [];
  const single: Record<string, string | undefined> = { '--programma': undefined, '--diffusione': undefined, '--testo': undefined, '--vae': undefined };
  for (let i = 0; i < argv.length; i += 2) {
    const [name, value] = [argv[i], argv[i + 1]];
    if (!value || !path.isAbsolute(value) || (name !== '--radice' && !Object.hasOwn(single, name))) {
      throw new Error(`Argomento non valido: ${name} (ogni opzione vuole un percorso assoluto).`);
    }
    if (name === '--radice') {
      roots.push(value);
    } else if (single[name]) {
      throw new Error(`Opzione ripetuta: ${name}.`);
    } else {
      single[name] = value;
    }
  }
  const missing = Object.keys(single).filter((name) => !single[name]);
  if (!roots.length || missing.length) {
    throw new Error(`Mancano: ${[...(roots.length ? [] : ['--radice']), ...missing].join(', ')}.`);
  }
  return { roots, program: single['--programma']!, diffusion: single['--diffusione']!, textEncoder: single['--testo']!, vae: single['--vae']! };
};

const main = async () => {
  pointToAgentLabResources(__dirname);
  const setup = readImageSetup(process.argv.slice(2));
  for (const file of [setup.program, setup.diffusion, setup.textEncoder, setup.vae]) {
    await fs.access(file).catch(() => {
      throw new Error(`File non trovato: ${file}`);
    });
  }
  const lifetime = new ServerLifetime();
  await startStdioServer(createImagesServer(setup, runGenerator(setup.program), lifetime), lifetime);
};

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`agent-lab-immagini: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  });
}
