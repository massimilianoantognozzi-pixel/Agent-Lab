// Protocol of the NodeMetrica engine, written only from the engine's public document INGRESSO.md (NUC-15).
// One JSON object per line: commands go to the engine's stdin, messages come from its stdout.

export const PROTOCOL_VERSION = 1;

/** What Agent-Lab passes to start one engine task. */
export interface TaskRequest {
  task: string;
  folder: string;
  model?: string;
  servers?: string[];
  script?: unknown;
}

// Each command is built by one function: the shape of the JSON line comes from the tables of INGRESSO.md.
export const commands = {
  start: (request: TaskRequest) => ({
    comando: 'avvia' as const,
    versione: PROTOCOL_VERSION,
    compito: request.task,
    cartella: request.folder,
    ...(request.model ? { modello: request.model } : {}),
    ...(request.servers?.length ? { mcp: request.servers } : {}),
    ...(request.script !== undefined ? { copione: request.script } : {}),
  }),
  say: (text: string) => ({ comando: 'messaggio' as const, testo: text }),
  decide: (requestId: string, approved: boolean, note?: string) => ({
    comando: 'rispondi' as const,
    richiesta: requestId,
    decisione: approved ? ('approva' as const) : ('rifiuta' as const),
    ...(note ? { nota: note } : {}),
  }),
  close: () => ({ comando: 'chiudi' as const }),
  halt: (reason?: string) => ({ comando: 'ferma' as const, ...(reason ? { motivo: reason } : {}) }),
};

export type EngineCommand = ReturnType<(typeof commands)[keyof typeof commands]>;
export type CommandName = EngineCommand['comando'];

/** A permission the engine waits for; its id arrives as `id` (and `richiesta` in the events). */
export type EngineRequest = Record<string, unknown> & { id?: unknown; richiesta?: unknown; cosa?: unknown; perche?: unknown };

/** The task report; only `testo` is shown, the rest is kept as received. */
export type EngineReport = Record<string, unknown> & { testo?: unknown };

/** One event of the task: numbered, typed, with fields that depend on the type (unknown ones are ignored). */
export type EngineEvent = Record<string, unknown> & { tipo: string; n?: unknown };

interface Ready {
  tipo: 'pronto';
  versione: number;
}
interface EventLine {
  tipo: 'evento';
  evento: EngineEvent;
}
interface Waiting {
  tipo: 'in_attesa';
  richieste?: EngineRequest[];
  motivo?: string;
  rapporto?: EngineReport;
}
interface Refused {
  tipo: 'rifiutato';
  motivo?: string;
  comando?: string;
}
interface Ended {
  tipo: 'fine';
  codice: number;
  rapporto?: EngineReport;
}
interface StartFailed {
  tipo: 'errore_avvio';
  codice: number;
  messaggio?: string;
}

export type EngineMessage = Ready | EventLine | Waiting | Refused | Ended | StartFailed;

const MESSAGE_TYPES = new Set(['pronto', 'evento', 'in_attesa', 'rifiutato', 'fine', 'errore_avvio']);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Parses one stdout line. Returns undefined for anything that is not a known protocol message. */
export const parseEngineLine = (line: string): EngineMessage | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.tipo !== 'string' || !MESSAGE_TYPES.has(value.tipo)) {
    return undefined;
  }
  if (value.tipo === 'evento' && !(isRecord(value.evento) && typeof value.evento.tipo === 'string')) {
    return undefined;
  }
  if ((value.tipo === 'fine' || value.tipo === 'errore_avvio') && typeof value.codice !== 'number') {
    return undefined;
  }
  if (value.tipo === 'in_attesa' && value.richieste !== undefined && !Array.isArray(value.richieste)) {
    return undefined;
  }
  return value as unknown as EngineMessage;
};

export const formatCommand = (command: EngineCommand): string => `${JSON.stringify(command)}\n`;

/** Exit codes of the engine (INGRESSO.md, «Codici di uscita»). */
export const EXIT_CODES: Record<number, { name: string; label: string }> = {
  0: { name: 'riuscito', label: 'Riuscito: chiuso e verificato dai test del progetto' },
  1: { name: 'fallito', label: 'Fallito: fermato senza aver cambiato file' },
  2: { name: 'errore_configurazione', label: 'Errore di configurazione: nessun compito partito' },
  3: { name: 'bloccato', label: 'Bloccato da una regola di sicurezza' },
  4: { name: 'serve_decisione', label: 'Fermato mentre aspettava una tua decisione' },
  5: { name: 'parziale', label: 'Parziale: fermato dopo aver cambiato file, da rivedere' },
  6: { name: 'non_verificato', label: 'Chiuso senza test del progetto: risultato non verificato' },
  7: { name: 'errore_interno', label: 'Errore interno del motore' },
};

export const exitCodeLabel = (code: number | null): string =>
  code !== null && EXIT_CODES[code] ? EXIT_CODES[code].label : `Uscita del motore non prevista (codice ${code ?? 'nessuno'})`;
