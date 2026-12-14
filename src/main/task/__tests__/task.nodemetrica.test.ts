/**
 * NodeMetrica mode inside Task: the engine's questions are answered only by the owner.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('fs/promises', () => ({
  default: {
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue('{}'),
    stat: vi.fn().mockRejectedValue(new Error('File not found')),
    readdir: vi.fn().mockResolvedValue([]),
    rm: vi.fn().mockResolvedValue(undefined),
  },
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn().mockResolvedValue('{}'),
  stat: vi.fn().mockRejectedValue(new Error('File not found')),
  readdir: vi.fn().mockResolvedValue([]),
  rm: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/utils', () => ({
  fileExists: vi.fn().mockResolvedValue(false),
  filterIgnoredFiles: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/constants', () => ({
  PROBE_BINARY_PATH: '/probe',
  AIDER_DESK_TASKS_DIR: '.aider-desk/tasks',
  AIDER_DESK_DIR: '.aider-desk',
  AIDER_DESK_TODOS_FILE: 'todos.json',
  AIDER_DESK_RULES_DIR: 'rules',
  AIDER_DESK_PROJECT_RULES_DIR: '.aider-desk/rules',
  AIDER_DESK_GLOBAL_RULES_DIR: '/home/.aider-desk/rules',
  AIDER_DESK_COMMANDS_DIR: '.aider-desk/commands',
  AIDER_DESK_PROMPTS_DIR: '.aider-desk/prompts',
  AIDER_DESK_BUILTIN_PROMPTS_DIR: '/resources/prompts',
  AIDER_DESK_GLOBAL_PROMPTS_DIR: '/home/.aider-desk/prompts',
  AIDER_DESK_AGENTS_DIR: '.aider-desk/agents',
  AIDER_DESK_TMP_DIR: '.aider-desk/tmp',
  AIDER_DESK_WATCH_FILES_LOCK: '.aider-desk/watch-files.lock',
  WORKTREE_BRANCH_PREFIX: 'aider-desk/task/',
  AIDER_DESK_MEMORY_FILE: '/data/memory.db',
  LOGS_DIR: '/logs',
}));

vi.mock('@/agent', () => ({
  Agent: class {
    run = vi.fn();
    dispose = vi.fn();
    isRunning = vi.fn(() => false);
    interrupt = vi.fn();
  },
  McpManager: class {},
  AgentProfileManager: class {},
}));

vi.mock('@/task/aider-manager', () => ({
  AiderManager: class {
    start = vi.fn();
    stop = vi.fn();
    dispose = vi.fn();
  },
}));

vi.mock('@/prompts', () => ({
  PromptsManager: class {},
}));

vi.mock('@/data-manager', () => ({
  DataManager: class {},
}));

vi.mock('@/telemetry', () => ({
  TelemetryManager: class {},
}));

vi.mock('@/models', () => ({
  ModelManager: class {},
}));

vi.mock('@/events', () => ({
  EventManager: class {
    sendTaskUpdated = vi.fn();
    sendTaskCreated = vi.fn();
    sendTaskDeleted = vi.fn();
  },
}));

vi.mock('@/memory/memory-manager', () => ({
  MemoryManager: class {},
}));

vi.mock('@/git', () => ({
  GitManager: class {},
  GitError: class GitError extends Error {},
}));

vi.mock('@/custom-commands', () => ({
  CustomCommandManager: class {
    getCommand = vi.fn();
    processCommandTemplate = vi.fn();
  },
}));

vi.mock('@/store', () => ({
  Store: class {},
}));

vi.mock('uuid', () => ({
  v4: vi.fn(() => `test-uuid-${Math.random()}`),
}));

import { Task } from '../task';
import { TaskContextImpl } from '../../extensions/task-context';

const createTask = (): any => {
  const task: any = new Task(
    { baseDir: '/test/project', addToInputHistory: vi.fn() } as any,
    'test-task-id',
    { getSettings: vi.fn(() => ({ language: 'it' })) } as any,
    {} as any,
    {} as any,
    {} as any,
    { getProfile: vi.fn(() => null) } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    { isInitialized: vi.fn(() => false) } as any,
    {} as any,
  );
  task.eventManager.sendAskQuestion = vi.fn();
  task.eventManager.sendQuestionAnswered = vi.fn();
  task.extensionManager.dispatchEvent = vi.fn(async (_name: string, payload: any) => ({ ...payload }));
  vi.spyOn(task, 'notifyIfEnabled').mockImplementation(() => undefined);
  return task;
};

describe('Task - NodeMetrica questions belong to the owner', () => {
  it('accepts only an explicit yes, never remembers the answer and skips the extensions', async () => {
    const task = createTask();
    const asked = task.askOwner('nodemetrica:R-1', 'permesso?');
    await vi.waitFor(() => expect(task.isAwaitingOwnerAnswer()).toBe(true));

    await task.answerQuestion('a');

    await expect(asked).resolves.toEqual({ answer: 'n', userInput: undefined });
    expect(task.storedQuestionAnswers.size).toBe(0);
    expect(task.extensionManager.dispatchEvent).not.toHaveBeenCalled();

    const second = task.askOwner('nodemetrica:R-2', 'permesso?');
    await vi.waitFor(() => expect(task.isAwaitingOwnerAnswer()).toBe(true));
    await task.answerQuestion('y');
    await expect(second).resolves.toEqual({ answer: 'y', userInput: undefined });
  });

  it('does not let an extension answer the engine', async () => {
    const task = createTask();
    const asked = task.askOwner('nodemetrica:R-1', 'permesso?');
    await vi.waitFor(() => expect(task.isAwaitingOwnerAnswer()).toBe(true));

    await expect(new TaskContextImpl(task).answerQuestion('y')).resolves.toBe(false);
    expect(task.isAwaitingOwnerAnswer()).toBe(true);

    task.cancelOwnerQuestion();
    await expect(asked).resolves.toEqual({ answer: 'n', userInput: undefined });
    expect(task.isAwaitingOwnerAnswer()).toBe(false);
  });

  it('waits for another open question, whose yes never answers the engine', async () => {
    const task = createTask();
    const other = { baseDir: '/test/project', taskId: 'test-task-id', text: 'altra domanda', defaultAnswer: 'n' };
    const otherAnswer = task.askQuestion(other);
    await vi.waitFor(() => expect(task.currentQuestion).toBe(other));

    const engine = task.askOwner('nodemetrica:R-1', 'permesso?');
    await task.answerQuestion('y');
    await expect(otherAnswer).resolves.toEqual(['y', undefined]);

    await vi.waitFor(() => expect(task.isAwaitingOwnerAnswer()).toBe(true));
    await task.answerQuestion('n');
    await expect(engine).resolves.toEqual({ answer: 'n', userInput: undefined });
  });

  it('never asks a question that was cancelled while it waited', async () => {
    const task = createTask();
    const other = { baseDir: '/test/project', taskId: 'test-task-id', text: 'altra domanda', defaultAnswer: 'n' };
    void task.askQuestion(other);
    await vi.waitFor(() => expect(task.currentQuestion).toBe(other));

    const engine = task.askOwner('nodemetrica:R-1', 'permesso?');
    task.cancelOwnerQuestion();
    await task.answerQuestion('y');

    await expect(engine).resolves.toEqual({ answer: 'n' });
    expect(task.currentQuestion).toBeNull();
  });

  it('routes the stop button to the engine only in NodeMetrica mode or while the engine works', async () => {
    const task = createTask();
    const stop = vi.fn();
    task.nodeMetrica = { isOpen: () => true, isWorking: () => false, stop };
    vi.spyOn(task, 'getCurrentMode').mockReturnValue('nodemetrica');
    await task.interruptResponse();
    expect(stop).toHaveBeenCalledTimes(1);

    vi.spyOn(task, 'getCurrentMode').mockReturnValue('agent');
    vi.spyOn(task, 'governedContinuation').mockReturnValue(undefined);
    await task.interruptResponse().catch(() => undefined);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('keeps an agent question parked behind the engine apart from the engine answer', async () => {
    const task = createTask();
    const first = task.askOwner('nodemetrica:R-1', 'permesso 1?');
    await vi.waitFor(() => expect(task.isAwaitingOwnerAnswer()).toBe(true));
    const other = { baseDir: '/test/project', taskId: 'test-task-id', text: 'domanda dell agente', defaultAnswer: 'n' };
    const otherAnswer = task.askQuestion(other);

    // A new wait of the engine cancels its question: the parked agent question goes first, the engine's waits.
    task.cancelOwnerQuestion();
    await expect(first).resolves.toEqual({ answer: 'n', userInput: undefined });
    const second = task.askOwner('nodemetrica:R-2', 'permesso 2?');
    await vi.waitFor(() => expect(task.currentQuestion).toBe(other));

    await task.answerQuestion('y');
    await expect(otherAnswer).resolves.toEqual(['y', undefined]);
    await vi.waitFor(() => expect(task.isAwaitingOwnerAnswer()).toBe(true));
    await task.answerQuestion('n');
    await expect(second).resolves.toEqual({ answer: 'n', userInput: undefined });
  });

  it('sends queued prompts to the engine only when it waits for a message, never into a permission', async () => {
    const task = createTask();
    task.nodeMetrica = {};
    const drain = vi.spyOn(task, 'runNextQueuedPrompt').mockResolvedValue([]);
    const port = task.nodeMetricaPort({ id: 'p' });
    vi.spyOn(task, 'addLogMessage').mockImplementation(() => undefined);

    port.workingChanged(false, false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(drain).not.toHaveBeenCalled();

    port.workingChanged(false, true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(drain).toHaveBeenCalledTimes(1);

    task.nodeMetrica = undefined;
    port.workingChanged(false, true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it('gives the engine a short time to stop when the app closes', async () => {
    const task = createTask();
    const stop = vi.fn();
    task.nodeMetrica = { stop, isWorking: () => false, isOpen: () => false };
    await task.stopForDesktopClose().catch(() => undefined);
    expect(stop).toHaveBeenCalledWith(10_000);
  });
});
