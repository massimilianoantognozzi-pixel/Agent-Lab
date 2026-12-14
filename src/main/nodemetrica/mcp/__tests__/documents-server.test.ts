import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('fs');
vi.unmock('fs/promises');
vi.unmock('node:fs/promises');
vi.unmock('path');

const generate = vi.hoisted(() => vi.fn());
vi.mock('@/agent/tools/project-documents', async (original) => ({
  ...(await original<typeof import('@/agent/tools/project-documents')>()),
  generateProjectDocuments: generate,
}));

import { createDocumentsServer } from '../documents-server';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

let base: string;
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'agent-lab-docs-'));
  mkdirSync(path.join(base, 'progetti', 'prova'), { recursive: true });
  mkdirSync(path.join(base, 'fuori'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const request = { outputDirectory: 'consegne/v1', formats: ['pdf'], document: { title: 'Prova', paragraphs: ['Testo'] } };

const call = async (args: Record<string, unknown>) => {
  const server = createDocumentsServer([path.join(base, 'progetti')]);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'prova', version: '1' });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({ name: 'crea_documenti', arguments: args })) as CallToolResult;
    return { error: !!result.isError, text: result.content.map((part) => (part.type === 'text' ? part.text : '')).join('') };
  } finally {
    await client.close();
  }
};

describe('documents MCP server', () => {
  it('creates documents in a project inside the roots, with the verified report', async () => {
    generate.mockResolvedValueOnce({
      status: 'verified',
      output: 'consegne/v1',
      files: ['document.pdf'],
      pages: 1,
      checks: ['PDF riaperto'],
      previews: ['page-001.png'],
    });
    const result = await call({ progetto: path.join(base, 'progetti', 'prova'), ...request });
    expect(result.error).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({ stato: 'verified', cartella: 'consegne/v1', file: ['document.pdf'], ricevuta: 'consegne/v1/receipt.json' });
    const [project, parsed] = generate.mock.calls[0];
    expect(path.basename(project)).toBe('prova');
    expect(parsed).toEqual(request);
  });

  it('refuses a project outside the roots without creating anything', async () => {
    generate.mockClear();
    const result = await call({ progetto: path.join(base, 'fuori'), ...request });
    expect(result).toMatchObject({ error: true, text: expect.stringMatching(/fuori dalle cartelle/) });
    expect(generate).not.toHaveBeenCalled();
  });

  it('returns a generation failure to the model as a tool error', async () => {
    generate.mockRejectedValueOnce(new Error('La cartella esiste già.'));
    expect(await call({ progetto: path.join(base, 'progetti', 'prova'), ...request })).toEqual({ error: true, text: 'La cartella esiste già.' });
  });

  it('refuses a request the document schema does not accept', async () => {
    generate.mockClear();
    const result = await call({ progetto: path.join(base, 'progetti', 'prova'), ...request, formats: ['exe'] });
    expect(result.error).toBe(true);
    expect(generate).not.toHaveBeenCalled();
  });
});
