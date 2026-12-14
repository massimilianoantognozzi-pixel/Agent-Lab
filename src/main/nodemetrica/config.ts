import { existsSync, readFileSync } from 'fs';
import path from 'path';

import { NodeMetricaSettings } from '@common/types';

import { ENGINE_ENTRY } from './engine-process';

export const NODEMETRICA_MODE = 'nodemetrica';

export interface NodeMetricaConfig {
  engineDir: string;
  nodePath: string;
  model?: string;
  mcp?: string[];
  copione?: unknown;
}

/**
 * Reads the NodeMetrica settings. The engine folder can also come from NODEMETRICA_MOTORE_DIR.
 * Throws an Italian, owner-readable error when something is missing.
 */
export const resolveNodeMetricaConfig = (settings: NodeMetricaSettings | undefined, env: NodeJS.ProcessEnv = process.env): NodeMetricaConfig => {
  const engineDir = settings?.engineDir?.trim() || env.NODEMETRICA_MOTORE_DIR?.trim();
  if (!engineDir) {
    throw new Error('Modalità NodeMetrica: manca la cartella del motore (impostazione «nodeMetrica.engineDir» o variabile NODEMETRICA_MOTORE_DIR).');
  }
  if (!existsSync(path.join(engineDir, ENGINE_ENTRY))) {
    throw new Error(`Modalità NodeMetrica: nella cartella «${engineDir}» non c'è il motore (${ENGINE_ENTRY}).`);
  }
  const model = settings?.model?.trim() || undefined;
  const mcp = settings?.mcp?.map((name) => name.trim()).filter(Boolean);
  return {
    engineDir,
    nodePath: settings?.nodePath?.trim() || 'node',
    model,
    mcp: mcp?.length ? mcp : undefined,
    copione: readCopione(settings?.copioneFile, model),
  };
};

// A script ("copione") drives the engine's fake model: zero-cost tests and demos. The engine accepts it only with
// a `finto/...` model, so it is never read for a real one.
const readCopione = (file: string | undefined, model: string | undefined): unknown => {
  if (!file?.trim() || !model?.startsWith('finto/')) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Modalità NodeMetrica: il copione «${file}» non si legge (${error instanceof Error ? error.message : String(error)}).`);
  }
};
