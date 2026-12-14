import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/** Bundled servers live in out/nodemetrica-mcp; Agent-Lab's resources (office recipe) are two levels up. */
export const pointToAgentLabResources = (bundleDir: string) => {
  process.env.AIDER_DESK_RESOURCES_DIR ||= path.resolve(bundleDir, '..', '..', 'resources');
};

export const textResult = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
});

/** A failure goes back to the model as a tool error, never as a crash of the server. */
export const failure = (error: unknown): CallToolResult => ({
  content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  isError: true,
});

/**
 * Work in progress of one server. When the engine goes away every handler is cancelled and given time to
 * clean up (stop a generator, remove a container or a temporary folder) before the process exits.
 */
export class ServerLifetime {
  private readonly stopping = new AbortController();
  private readonly running = new Set<Promise<unknown>>();

  /** Wraps a tool handler: its signal also fires when the server shuts down. */
  track<T, R>(handler: (input: T, signal: AbortSignal) => Promise<R>) {
    return (input: T, extra: { signal: AbortSignal }): Promise<R> => {
      const work = handler(input, AbortSignal.any([extra.signal, this.stopping.signal]));
      this.running.add(work);
      void work.then(
        () => this.running.delete(work),
        () => this.running.delete(work),
      );
      return work;
    };
  }

  async shutdown(graceMs: number): Promise<void> {
    this.stopping.abort(new Error('Il motore ha chiuso il server.'));
    await Promise.race([Promise.allSettled([...this.running]), delay(graceMs, undefined, { ref: false })]);
  }
}

const shutdownGraceMs = 30_000;

export const startStdioServer = async (server: McpServer, lifetime: ServerLifetime, onClose?: () => Promise<void>) => {
  const transport = new StdioServerTransport();
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      await lifetime.shutdown(shutdownGraceMs);
      await onClose?.().catch(() => undefined);
      process.exit(0);
    })());
  // The engine closes stdin when the task ends: cancel the work in progress, clean up, then leave.
  process.stdin.once('end', () => void close());
  // An engine that also closed our output must not crash us before the cleanup.
  process.stdout.on('error', () => void close());
  transport.onclose = () => void close();
  await server.connect(transport);
};
