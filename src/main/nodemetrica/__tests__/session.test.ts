import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The shared test setup mocks fs and path; these tests use real files and real processes.
vi.unmock('fs');
vi.unmock('path');

import { EngineProcess } from '../engine-process';
import { NodeMetricaPort, NodeMetricaSession, OwnerAnswer, ProcessFactory, SessionOutcome } from '../session';

// A fake engine folder: the fixture, written only from INGRESSO.md, sits where the real engine has its entry point.
let engineDir: string;
beforeAll(() => {
  engineDir = mkdtempSync(path.join(tmpdir(), 'agent-lab-fake-engine-'));
  mkdirSync(path.join(engineDir, 'src', 'ingresso'), { recursive: true });
  copyFileSync(path.join(__dirname, 'fixtures', 'fake-engine.mjs'), path.join(engineDir, 'src', 'ingresso', 'motore.ts'));
});
afterAll(() => rmSync(engineDir, { recursive: true, force: true }));

type Recorded = { kind: string; text?: string; name?: string; data?: unknown };

const createPort = (answers: OwnerAnswer[] = [], options: { keepOpenOnCancel?: boolean } = {}) => {
  const recorded: Recorded[] = [];
  const questions: string[] = [];
  let outcome: SessionOutcome | undefined;
  let ended!: () => void;
  const endedPromise = new Promise<void>((resolve) => (ended = resolve));
  let pendingAnswer: ((answer: OwnerAnswer) => void) | undefined;
  const port: NodeMetricaPort = {
    showResponse: (text) => recorded.push({ kind: 'response', text }),
    showEvent: (name, data) => recorded.push({ kind: 'event', name, data }),
    showTool: (id, name, args, response, finished) => recorded.push({ kind: 'tool', name, data: { id, args, response, finished } }),
    log: (level, text) => recorded.push({ kind: level, text }),
    askOwner: (key, text) => {
      questions.push(`${key}|${text}`);
      const next = answers.shift();
      return next ? Promise.resolve(next) : new Promise((resolve) => (pendingAnswer = resolve));
    },
    cancelOwnerQuestion: () => {
      recorded.push({ kind: 'cancel' });
      if (!options.keepOpenOnCancel) {
        pendingAnswer?.({ answer: 'n' });
        pendingAnswer = undefined;
      }
    },
    taskStarted: () => recorded.push({ kind: 'started' }),
    workingChanged: (working, acceptsMessage) => recorded.push({ kind: working ? 'working' : acceptsMessage ? 'waiting' : 'waiting-permission' }),
    taskEnded: (value) => {
      outcome = value;
      ended();
    },
    debug: (text) => recorded.push({ kind: 'debug', text }),
  };
  const received = () => recorded.filter((entry) => entry.name === 'ricevuto').map((entry) => (entry.data as { comando: { comando: string } }).comando);
  const answerPending = (answer: OwnerAnswer) => pendingAnswer?.(answer);
  const pending = () => pendingAnswer;
  return { port, recorded, questions, received, answerPending, pending, ended: endedPromise, outcome: () => outcome };
};

const exits: (number | null)[] = [];
/** Every command the adapter wrote to the engine, also after the engine left. */
const sent: string[] = [];
class SpiedEngine extends EngineProcess {
  override send(command: Parameters<EngineProcess['send']>[0]): boolean {
    const written = super.send(command);
    sent.push(`${command.comando}${written ? '' : ' (non scritto)'}`);
    return written;
  }
}

const factory =
  (env: NodeJS.ProcessEnv = {}): ProcessFactory =>
  (config, handlers) =>
    new SpiedEngine(
      { engineDir: config.engineDir, nodePath: config.nodePath, env: { ...process.env, ...env } },
      {
        ...handlers,
        onExit: (code, error) => {
          exits.push(code);
          handlers.onExit(code, error);
        },
      },
    );

