import { NodeMetricaConfig } from './config';
import { EngineProcess, EngineProcessHandlers } from './engine-process';
import { CommandName, commands, EngineCommand, EngineMessage, EngineRequest, PROTOCOL_VERSION } from './protocol';
import { fenced, finalSummary, reportText, requestQuestion, viewsForEvent, waitingQuestion } from './presenter';
import { visible } from './visible-text';

export type OwnerAnswer = { answer: 'y' | 'n'; userInput?: string };

export type SessionOutcome = 'done' | 'review' | 'needs-decision' | 'stopped' | 'error';

/** What the session needs from the Agent-Lab task. Implemented by Task, faked in tests. */
export interface NodeMetricaPort {
  showResponse(text: string): void;
  showEvent(name: string, data: unknown): void;
  /** Same `id` = same chat item: the call first, then its result. */
  showTool(id: string, name: string, args: unknown, response: string | undefined, finished: boolean): void;
  log(level: 'info' | 'warning' | 'error', text: string): void;
  /** Asks the owner directly: never answered by stored answers or extensions. */
  askOwner(key: string, text: string): Promise<OwnerAnswer>;
  cancelOwnerQuestion(): void;
  taskStarted(): void;
  /**
   * The engine works again, or waits for the owner. `acceptsMessage` is true only when a typed message can go to it
   * (no permission pending): queued prompts are sent then, never as the answer to a permission.
   */
  workingChanged(working: boolean, acceptsMessage: boolean): void;
  taskEnded(outcome: SessionOutcome): void;
  debug(text: string): void;
}

export type ProcessFactory = (
  config: NodeMetricaConfig,
  handlers: EngineProcessHandlers,
) => Pick<EngineProcess, 'start' | 'send' | 'stop' | 'disconnect' | 'isAlive'>;

const defaultFactory: ProcessFactory = (config, handlers) => new EngineProcess({ engineDir: config.engineDir, nodePath: config.nodePath }, handlers);

type Status = 'idle' | 'starting' | 'working' | 'waiting' | 'closing' | 'stopping' | 'finished';

type Waiting = { motivo?: string; requests: EngineRequest[] };

const OUTCOME_BY_CODE: Record<number, SessionOutcome> = {
  0: 'done',
  1: 'stopped',
  2: 'error',
  3: 'stopped',
  4: 'needs-decision',
  5: 'review',
  6: 'review',
  7: 'error',
};

const requestId = (request: EngineRequest): string | undefined => {
  const id = request.id ?? request.richiesta;
  return typeof id === 'string' && id.trim() ? id : undefined;
};

/**
 * One NodeMetrica task inside an Agent-Lab task. Speaks only the protocol of INGRESSO.md.
 * `run` resolves when the engine waits for the owner or the task is over.
 */
export class NodeMetricaSession {
  private status: Status = 'idle';
  private engine?: ReturnType<ProcessFactory>;
  private turnDone?: () => void;
  private finalSeen = false;
  private disposed = false;
  /** Grows whenever an open question must not act any more (new wait, stop, end). */
  private questionToken = 0;
  private lastWaiting: Waiting = { requests: [] };
  private lastCommand?: CommandName;

  constructor(
    private readonly config: NodeMetricaConfig,
    private readonly folder: string,
    private readonly port: NodeMetricaPort,
    private readonly createProcess: ProcessFactory = defaultFactory,
  ) {}

  /** True while the engine works for us (the owner cannot type a new message to it). */
  isWorking(): boolean {
    return this.status === 'starting' || this.status === 'working' || this.status === 'closing' || this.status === 'stopping';
  }

  isOpen(): boolean {
    return this.status !== 'idle' && this.status !== 'finished';
  }

  /** First prompt starts the engine task; later prompts, while the engine waits, become `messaggio`. */
  run(prompt: string): Promise<void> {
    if (this.status === 'idle') {
      return this.turn(() => this.start(prompt));
    }
    if (this.status === 'waiting') {
      this.cancelQuestions();
      return this.turn(() => this.send(commands.say(prompt), 'working'));
    }
    this.port.log('warning', 'Il motore NodeMetrica sta lavorando: aspetta che finisca o fermalo.');
    return Promise.resolve();
  }

  /** Interruption from the interface: clean stop with the report (`ferma`); killed if it takes longer than `graceMs`. */
  stop(graceMs?: number): void {
    this.cancelQuestions();
    if (this.engine?.isAlive() && this.status !== 'stopping') {
      this.status = 'stopping';
      this.lastCommand = 'ferma';
      this.engine.stop('interrotto dal proprietario in Agent-Lab', graceMs);
    }
  }

  /** Agent-Lab closes the task: closing stdin makes the engine stop by itself; nothing reaches the task any more. */
  dispose(): void {
    this.cancelQuestions();
    this.disposed = true;
    this.engine?.disconnect();
    this.endTurn();
  }

  private cancelQuestions(): void {
    this.questionToken++;
    this.port.cancelOwnerQuestion();
  }

  private turn(action: () => void): Promise<void> {
    return new Promise<void>((resolve) => {
      this.turnDone = resolve;
      action();
    });
  }

  private endTurn(): void {
    const done = this.turnDone;
    this.turnDone = undefined;
    done?.();
  }

  private start(prompt: string): void {
    this.status = 'starting';
    this.port.taskStarted();
    const command = commands.start({
      task: prompt,
      folder: this.folder,
      model: this.config.model,
      servers: this.config.mcp,
      script: this.config.copione,
    });
    this.engine = this.createProcess(this.config, {
      onMessage: (message) => !this.disposed && this.onMessage(message, command),
      onInvalidLine: (line) => this.port.debug(`NodeMetrica: riga non del protocollo: ${line.slice(0, 500)}`),
      onStderr: (text) => this.port.debug(`NodeMetrica stderr: ${text.slice(0, 2000)}`),
      onExit: (code, error) => this.onExit(code, error),
    });
    this.engine.start();
  }

