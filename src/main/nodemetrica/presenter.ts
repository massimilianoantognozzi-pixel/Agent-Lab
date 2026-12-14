import { EngineEvent, EngineReport, EngineRequest, exitCodeLabel } from './protocol';
import { visible, visibleDeep } from './visible-text';

/** What the chat shows for one engine event. */
export type EventView =
  | { kind: 'response'; text: string }
  | { kind: 'event'; name: string; data: unknown }
  | { kind: 'tool'; id: string; name: string; args?: unknown; response?: string; finished: boolean }
  | { kind: 'hidden' };

// Events that are not shown one by one: the request contains the whole prompt, the waiting state and the final
// report arrive again as protocol messages (`in_attesa`, `fine`), which the session shows.
const HIDDEN_EVENTS = new Set(['richiesta_modello', 'in_attesa', 'compito_chiuso', 'compito_fermato']);

const eventData = (event: EngineEvent): Record<string, unknown> => {
  const { n: _n, tipo: _tipo, quando: _quando, compitoId: _compitoId, ...data } = event;
  return data;
};

export const viewsForEvent = (event: EngineEvent): EventView[] => {
  if (HIDDEN_EVENTS.has(event.tipo)) {
    return [{ kind: 'hidden' }];
  }
  // The calls listed in the model answer arrive again one by one as `chiamata_strumento`: only the text is shown here.
  if (event.tipo === 'risposta_modello') {
    // Shown as plain text in a block: no links, images or fake verdicts rendered from what the model wrote.
    return typeof event.testo === 'string' && event.testo.trim() ? [{ kind: 'response', text: fenced(visible(event.testo)) }] : [{ kind: 'hidden' }];
  }
  // A call and its result become one item of the chat, joined by the call id (unique only inside one engine task).
  if ((event.tipo === 'chiamata_strumento' || event.tipo === 'risultato_strumento') && typeof event.id === 'string') {
    const id = `nodemetrica:${String(event.compitoId ?? '')}:${event.id}`;
    const name = visible(typeof event.strumento === 'string' ? event.strumento : event.tipo);
    if (event.tipo === 'chiamata_strumento') {
      return [{ kind: 'tool', id, name, args: visibleDeep(event.argomenti ?? {}), finished: false }];
    }
    const outcome = event.ok === false ? 'NON RIUSCITO\n' : '';
    const text = typeof event.perModello === 'string' ? event.perModello : JSON.stringify(event.dettagli ?? {});
    return [{ kind: 'tool', id, name, response: visible(`${outcome}${text}`), finished: true }];
  }
  return [{ kind: 'event', name: visible(event.tipo), data: visibleDeep(eventData(event)) }];
};

/** A fenced block that the text inside can never close. */
export const fenced = (text: string): string => {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
};

export const reportText = (report: EngineReport | undefined): string | undefined =>
  typeof report?.testo === 'string' && report.testo.trim() ? visible(report.testo) : undefined;

export const finalSummary = (code: number | null, report: EngineReport | undefined): string => {
  const text = reportText(report);
  return `**NodeMetrica — ${exitCodeLabel(code)}**${text ? `\n\n${fenced(text)}` : ''}`;
};

export const requestQuestion = (id: string, request: EngineRequest): string => {
  const what = typeof request.cosa === 'string' ? visible(request.cosa) : JSON.stringify(visibleDeep(request));
  const tool = typeof request.strumento === 'string' ? ` · ${visible(request.strumento)}` : '';
  const why = typeof request.perche === 'string' && request.perche.trim() ? `\nMotivo: ${visible(request.perche)}` : '';
  return `Il motore NodeMetrica chiede il tuo permesso (${visible(id)}${tool}):\n${what}${why}`;
};

export const waitingQuestion = (motivo: string | undefined): string =>
  `Il motore NodeMetrica aspetta${motivo?.trim() ? `: ${visible(motivo)}` : '.'}\n` +
  'Sì = chiudi il compito (il motore fa il controllo finale con i test). Per continuare, scrivi un messaggio.';