const session = (port: NodeMetricaPort, env?: NodeJS.ProcessEnv) =>
  new NodeMetricaSession({ engineDir, nodePath: process.execPath, model: 'finto/prova' }, 'C:/prove/progetto', port, factory(env));

describe('NodeMetricaSession with a fake engine speaking INGRESSO.md', () => {
  it('starts the task, shows the model text and the events, closes on the owner yes, ends done', async () => {
    const harness = createPort([{ answer: 'y' }]);
    const nodeMetrica = session(harness.port);

    await nodeMetrica.run('scrivi ciao');
    await harness.ended;

    const [start, close] = harness.received();
    expect(start).toMatchObject({ comando: 'avvia', versione: 1, compito: 'scrivi ciao', cartella: 'C:/prove/progetto', modello: 'finto/prova' });
    expect(close).toEqual({ comando: 'chiudi' });
    expect(harness.recorded.some((entry) => entry.kind === 'response' && entry.text === '```text\nHo scritto ciao.txt.\n```')).toBe(true);
    expect(harness.recorded.filter((entry) => entry.kind === 'tool')).toEqual([
      { kind: 'tool', name: 'scrivi_file', data: { id: 'nodemetrica:c-1:chiamata-1', args: { percorso: 'ciao.txt' }, response: undefined, finished: false } },
      { kind: 'tool', name: 'scrivi_file', data: { id: 'nodemetrica:c-1:chiamata-1', args: undefined, response: 'File ciao.txt scritto.', finished: true } },
    ]);
    expect(harness.recorded.some((entry) => entry.name === 'richiesta_modello')).toBe(false);
    expect(harness.recorded.some((entry) => entry.name === 'cancello_di_uscita')).toBe(true);
    const final = harness.recorded.filter((entry) => entry.kind === 'response').at(-1)?.text ?? '';
    expect(final).toContain('Riuscito');
    expect(final).toContain('Rapporto del compito');
    expect(harness.questions[0]).toMatch(/^nodemetrica:chiudi\|Il motore NodeMetrica aspetta: Ho finito\./);
    expect(harness.outcome()).toBe('done');
    expect(nodeMetrica.isOpen()).toBe(false);
  });

  it('turns a message typed while the engine waits into `messaggio`', async () => {
    const harness = createPort([{ answer: 'n', userInput: 'aggiungi un saluto' }, { answer: 'y' }]);
    await session(harness.port).run('scrivi ciao');
    await harness.ended;

    expect(harness.received().map((command) => command.comando)).toEqual(['avvia', 'messaggio', 'chiudi']);
    expect(harness.received()[1]).toEqual({ comando: 'messaggio', testo: 'aggiungi un saluto' });
    expect(harness.recorded.some((entry) => entry.text?.includes('Letto: aggiungi un saluto'))).toBe(true);
  });

  it('sends a later prompt as `messaggio` when the owner leaves the question open', async () => {
    const harness = createPort();
    const nodeMetrica = session(harness.port);
    await nodeMetrica.run('scrivi ciao');
    expect(nodeMetrica.isWorking()).toBe(false);

    await nodeMetrica.run('continua');
    expect(harness.received()[1]).toEqual({ comando: 'messaggio', testo: 'continua' });
    nodeMetrica.stop();
    await harness.ended;
    expect(harness.outcome()).toBe('stopped');
  });

  it('asks the owner for each engine request and answers with `rispondi`', async () => {
    const harness = createPort([{ answer: 'n', userInput: 'non ora' }]);
    await session(harness.port).run('permesso');
    await harness.ended;

    expect(harness.questions[0]).toContain(
      'nodemetrica:R-1|Il motore NodeMetrica chiede il tuo permesso (R-1 · esegui_comando):\neseguire npm test\nMotivo: per verificare',
    );
    expect(harness.received()[1]).toEqual({ comando: 'rispondi', richiesta: 'R-1', decisione: 'rifiuta', nota: 'non ora' });
    expect(harness.outcome()).toBe('stopped');
  });

  it('approves a request only on an explicit yes', async () => {
    const harness = createPort([{ answer: 'y' }]);
    await session(harness.port).run('permesso');
    await harness.ended;
    expect(harness.received()[1]).toMatchObject({ comando: 'rispondi', richiesta: 'R-1', decisione: 'approva' });
    expect(harness.outcome()).toBe('done');
  });

  it('shows the report of a refused close and keeps the task open', async () => {
    const harness = createPort([{ answer: 'y' }]);
    const nodeMetrica = session(harness.port);
    await nodeMetrica.run('cancello-rosso');
    await vi.waitFor(() => expect(harness.recorded.some((entry) => entry.text?.includes('Test falliti: 1'))).toBe(true));
    expect(nodeMetrica.isOpen()).toBe(true);
    nodeMetrica.stop();
    await harness.ended;
  });

  it('shows control and bidirectional characters as visible escapes', async () => {
    const harness = createPort([{ answer: 'y' }]);
    await session(harness.port).run('controllo');
    await harness.ended;
    const text = harness.recorded.find((entry) => entry.kind === 'response')?.text ?? '';
    expect(text).toBe('```text\nrosso \\u001b[31m e \\u202e al contrario\n```');
  });

  it('reports a start error of the engine', async () => {
    const harness = createPort();
    await session(harness.port).run('config');
    await harness.ended;
    expect(harness.recorded.some((entry) => entry.kind === 'error' && entry.text?.includes('modello mancante'))).toBe(true);
    expect(harness.outcome()).toBe('error');
  });

  it('reports an engine that leaves without `fine`, and keeps stderr out of the chat', async () => {
    const harness = createPort();
    await session(harness.port).run('crash');
    await harness.ended;
    expect(harness.recorded.filter((entry) => entry.kind === 'response').at(-1)?.text).toContain('Errore interno del motore');
    expect(harness.recorded.some((entry) => entry.kind === 'debug' && entry.text?.includes('guasto finto'))).toBe(true);
    expect(harness.outcome()).toBe('error');
  });

  it('stops a working engine with `ferma`', async () => {
    const harness = createPort();
    const nodeMetrica = session(harness.port);
    const turn = nodeMetrica.run('lavoro-lungo');
    await vi.waitFor(() => expect(harness.received().length).toBe(1));
    expect(nodeMetrica.isWorking()).toBe(true);
    nodeMetrica.stop();
    await turn;
    await harness.ended;
    expect(harness.received()[1]).toMatchObject({ comando: 'ferma' });
    expect(harness.outcome()).toBe('stopped');
  });

  it('on dispose closes the engine input: the engine stops by itself and nothing reaches the task any more', async () => {
    const harness = createPort();
    const nodeMetrica = session(harness.port);
    await nodeMetrica.run('scrivi ciao');
    const before = exits.length;
    nodeMetrica.dispose();
    await vi.waitFor(() => expect(exits.length).toBe(before + 1));
    expect(exits.at(-1)).toBe(4);
    expect(harness.outcome()).toBeUndefined();
    expect(harness.recorded.some((entry) => entry.text?.includes('chiamante scollegato'))).toBe(false);
    expect(harness.received().map((command) => command.comando)).toEqual(['avvia']);
  });

  it('refuses an engine speaking another protocol version', async () => {
    const harness = createPort();
    await session(harness.port, { FAKE_ENGINE_VERSION: '2' }).run('scrivi ciao');
    await harness.ended;
    expect(harness.recorded.some((entry) => entry.kind === 'error' && entry.text?.includes('versione 2'))).toBe(true);
    expect(harness.received()).toEqual([]);
  });

  it('asks again when the engine refuses an answer, and the task goes on', async () => {
    const harness = createPort([{ answer: 'y' }, { answer: 'y' }]);
    await session(harness.port).run('permesso-rifiutato');
    await harness.ended;
    expect(harness.received().filter((command) => command.comando === 'rispondi')).toHaveLength(2);
    expect(harness.questions.filter((question) => question.startsWith('nodemetrica:R-1|'))).toHaveLength(2);
    expect(harness.outcome()).toBe('done');
  });

  it('answers one request at a time, the next after the next wait', async () => {
    const harness = createPort([{ answer: 'y' }, { answer: 'y' }]);
    await session(harness.port).run('due-permessi');
    await harness.ended;
    const answers = harness.received().filter((command) => command.comando === 'rispondi') as unknown as { richiesta: string }[];
    expect(answers.map((command) => command.richiesta)).toEqual(['R-1', 'R-2']);
    expect(harness.questions.map((question) => question.split('|')[0])).toEqual(['nodemetrica:R-1', 'nodemetrica:R-2']);
  });

  it('reads the request id also from `richiesta`, and reports a request without id', async () => {
    const withField = createPort([{ answer: 'n' }]);
    await session(withField.port).run('permesso-campo-richiesta');
    await withField.ended;
    expect(withField.received()[1]).toMatchObject({ comando: 'rispondi', richiesta: 'R-9', decisione: 'rifiuta' });

    const withoutId = createPort();
    const nodeMetrica = session(withoutId.port);
    await nodeMetrica.run('permesso-senza-id');
    expect(withoutId.recorded.some((entry) => entry.kind === 'error' && entry.text?.includes('senza identificativo'))).toBe(true);
    expect(withoutId.questions).toEqual([]);
    nodeMetrica.stop();
    await withoutId.ended;
  });

  it('never answers a request after the owner pressed stop', async () => {
    const harness = createPort();
    const nodeMetrica = session(harness.port);
    sent.length = 0;
    await nodeMetrica.run('permesso');
    expect(harness.questions).toHaveLength(1);
    nodeMetrica.stop();
    await harness.ended;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toEqual(['avvia', 'ferma']);
  });

  it('ignores a late yes once the engine has ended on its own', async () => {
    const harness = createPort([], { keepOpenOnCancel: true });
    sent.length = 0;
    await session(harness.port).run('fine-in-attesa');
    await harness.ended;
    harness.answerPending({ answer: 'y' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toEqual(['avvia']);
    expect(harness.outcome()).toBe('stopped');
  });

  it('says that a typed message cannot go to the engine while a permission is pending', async () => {
    const harness = createPort([{ answer: 'y' }]);
    await session(harness.port).run('permesso');
    await harness.ended;
    expect(harness.recorded.find((entry) => entry.kind.startsWith('waiting'))?.kind).toBe('waiting-permission');
  });

  it('closes the open question before sending a later prompt as `messaggio`', async () => {
    const harness = createPort([], { keepOpenOnCancel: true });
    const nodeMetrica = session(harness.port);
    sent.length = 0;
    await nodeMetrica.run('scrivi ciao');
    const stale = harness.pending();
    const before = harness.recorded.length;
    await nodeMetrica.run('continua');
    const next = harness.recorded.slice(before).filter((entry) => entry.kind === 'cancel' || entry.kind === 'working');
    expect(next.slice(0, 2).map((entry) => entry.kind)).toEqual(['cancel', 'working']);
    stale?.({ answer: 'y' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toEqual(['avvia', 'messaggio']);
    nodeMetrica.stop();
    await harness.ended;
  });

  it('tells the task when the engine works again and when it waits', async () => {
    const harness = createPort([{ answer: 'n', userInput: 'ancora' }, { answer: 'y' }]);
    await session(harness.port).run('scrivi ciao');
    await harness.ended;
    const states = harness.recorded.filter((entry) => entry.kind === 'working' || entry.kind === 'waiting').map((entry) => entry.kind);
    expect(states).toEqual(['waiting', 'working', 'waiting', 'working', 'waiting']);
  });
});
