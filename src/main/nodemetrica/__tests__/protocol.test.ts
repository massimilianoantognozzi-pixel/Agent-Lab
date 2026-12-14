import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { describe, expect, it, vi } from 'vitest';

// The shared test setup mocks fs and path; these tests use real files and real processes.
vi.unmock('fs');
vi.unmock('path');

import { resolveNodeMetricaConfig } from '../config';
import { fenced, viewsForEvent } from '../presenter';
import { exitCodeLabel, formatCommand, parseEngineLine } from '../protocol';
import { visible } from '../visible-text';

describe('NodeMetrica protocol', () => {
  it('parses the messages of INGRESSO.md and nothing else', () => {
    expect(parseEngineLine('{"tipo":"pronto","versione":1}')).toEqual({ tipo: 'pronto', versione: 1 });
    expect(parseEngineLine('{"tipo":"fine","verdetto":"fallito","codice":1}')).toMatchObject({ codice: 1 });
    expect(parseEngineLine('{"tipo":"evento","evento":{"n":1,"tipo":"compito_avviato"}}')).toBeDefined();
    expect(parseEngineLine('non json')).toBeUndefined();
    expect(parseEngineLine('{"tipo":"sconosciuto"}')).toBeUndefined();
    expect(parseEngineLine('{"tipo":"evento","evento":"testo"}')).toBeUndefined();
    expect(parseEngineLine('{"tipo":"fine"}')).toBeUndefined();
    expect(parseEngineLine('{"tipo":"in_attesa","richieste":"R-1"}')).toBeUndefined();
    expect(parseEngineLine('[1,2]')).toBeUndefined();
  });

  it('writes one command per line', () => {
    expect(formatCommand({ comando: 'chiudi' })).toBe('{"comando":"chiudi"}\n');
    expect(formatCommand({ comando: 'messaggio', testo: 'a\nb' })).toBe('{"comando":"messaggio","testo":"a\\nb"}\n');
  });

  it('names all eight exit codes and any other one', () => {
    for (let code = 0; code <= 7; code++) {
      expect(exitCodeLabel(code)).not.toContain('non prevista');
    }
    expect(exitCodeLabel(9)).toContain('codice 9');
    expect(exitCodeLabel(null)).toContain('nessuno');
  });
});

describe('NodeMetrica text shown to the owner', () => {
  it('makes control and bidirectional characters visible, keeps newlines and tabs', () => {
    expect(visible(`a${String.fromCharCode(0x1b)}[2Jb\r\n\tc${String.fromCharCode(0x202e)}d${String.fromCharCode(0x2028)}`)).toBe(
      'a\\u001b[2Jb\\u000d\n\tc\\u202ed\\u2028',
    );
  });

  it('makes tag characters, soft hyphens and variation selectors visible', () => {
    expect(visible(`a${String.fromCodePoint(0xe0041)}b${String.fromCharCode(0xad)}c${String.fromCharCode(0xfe0f)}`)).toBe('a\\u{e0041}b\\u00adc\\ufe0f');
  });

  it('keeps a fenced block closed whatever backticks the text holds', () => {
    const block = fenced('x ```` y');
    expect(block.startsWith('`````text\n')).toBe(true);
    expect(block.endsWith('\n`````')).toBe(true);
  });

  it('joins a tool call and its result in one item and marks a failure', () => {
    expect(viewsForEvent({ n: 3, tipo: 'chiamata_strumento', compitoId: 'c', id: 'k', strumento: 'leggi_file', argomenti: { percorso: 'a' } })).toEqual([
      { kind: 'tool', id: 'nodemetrica:c:k', name: 'leggi_file', args: { percorso: 'a' }, finished: false },
    ]);
    expect(viewsForEvent({ n: 4, tipo: 'risultato_strumento', compitoId: 'c', id: 'k', strumento: 'leggi_file', ok: false, perModello: 'manca' })).toEqual([
      { kind: 'tool', id: 'nodemetrica:c:k', name: 'leggi_file', response: 'NON RIUSCITO\nmanca', finished: true },
    ]);
    expect(viewsForEvent({ n: 5, tipo: 'risposta_modello', testo: '', chiamate: [{ id: 'k' }] })).toEqual([{ kind: 'hidden' }]);
  });

  it('hides the prompt sent to the model and shows the other events', () => {
    expect(viewsForEvent({ n: 1, tipo: 'richiesta_modello', nuoviMessaggi: [] })).toEqual([{ kind: 'hidden' }]);
    expect(viewsForEvent({ n: 2, tipo: 'regola_violata', quando: 'x', compitoId: 'c', regola: 'R' })).toEqual([
      { kind: 'event', name: 'regola_violata', data: { regola: 'R' } },
    ]);
  });
});

describe('NodeMetrica settings', () => {
  const withEngine = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-lab-engine-'));
    mkdirSync(path.join(dir, 'src', 'ingresso'), { recursive: true });
    writeFileSync(path.join(dir, 'src', 'ingresso', 'motore.ts'), '');
    return dir;
  };

  it('needs the engine folder, from the settings or NODEMETRICA_MOTORE_DIR', () => {
    expect(() => resolveNodeMetricaConfig(undefined, {})).toThrow(/manca la cartella del motore/);
    expect(() => resolveNodeMetricaConfig({ engineDir: tmpdir() }, {})).toThrow(/non c'è il motore/);
    const dir = withEngine();
    try {
      expect(resolveNodeMetricaConfig(undefined, { NODEMETRICA_MOTORE_DIR: dir })).toEqual({
        engineDir: dir,
        nodePath: 'node',
        model: undefined,
        mcp: undefined,
        copione: undefined,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the script only for the fake model', () => {
    const dir = withEngine();
    const copione = path.join(dir, 'copione.json');
    writeFileSync(copione, '{"turni":[{"testo":"ciao"}]}');
    try {
      expect(resolveNodeMetricaConfig({ engineDir: dir, model: 'finto/demo', copioneFile: copione }).copione).toEqual({ turni: [{ testo: 'ciao' }] });
      expect(resolveNodeMetricaConfig({ engineDir: dir, model: 'zai/glm-4.5-flash', copioneFile: copione }).copione).toBeUndefined();
      expect(resolveNodeMetricaConfig({ engineDir: dir, model: 'finto/demo', mcp: [' agent-lab-documenti ', ''] }).mcp).toEqual(['agent-lab-documenti']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
