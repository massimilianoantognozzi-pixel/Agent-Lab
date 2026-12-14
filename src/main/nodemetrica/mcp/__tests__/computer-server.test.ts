import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';

import { ancestorChain, createComputerServer, readDriverFolder } from '../computer-server';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const notepad = { pid: 4242, window_id: 7, app_name: 'prova.exe', title: 'Prova NodeMetrica' };

/** A fake Cua Driver: records every call and answers like the real one does for one window. */
const fakeDriver = () => {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let windows = [notepad, { pid: 99, window_id: 1, app_name: 'altro.exe', title: 'Altro' }];
  let opened = 0;
  let closed = 0;
  const driver: { callTool: unknown; close: () => Promise<void>; onclose?: () => void } = {
    callTool: async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
      calls.push({ name, args: args ?? {} });
      if (name === 'list_windows') {
        return { content: [], structuredContent: { windows: windows.filter((w) => !args?.pid || w.pid === args.pid) } };
      }
      if (name === 'get_window_state') {
        return {
          content: [{ type: 'text', text: '- [0] Edit' }],
          structuredContent: { pid: notepad.pid, window_id: notepad.window_id, snapshot_id: 's1' },
        };
      }
      return { content: [], structuredContent: { effect: 'confirmed' } };
    },
    close: async () => void closed++,
  };
  return {
    calls,
    open: async () => (opened++, driver),
    closeWindow: () => (windows = []),
    crash: () => driver.onclose?.(),
    counts: () => ({ opened, closed }),
  };
};

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => cleanup?.());

const connect = async (driver = fakeDriver(), excluded?: Set<number>) => {
  const { server, close } = createComputerServer(driver.open as never, excluded);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'prova', version: '1' });
  await client.connect(clientSide);
  cleanup = async () => {
    await client.close();
    await close();
  };
  const listed = async () => (await client.listTools()).tools.map((tool) => tool.name).sort();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    return { error: !!result.isError, text };
  };
  return { call, driver, close, listed };
};

const share = { pid: notepad.pid, window_id: notepad.window_id, app: notepad.app_name, titolo: notepad.title, primo_piano: false };