  /** Sends a command; when the engine resumes, the owner sees it working again. */
  private send(command: EngineCommand, next: Status): void {
    if (this.engine?.send(command)) {
      this.lastCommand = command.comando;
      this.status = next;
      this.port.workingChanged(true, false);
    } else {
      this.endTurn();
    }
  }

  private onMessage(message: EngineMessage, startCommand: EngineCommand): void {
    switch (message.tipo) {
      case 'pronto':
        if (message.versione !== PROTOCOL_VERSION) {
          this.port.log('error', `Il motore parla la versione ${message.versione} del protocollo, Agent-Lab la ${PROTOCOL_VERSION}.`);
          this.engine?.disconnect();
          return;
        }
        this.engine?.send(startCommand);
        this.lastCommand = 'avvia';
        this.status = 'working';
        return;
      case 'evento':
        this.showEvent(message.evento);
        return;
      case 'in_attesa':
        this.onWaiting({ motivo: message.motivo, requests: message.richieste ?? [] }, reportText(message.rapporto));
        return;
      case 'rifiutato':
        this.onRefused(message.comando, message.motivo);
        return;
      case 'errore_avvio':
        this.finalSeen = true;
        this.cancelQuestions();
        this.port.log('error', `Il compito NodeMetrica non è partito: ${visible(message.messaggio ?? '')} (codice ${message.codice}).`);
        return;
      case 'fine':
        this.finalSeen = true;
        this.cancelQuestions();
        this.port.showResponse(finalSummary(message.codice, message.rapporto));
        return;
    }
  }

  private showEvent(event: Extract<EngineMessage, { tipo: 'evento' }>['evento']): void {
    for (const view of viewsForEvent(event)) {
      if (view.kind === 'response') {
        this.port.showResponse(view.text);
      } else if (view.kind === 'event') {
        this.port.showEvent(view.name, view.data);
      } else if (view.kind === 'tool') {
        this.port.showTool(view.id, view.name, view.args, view.response, view.finished);
      }
    }
  }

  // INGRESSO.md: after `rifiutato` the task goes on. A refused answer leaves the engine waiting: ask again.
  private onRefused(command: string | undefined, motivo: string | undefined): void {
    this.port.log('warning', `Il motore ha rifiutato il comando ${visible(command ?? '?')}: ${visible(motivo ?? '')}`);
    const answerRefused = command === this.lastCommand && (command === 'rispondi' || command === 'messaggio' || command === 'chiudi');
    if (answerRefused && (this.status === 'working' || this.status === 'closing')) {
      this.onWaiting(this.lastWaiting, undefined);
    }
  }

  private onWaiting(waiting: Waiting, refusedCloseReport: string | undefined): void {
    if (this.status === 'stopping') {
      return;
    }
    this.status = 'waiting';
    this.lastWaiting = waiting;
    this.cancelQuestions();
    if (refusedCloseReport) {
      this.port.showResponse(`**Il controllo finale non è passato: il compito resta aperto.**\n\n${fenced(refusedCloseReport)}`);
    }
    this.port.workingChanged(false, waiting.requests.length === 0);
    this.endTurn();
    const token = this.questionToken;
    const ask = waiting.requests.length > 0 ? this.askRequest(waiting.requests[0], token) : this.askToClose(waiting.motivo, token);
    ask.catch((error) => this.port.log('error', `NodeMetrica: domanda non riuscita (${error instanceof Error ? error.message : String(error)}).`));
  }

  // One request at a time: after `rispondi` the task resumes (INGRESSO.md); the next `in_attesa` lists what is left.
  private async askRequest(request: EngineRequest, token: number): Promise<void> {
    const id = requestId(request);
    if (!id) {
      this.port.log('error', 'Il motore ha mandato una richiesta senza identificativo: non si può rispondere. Ferma il compito.');
      return;
    }
    const { answer, userInput } = await this.port.askOwner(`nodemetrica:${id}`, requestQuestion(id, request));
    if (token !== this.questionToken || this.status !== 'waiting') {
      return;
    }
    const nota = userInput?.trim() || undefined;
    if (nota) {
      this.port.log('info', `Hai negato il permesso ${visible(id)} con la nota: ${visible(nota)}`);
    }
    this.send(commands.decide(id, answer === 'y', nota), 'working');
  }

  private async askToClose(motivo: string | undefined, token: number): Promise<void> {
    const { answer, userInput } = await this.port.askOwner('nodemetrica:chiudi', waitingQuestion(motivo));
    if (token !== this.questionToken || this.status !== 'waiting') {
      return;
    }
    if (answer === 'y') {
      this.send(commands.close(), 'closing');
    } else if (userInput?.trim()) {
      this.send(commands.say(userInput), 'working');
    }
  }

  private onExit(code: number | null, error?: Error): void {
    this.status = 'finished';
    this.cancelQuestions();
    if (this.disposed) {
      return;
    }
    if (error) {
      this.port.log('error', `Il motore NodeMetrica non è partito: ${error.message}`);
    } else if (!this.finalSeen) {
      this.port.showResponse(finalSummary(code, undefined));
    }
    this.port.workingChanged(false, true);
    this.port.taskEnded(error || code === null ? 'error' : (OUTCOME_BY_CODE[code] ?? 'error'));
    this.endTurn();
  }
}
