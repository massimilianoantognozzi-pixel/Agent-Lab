// Fake NodeMetrica engine for Agent-Lab tests, written only from INGRESSO.md (protocol version 1).
// It echoes every command it receives as an event `ricevuto`, and follows a scenario named in the task text.
import { createInterface } from 'node:readline';

let n = 0;
let scenario = '';
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
// Leaves only after stdout is flushed (pipes can be asynchronous).
const exit = (code) => process.stdout.write('', () => process.exit(code));
const event = (tipo, data = {}) => write({ tipo: 'evento', evento: { n: ++n, tipo, quando: new Date().toISOString(), compitoId: 'c-1', ...data } });
const end = (codice, verdetto, testo) => {
  write({ tipo: 'fine', verdetto, codice, rapporto: { verdetto, testo } });
  exit(codice);
};
const waitFor = (motivo, richieste = []) => {
  event('in_attesa', { motivo });
  write({ tipo: 'in_attesa', motivo, richieste });
};

const onStart = (command) => {
  scenario = command.compito;
  event('compito_avviato', { compito: command.compito, cartella: command.cartella, modello: command.modello ?? 'locale' });
  if (scenario === 'crash') {
    process.stderr.write('guasto finto\n');
    return exit(7);
  }
  if (scenario === 'config') {
    write({ tipo: 'errore_avvio', codice: 2, messaggio: 'modello mancante' });
    return exit(2);
  }
  event('richiesta_modello', { passo: 1, nuoviMessaggi: [{ role: 'system', content: 'prompt lungo' }] });
  const testo = scenario === 'controllo' ? `rosso ${String.fromCharCode(0x1b)}[31m e ${String.fromCharCode(0x202e)} al contrario` : 'Ho scritto ciao.txt.';
  event('risposta_modello', { passo: 1, testo, chiamate: [{ id: 'chiamata-1', nome: 'scrivi_file', argomenti: { percorso: 'ciao.txt' } }] });
  event('chiamata_strumento', { passo: 1, id: 'chiamata-1', strumento: 'scrivi_file', argomenti: { percorso: 'ciao.txt' } });
  event('risultato_strumento', { passo: 1, id: 'chiamata-1', strumento: 'scrivi_file', ok: true, perModello: 'File ciao.txt scritto.', ms: 1 });
  if (scenario === 'permesso' || scenario === 'permesso-rifiutato') {
    waitFor('serve un permesso', [{ id: 'R-1', strumento: 'esegui_comando', cosa: 'eseguire npm test', perche: 'per verificare' }]);
  } else if (scenario === 'due-permessi') {
    waitFor('servono due permessi', [{ id: 'R-1', cosa: 'primo' }, { id: 'R-2', cosa: 'secondo' }]);
  } else if (scenario === 'permesso-campo-richiesta') {
    waitFor('serve un permesso', [{ richiesta: 'R-9', cosa: 'campo richiesta' }]);
  } else if (scenario === 'permesso-senza-id') {
    waitFor('serve un permesso', [{ cosa: 'senza id' }]);
  } else if (scenario === 'fine-in-attesa') {
    waitFor('serve un permesso', [{ id: 'R-1', cosa: 'tardi' }]);
    setTimeout(() => end(3, 'bloccato', 'tetto di tempo'), 200);
  } else if (scenario !== 'lavoro-lungo') {
    waitFor('Ho finito.');
  }
};

const onCommand = (command) => {
  event('ricevuto', { comando: command });
  switch (command.comando) {
    case 'avvia':
      return onStart(command);
    case 'messaggio':
      event('risposta_modello', { passo: 2, testo: `Letto: ${command.testo}` });
      return waitFor('Ho letto il messaggio.');
    case 'rispondi':
      if (scenario === 'permesso-rifiutato') {
        scenario = 'permesso';
        return write({ tipo: 'rifiutato', comando: 'rispondi', motivo: 'momento sbagliato' });
      }
      if (scenario === 'due-permessi' && command.richiesta === 'R-1') {
        return waitFor('ne resta uno', [{ id: 'R-2', cosa: 'secondo' }]);
      }
      return command.decisione === 'approva' ? end(0, 'finito_verificato', 'Approvato e verificato.') : end(1, 'fallito', 'Permesso negato.');
    case 'chiudi':
      if (scenario === 'cancello-rosso') {
        scenario = 'cancello-rosso-ripetuto';
        event('cancello_di_uscita', { superato: false });
        return write({ tipo: 'in_attesa', motivo: 'test rosso', richieste: [], rapporto: { testo: 'Test falliti: 1' } });
      }
      event('cancello_di_uscita', { superato: true });
      return end(0, 'finito_verificato', 'Rapporto del compito\nEsito: chiuso');
    case 'ferma':
      return end(1, 'fallito', `Fermato: ${command.motivo ?? ''}`);
    default:
      return write({ tipo: 'rifiutato', comando: command.comando, motivo: 'comando sconosciuto' });
  }
};

const version = process.env.FAKE_ENGINE_VERSION ? Number(process.env.FAKE_ENGINE_VERSION) : 1;
write({ tipo: 'pronto', versione: version });
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => onCommand(JSON.parse(line)));
// INGRESSO.md: when stdin closes, the engine stops the task by itself; waiting for the owner means code 4.
lines.on('close', () => {
  write({ tipo: 'fine', verdetto: 'serve_decisione', codice: 4, rapporto: { testo: 'chiamante scollegato' } });
  exit(4);
});