describe('Computer Use MCP server', () => {
  it('offers five tools', async () => {
    const { call, listed } = await connect();
    expect(await listed()).toEqual(['agisci', 'condividi_finestra', 'elenca_finestre', 'osserva', 'termina_condivisione']);
    expect((await call('elenca_finestre', { cerca: 'prova' })).text).toContain('"titolo":"Prova NodeMetrica"');
    expect((await call('elenca_finestre', { cerca: 'nessuna così' })).text).toBe('Nessuna finestra corrispondente.');
  });

  it('acts only on a shared and freshly observed window', async () => {
    const { call, driver } = await connect();
    expect(await call('agisci', { gesto: { action: 'key', key: 'a' } })).toMatchObject({
      error: true,
      text: expect.stringMatching(/Nessuna finestra condivisa/),
    });
    expect(await call('condividi_finestra', { ...share, titolo: 'Altro titolo' })).toMatchObject({ error: true });
    expect(await call('condividi_finestra', share)).toMatchObject({ error: false, text: expect.stringMatching(/Finestra condivisa/) });
    expect(await call('agisci', { gesto: { action: 'key', key: 'a' } })).toMatchObject({ error: true, text: expect.stringMatching(/Osserva/) });
    expect(await call('osserva')).toMatchObject({ error: false, text: '- [0] Edit' });
    expect(await call('agisci', { gesto: { action: 'set_value', element: 0, text: 'ciao' } })).toMatchObject({
      error: false,
      text: expect.stringMatching(/Azione inviata/),
    });
    expect(driver.calls.at(-1)).toEqual({
      name: 'set_value',
      args: { pid: notepad.pid, window_id: notepad.window_id, element_token: 's1:0', value: 'ciao', delivery_mode: 'background' },
    });
    // The observation is used once: the next action needs a new one.
    expect(await call('agisci', { gesto: { action: 'key', key: 'a' } })).toMatchObject({ error: true, text: expect.stringMatching(/Osserva/) });
  });

  it('refuses the foreground when the owner did not allow it', async () => {
    const { call } = await connect();
    await call('condividi_finestra', share);
    await call('osserva');
    expect(await call('agisci', { gesto: { action: 'key', key: 'a' }, primo_piano: true })).toMatchObject({
      error: true,
      text: expect.stringMatching(/primo piano/),
    });
  });

  it('forgets the window when it closes or sharing ends', async () => {
    const driver = fakeDriver();
    const { call } = await connect(driver);
    await call('condividi_finestra', share);
    driver.closeWindow();
    expect(await call('osserva')).toMatchObject({ error: true, text: expect.stringMatching(/chiusa/) });
    expect(await call('osserva')).toMatchObject({ error: true, text: expect.stringMatching(/Nessuna finestra condivisa/) });
    expect(await call('termina_condivisione')).toMatchObject({ error: false });
  });

  it('never offers or shares the windows of Agent-Lab and the engine', async () => {
    const { call } = await connect(fakeDriver(), new Set([notepad.pid]));
    expect((await call('elenca_finestre', { cerca: '' })).text).not.toContain('Prova NodeMetrica');
    expect(await call('condividi_finestra', share)).toMatchObject({ error: true });
  });

  it('allows the foreground when the owner allowed it at sharing time', async () => {
    const { call, driver } = await connect();
    await call('condividi_finestra', { ...share, primo_piano: true });
    await call('osserva');
    expect(await call('agisci', { gesto: { action: 'key', key: 'a' }, primo_piano: true })).toMatchObject({ error: false });
    expect(driver.calls.at(-1)?.args).toMatchObject({ delivery_mode: 'foreground', key: 'a' });
  });

  it('refuses pixel coordinates without a screenshot of the window', async () => {
    const { call } = await connect();
    await call('condividi_finestra', share);
    await call('osserva');
    expect(await call('agisci', { gesto: { action: 'click', target: { x: 5, y: 5 } } })).toMatchObject({
      error: true,
      text: expect.stringMatching(/coordinate/),
    });
  });

  it('opens the driver again after it dies, forgetting the shared window', async () => {
    const driver = fakeDriver();
    const { call } = await connect(driver);
    await call('condividi_finestra', share);
    driver.crash();
    expect(await call('osserva')).toMatchObject({ error: true, text: expect.stringMatching(/Nessuna finestra condivisa/) });
    await call('elenca_finestre', { cerca: '' });
    expect(driver.counts().opened).toBe(2);
  });

  it('a sharing still in progress does not survive termina_condivisione', async () => {
    const driver = fakeDriver();
    const slow = {
      ...driver,
      open: async () => {
        const real = await driver.open();
        const callTool = real.callTool as (request: { name: string; arguments?: Record<string, unknown> }) => Promise<unknown>;
        return {
          ...real,
          callTool: async (request: { name: string; arguments?: Record<string, unknown> }) => (
            await new Promise((resolve) => setTimeout(resolve, 50)),
            callTool(request)
          ),
        };
      },
    };
    const { call } = await connect(slow);
    const sharing = call('condividi_finestra', share);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await call('termina_condivisione')).toMatchObject({ error: false });
    expect(await sharing).toMatchObject({ error: true, text: expect.stringMatching(/terminata nel frattempo/) });
    expect(await call('osserva')).toMatchObject({ error: true, text: expect.stringMatching(/Nessuna finestra condivisa/) });
  });

  it('a driver that fails during a call gives a tool error, not a crash', async () => {
    const driver = fakeDriver();
    const broken = {
      ...driver,
      open: async () => ({
        ...(await driver.open()),
        callTool: async () => {
          throw new Error('Connection closed');
        },
      }),
    };
    const { call } = await connect(broken);
    expect(await call('elenca_finestre', { cerca: '' })).toEqual({ error: true, text: 'Connection closed' });
  });

  it('opens the driver once and closes it with the server', async () => {
    const driver = fakeDriver();
    const { call, close } = await connect(driver);
    await call('elenca_finestre', { cerca: '' });
    await call('elenca_finestre', { cerca: '' });
    await close();
    expect(driver.counts()).toEqual({ opened: 1, closed: 1 });
  });

  it('turns a driver failure into a tool error and retries the opening next time', async () => {
    let attempts = 0;
    const driver = fakeDriver();
    const flaky = async () => {
      if (!attempts++) {
        throw new Error('download non riuscito');
      }
      return driver.open();
    };
    const { call } = await connect({ ...driver, open: flaky });
    expect(await call('elenca_finestre', { cerca: '' })).toMatchObject({ error: true, text: 'download non riuscito' });
    expect(await call('elenca_finestre', { cerca: '' })).toMatchObject({ error: false });
  });
});

describe('ancestorChain', () => {
  const tree = (...rows: [number, number, string][]) => new Map(rows.map(([pid, parent, name]) => [pid, { parent, name }]));
  it('follows the parents up to the Windows shell, without it, and survives a loop', () => {
    const processes = tree([10, 20, 'node.exe'], [20, 30, 'node.exe'], [30, 40, 'Agent-Lab.exe'], [40, 50, 'explorer.exe'], [50, 1, 'winlogon.exe']);
    expect([...ancestorChain(10, processes)]).toEqual([10, 20, 30]);
    expect([...ancestorChain(10, tree([10, 20, 'node.exe'], [20, 10, 'node.exe']))]).toEqual([10, 20]);
  });
  it('refuses to start when it cannot see its own parent (fail closed)', () => {
    expect(() => ancestorChain(10, new Map())).toThrow(/non parte/);
  });
});

describe('readDriverFolder', () => {
  it('wants exactly --driver and an absolute folder', () => {
    expect(readDriverFolder(['--driver', 'E:/programmi/cua'])).toBe('E:/programmi/cua');
    expect(() => readDriverFolder([])).toThrow(/--driver/);
    expect(() => readDriverFolder(['--driver', 'relativa'])).toThrow(/--driver/);
  });
});
