import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import path from 'path';

import { commands, EngineCommand, EngineMessage, formatCommand, parseEngineLine } from './protocol';

import logger from '@/logger';

export interface EngineProcessOptions {
  /** Folder of the NodeMetrica engine repository. */
  engineDir: string;
  /** Node 24+ executable used to run the engine (never Electron's own Node). */
  nodePath: string;
  env?: NodeJS.ProcessEnv;
}

export interface EngineProcessHandlers {
  onMessage: (message: EngineMessage) => void;
  onInvalidLine: (line: string) => void;
  onStderr: (text: string) => void;
  /** Called once, after stdout has been fully read. */
  onExit: (code: number | null, error?: Error) => void;
}

export const ENGINE_ENTRY = path.join('src', 'ingresso', 'motore.ts');
// A clean stop writes the last checkpoint and the report: give it time before killing.
const KILL_AFTER_MS = 60_000;

/** One engine process = one task (INGRESSO.md). Speaks JSON lines; knows nothing of Agent-Lab. */
export class EngineProcess {
  private child?: ChildProcessWithoutNullStreams;
  private buffer = '';
  private exited = false;
  private killTimer?: NodeJS.Timeout;

  constructor(
    private readonly options: EngineProcessOptions,
    private readonly handlers: EngineProcessHandlers,
  ) {}

  start(): void {
    const child = spawn(this.options.nodePath, [ENGINE_ENTRY], {
      cwd: this.options.engineDir,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.readChunk(chunk));
    child.stderr.on('data', (chunk: string) => this.guarded(() => this.handlers.onStderr(chunk)));
    child.stdin.on('error', () => undefined); // a closed pipe is reported by 'close'
    // Without a pid the process never started; a later error (for example a failed kill) is only reported.
    child.on('error', (error) =>
      child.pid === undefined ? this.finish(null, error) : this.guarded(() => this.handlers.onStderr(`errore del processo: ${error.message}`)),
    );
    child.on('close', (code) => this.finish(code));
  }

  isAlive(): boolean {
    return !!this.child && !this.exited;
  }

  send(command: EngineCommand): boolean {
    if (!this.child || this.exited || !this.child.stdin.writable) {
      return false;
    }
    this.child.stdin.write(formatCommand(command));
    return true;
  }

  /** Asks for a clean stop (`ferma`); kills the process if it does not leave within `graceMs`. */
  stop(motivo?: string, graceMs = KILL_AFTER_MS): void {
    if (!this.isAlive()) {
      return;
    }
    this.send(commands.halt(motivo));
    this.killTimer ??= setTimeout(() => this.kill(), graceMs);
  }

  /** Closing stdin makes the engine stop the task cleanly by itself (INGRESSO.md, «Se il programma chiamante se ne va»). */
  disconnect(): void {
    if (this.isAlive()) {
      this.child?.stdin.end();
      this.killTimer ??= setTimeout(() => this.kill(), KILL_AFTER_MS);
    }
  }

  /** On Windows the whole tree goes: MCP servers and commands started by the engine must not outlive it. */
  kill(): void {
    const pid = this.child?.pid;
    if (!this.isAlive() || pid === undefined) {
      return;
    }
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (error) => error && this.child?.kill());
    } else {
      this.child?.kill();
    }
  }

  private readChunk(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) {
        this.dispatch(line);
      }
    }
  }

  private dispatch(line: string): void {
    this.guarded(() => {
      const message = parseEngineLine(line);
      if (message) {
        this.handlers.onMessage(message);
      } else {
        this.handlers.onInvalidLine(line);
      }
    });
  }

  // A failure in Agent-Lab while handling the engine must not bring down the main process: it is logged and ignored.
  private guarded(action: () => void): void {
    try {
      action();
    } catch (error) {
      logger.error('NodeMetrica: errore nel gestire il motore', { error });
    }
  }

  private finish(code: number | null, error?: Error): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    if (this.killTimer) {
      clearTimeout(this.killTimer);
    }
    if (this.buffer.trim()) {
      this.dispatch(this.buffer);
      this.buffer = '';
    }
    this.guarded(() => this.handlers.onExit(code, error));
  }
}
