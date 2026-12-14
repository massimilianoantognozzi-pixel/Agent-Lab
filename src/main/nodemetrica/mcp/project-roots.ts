import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * The engine starts its MCP servers in a fixed folder and does not tell them the task's project.
 * So the model names the project in every call, and the owner fixes in mcp.json the only folders a
 * server may touch (`--radice <folder>`, repeatable), like the allow-path of other servers.
 */
export const readRoots = (argv: string[]): string[] => {
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--radice') {
      throw new Error(`Argomento sconosciuto: ${argv[i]}`);
    }
    const value = argv[++i];
    if (!value || !path.isAbsolute(value)) {
      throw new Error('--radice vuole un percorso assoluto.');
    }
    roots.push(value);
  }
  if (!roots.length) {
    throw new Error('Serve almeno una --radice: la cartella che contiene i progetti di prova.');
  }
  return roots;
};

// Strictly below the root: the root only contains the projects, it is never one itself.
const inside = (root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

const sameCase = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);

/** Resolves links, then accepts only an existing directory inside one of the owner's roots. */
export const resolveProject = async (project: string, roots: string[]): Promise<string> => {
  if (!path.isAbsolute(project)) {
    throw new Error('«progetto» deve essere il percorso assoluto della cartella del progetto.');
  }
  const real = await fs.realpath(project).catch(() => {
    throw new Error(`La cartella del progetto non esiste: ${project}`);
  });
  if (!(await fs.stat(real)).isDirectory()) {
    throw new Error(`Non è una cartella: ${project}`);
  }
  for (const root of roots) {
    const realRoot = await fs.realpath(root).catch(() => undefined);
    if (realRoot && inside(sameCase(realRoot), sameCase(real))) {
      return real;
    }
  }
  throw new Error(`Il progetto «${project}» è fuori dalle cartelle consentite a questo server (--radice).`);
};
