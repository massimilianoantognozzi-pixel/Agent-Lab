import fs from 'fs/promises';
import path from 'path';
import { homedir } from 'os';

import {
  AgentProfile,
  AIDER_COMMANDS,
  AIDER_MODES,
  AiderRunOptions,
  AutonomyMode,
  ChangeRequestItem,
  ConnectorMessage,
  ContextAssistantMessage,
  ContextFile,
  ContextMessage,
  ContextUserMessage,
  ContextToolMessage,
  DEFAULT_AUTONOMY_MODE,
  DefaultTaskState,
  EditFormat,
  FileEdit,
  BranchInfo,
  GitSyncCommits,
  LogData,
  LogLevel,
  MergeState,
  MessageRole,
  Mode,
  ModelInfo,
  ModelsData,
  ProjectSettings,
  PromptContext,
  ProposedPlan,
  QuestionData,
  QueuedPromptData,
  ResponseChunkData,
  ResponseCompletedData,
  SettingsData,
  SkillDefinition as Skill,
  TaskData,
  TaskStateData,
  TaskStateEmoji,
  TodoItem,
  TokensInfoData,
  ToolApprovalState,
  ToolCallPart,
  ToolData,
  ToolInputChunkData,
  ToolResultPart,
  UpdatedFile,
  UpdatedFilesGroupMode,
  UsageReportData,
  UserMessageData,
  SwitchToLocalOptions,
  SwitchToWorktreeOptions,
  TaskGitStatus,
  TaskGitWorktreeStatus,
  WorkingMode,
  UncommittedFiles,
} from '@common/types';
import { parsePartialJson } from 'ai';
import {
  extractImagesFromContent,
  extractProviderModel,
  extractServerNameToolName,
  extractTextContent,
  fileExists,
  parseCommandArgs,
  parseSkillCommand,
  parseUsageReport,
} from '@common/utils';
import { canResumeWork, WorkResumeError } from '@common/work-commands';
import {
  COMPACT_CONVERSATION_AGENT_PROFILE,
  CONFLICT_RESOLUTION_PROFILE,
  isOllamaProvider,
  HANDOFF_AGENT_PROFILE,
  INIT_PROJECT_AGENTS_PROFILE,
  getSubagentId,
} from '@common/agent';
import {
  POWER_TOOL_BASH,
  POWER_TOOL_GROUP_NAME,
  SKILLS_TOOL_ACTIVATE_SKILL,
  SKILLS_TOOL_GROUP_NAME,
  SUBAGENTS_TOOL_GROUP_NAME,
  SUBAGENTS_TOOL_RUN_TASK,
  TOOL_GROUP_NAME_SEPARATOR,
} from '@common/tools';
import { v4 as uuidv4 } from 'uuid';
import debounce from 'lodash/debounce';
import { isEqual } from 'lodash';

import { assertManagedPilotDone, managedWorkflowStatePath, runManagedPilot, verifyPilotInBrowser } from './managed-pilot';
import { projectStartupFor, startProjectEnvironment } from './project-startup';
import {
  assertRepositoryWorkflowDone,
  readRemoteRepositoryPatch,
  readRepositoryWorkflow,
  repositoryContinuationRevision,
  runRepositoryWorkflow,
  type WorkflowSkillCatalog,
} from './repository-workflow';
import { remoteReasoning, remoteTaskLabel, remoteWorkflowMessages, remoteWorkflowTitle, type RemoteTaskSettings } from './workflow-remote-history';
import { readDevelopmentFiles, readDevelopmentHead } from './workflow-development';
import { workflowServiceRetryable } from './workflow-docker';
import { isGovernedWorkflow, snapshotWorkflowFiles, workflowProjectFor } from './workflow-policy';
import { parseProjectWorkflowCommand } from './workflow-project-commands';
import { sessionPrompt } from './session-prompts';
import { beginDesktopWork, recordDesktopWrite, recordDesktopIntegration, collectDesktopEvidence } from './desktop-close';
import { projectContinuationRevision, readWorkflowValidationRevision } from './workflow-project-run';
import { readShadcnReferences } from './workflow-shadcn';
import { AgentDesignReviewPending, getAgentDesignCandidate, legacyDesignTouches, readAgentDesignSnapshot, runAgentDesignReview } from './agent-design-review';
import {
  agentGoalCommandPattern,
  AgentGoalStore,
  describeAgentGoal,
  goalVerificationBinding,
  goalVerificationCheckpointSchema,
  newAgentGoal,
  type AgentGoal,
  type AgentGoalTurn,
  type AgentGoalUsage,
  type GoalVerificationReceipt,
} from './agent-goal';
import {
  goalWorktreeRevision,
  getNpmTestScriptAttribution,
  hasEmptyNativeTestReport,
  isNpmTestVerification,
  isProjectVerificationCommand,
  NATIVE_EMPTY_TEST_REPORT,
  NATIVE_NPM_TEST_SCRIPT_IDENTIFIED,
  resolveGoalVerificationScope,
} from './goal-verification';

import type { z } from 'zod';
import type { ToolContent, JSONValue } from '@common/types';
import type { RegisteredCommand } from '@/extensions/extension-manager';
import type { WatchHandle } from '@/file-watcher-manager';
import type { SmartCompactionPassSelection } from '@/agent/smart-compaction';
import type { SmartCompactionOptions } from '@common/extensions';
import type { RecordedModelSettings, RootTurnRecord, WorkerProgress, WorkerRecord } from '@/agent/worker-checkpoint';

import { NodeMetricaSession, type NodeMetricaPort, type OwnerAnswer, type SessionOutcome } from '@/nodemetrica/session';
import { NODEMETRICA_MODE, resolveNodeMetricaConfig } from '@/nodemetrica/config';
import { checkoutIsClosing } from '@/agent/desktop-stop';
import { ExtensionEventMap, ExtensionManager } from '@/extensions/extension-manager';
import {
  createRecordedInput,
  hasSteeringToRecover,
  describeInterruptedTools,
  recoveredTurnHistory,
  reconcileTurnProgress,
  rememberCompletedShell,
  rememberGoalVerification,
  WORKER_STOP,
} from '@/agent/worker-checkpoint';
import { defaultAgentReasoning } from '@/models/agent-reasoning';
import { usesLocalDevstralToolNames } from '@/models/providers/devstral-tool-names';
import { CODEX_PLAN_MODE } from '@/agent/codex-plan-mode';
import { canResumeNoProgress } from '@/agent/agent-progress';
import {
  amendHostExecutionWork,
  clearHostExecutionWork,
  revokeHostExecutionGrant,
  setHostExecutionWork,
  withHostExecutionWork,
  withRootHostExecutionWork,
} from '@/agent/tools/host-execution';
import { getAllFiles, isValidProjectFile } from '@/utils/file-system';
import { isFreelanceEnabled } from '@/lab-projects/policy';
import { isComputerUseDesktop, isGeneralMode, isLabMode } from '@/lab-mode';
import { projectUpdatedFiles, projectFileContents, projectFileDiff } from '@/lab-projects/files';
import { atomicWriteJsonFile } from '@/utils/atomic-write';
import {
  AIDER_DESK_DATA_DIR,
  AIDER_DESK_GLOBAL_RULES_DIR,
  AIDER_DESK_HOME_DIR,
  AIDER_DESK_PROJECT_RULES_DIR,
  AIDER_DESK_TASKS_DIR,
  AIDER_DESK_TMP_DIR,
  AIDER_DESK_TODOS_FILE,
  TASK_AGENTS_RULE_FILES,
  WORKTREE_BRANCH_PREFIX,
} from '@/constants';
import { Agent, AgentProfileManager, McpConfigManager, McpManager } from '@/agent';
import { safeJsonStringify } from '@/agent/utils';
import { findEnabledSubagent, runSubagentTask } from '@/agent/subagent';
import { Connector } from '@/connector';
import { DataManager } from '@/data-manager';
import logger from '@/logger';
import { MessageAction, ResponseMessage } from '@/messages';
import { Store } from '@/store';
import { ModelManager } from '@/models';
import { CustomCommandManager, ShellCommandError } from '@/custom-commands';
import { TelemetryManager } from '@/telemetry';
import { EventManager } from '@/events';
import { execWithShellPath, getEffectiveEnvironmentVariable, getEnvironmentVariablesForAider, isDirectory } from '@/utils';
import { ContextManager } from '@/task/context-manager';
import { Project } from '@/project';
import { AiderManager } from '@/task/aider-manager';
import { SkillManager } from '@/skills/skill-manager';
import { GitError, GitManager } from '@/git';
import { MemoryManager } from '@/memory/memory-manager';
import { getElectronApp } from '@/app';
import { PromptsManager } from '@/prompts';
import { PythonDependenciesInstaller } from '@/python-dependencies-installer';
import { getNetworkEnvVars } from '@/network-manager';
import { CompactionLevel, extractUsableSummary, smartCompactMessages } from '@/agent/compaction';

export const INTERNAL_TASK_ID = 'internal';
export const RESPONSE_CHUNK_FLUSH_INTERVAL_MS = 10;
export const TOOL_INPUT_FLUSH_INTERVAL_MS = 50;
const WORKFLOW_SHUTDOWN = Symbol('workflow shutdown');
const governedRetry = (previous = 0) => {
  const retryCount = Math.min(8, previous + 1);
  return {
    retryCount,
    retryAt: Date.now() + Math.min(300_000, 5000 * 2 ** (retryCount - 1)),
  };
};

export const EMPTY_TASK_DATA: TaskData = {
  id: '',
  baseDir: '',
  name: '',
  archived: false,
  aiderTotalCost: 0,
  agentTotalCost: 0,
  mainModel: '',
  currentMode: 'agent',
  weakModelLocked: false,
  parentId: null,
  lastAgentProviderMetadata: undefined,
};

const getTaskFinishedNotificationText = (task: TaskData) => {
  return `📋 ${task.name}${
    task.state
      ? `\n${TaskStateEmoji[task.state] || ''} ${task.state
          .toLowerCase()
          .split('_')
          .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
          .join(' ')}`
      : ''
  }`;
};

// Closing the app waits for the engine's report at most this long, then the engine is killed.
const DESKTOP_CLOSE_ENGINE_GRACE_MS = 10_000;

export const isNodeMetricaQuestion = (question: QuestionData): boolean => question.internal === true && !!question.key?.startsWith('nodemetrica:');

const NODEMETRICA_TASK_STATES: Record<SessionOutcome, DefaultTaskState> = {
  done: DefaultTaskState.Done,
  review: DefaultTaskState.ReadyForReview,
  'needs-decision': DefaultTaskState.MoreInfoNeeded,
  stopped: DefaultTaskState.Interrupted,
  error: DefaultTaskState.Interrupted,
};

export class Task {
  private initialized = false;
  private writableGoalLoaded = false;
  private initPromise: Promise<void> | null = null;
  private connectors: Connector[] = [];
  private currentQuestion: QuestionData | null = null;
  private nodeMetrica?: NodeMetricaSession;
  /** Grows when the engine's pending question is cancelled. */
  private nodeMetricaAsk = 0;
  /** Resolver of the engine's open question: only an answer to that very question reaches it. */
  private ownerResolve?: (answer: [string, string | undefined]) => void;
  private currentQuestionResolves: ((answer: [string, string | undefined]) => void)[] = [];
  private storedQuestionAnswers: Map<string, 'y' | 'n'> = new Map();
  private currentPromptContext: PromptContext | null = null;
  private currentPromptResponses: ResponseCompletedData[] = [];
  private runPromptResolves: ((value: ResponseCompletedData[]) => void)[] = [];
  private autocompletionAllFiles: string[] | null = null;
  private agentRunResolves: (() => void)[] = [];
  private responseChunkMap: Map<string, { contentBuffer: string; reasoningBuffer: string; interval: NodeJS.Timeout }> = new Map();
  private toolInputChunkMap: Map<
    string,
    {
      accumulatedDelta: string;
      serverName: string;
      toolName: string;
      promptContext?: PromptContext;
      interval: NodeJS.Timeout | null;
    }
  > = new Map();
  private isDeterminingTaskState = false;
  private resolutionAbortControllers: Record<string, AbortController> = {};
  private lastGitError: { action: string; message: string } | null = null;
  private subagentAbortControllers: Record<string, AbortController> = {};
  private workerRuns = new Set<Promise<unknown>>();
  private activeWorkerIds = new Set<string>();
  private rootTurnInUse = false;
  private finalizingRootTurn?: string;
  private rootTurnWrites: Promise<void> = Promise.resolve();
  private rootTurnClosed = false;
  private activeRootSteering?: RootTurnRecord;
  private closing = false;
  private tokensInfo: TokensInfoData;
  private queuedPrompts: QueuedPromptData[] = [];
  private readonly userSubmittedQueuedPrompts = new Map<string, string>();
  private pendingCommandImages?: string[];
  private fileWatchHandle: WatchHandle | null = null;
  private fileWatchGeneration = 0;
  private workflowRun?: AbortController;
  private workflowRunSettled?: Promise<void>;
  private desktopCloseState?: 'closing' | 'paused';
  private desktopJournal?: Promise<void>;

  public beginNativeDesktopWork() {
    return (this.desktopJournal ??= beginDesktopWork(
      this.getTaskDir(),
      this.taskId,
      AIDER_DESK_DATA_DIR,
      workflowProjectFor(this.getProjectDir())?.branches?.development,
    ).catch((error) => {
      this.desktopJournal = undefined;
      logger.debug('Desktop work baseline unavailable', { taskId: this.taskId, error });
    }));
  }

  public get recordsDesktopWrites() {
    return Boolean(this.desktopJournal);
  }

  public async recordDesktopWrite(file: string, before: Buffer | null, after: Buffer) {
    if (!this.desktopJournal) {
      return;
    }
    await this.desktopJournal;
    await recordDesktopWrite(this.getTaskDir(), this.taskId, AIDER_DESK_DATA_DIR, file, before, after).catch((error) =>
      logger.warn('Could not attribute the file to the desktop session.', { taskId: this.taskId, error }),
    );
  }

  public async desktopCloseEvidence() {
    const history = await this.getContextMessages();
    const checkpoint = typeof this.task.metadata?.recoverableRootTurn === 'string' ? this.task.metadata.recoverableRootTurn : undefined;
    const root = checkpoint ? await this.readRootTurn() : undefined;
    const evidence = collectDesktopEvidence(this.getTaskDir(), this.task, history, root?.turnId === checkpoint ? root : undefined);
    if (workflowProjectFor(this.getProjectDir())) {
      const state = await this.readGovernedTaskStatus();
      evidence.messages += '\nFlusso governato: ' + JSON.stringify(state.workflow).slice(0, 5000);
      if ('commit' in state.workflow && state.workflow.commit && state.workflow.phase === 'done') {
        evidence.verifiedCommits = [state.workflow.commit];
      }
    }
    return evidence;
  }
  private workflowWakeTimer?: ReturnType<typeof setTimeout>;
  private workflowWakeGeneration = 0;
  private agentGoalWakeTimer?: ReturnType<typeof setTimeout>;
  private agentGoalGeneration = 0;
  private agentGoalPromptAdmissions = 0;
  private agentGoalTurnController?: AbortController;
  private agentGoalRetryDelay = 0;
  private planAdmission = false;
  private isCompacting = false;
  private readonly manualCompactionControllers = new Set<AbortController>();
  private lastSmartCompactionMessageCount = 0;
  private smartCompactionLevel = CompactionLevel.One;

  private readonly taskDataPath: string;
  private readonly agentGoalStore: AgentGoalStore;
  private readonly taskDataLoadPromise: Promise<void>;
  private readonly contextManager: ContextManager;
  private readonly agent: Agent;
  private readonly aiderManager: AiderManager;
  private readonly skillManager: SkillManager;

  readonly task: TaskData;

  constructor(
    public readonly project: Project,
    public readonly taskId: string,
    private readonly store: Store,
    private readonly mcpManager: McpManager,
    private readonly mcpConfigManager: McpConfigManager,
    private readonly customCommandManager: CustomCommandManager,
    private readonly agentProfileManager: AgentProfileManager,
    private readonly telemetryManager: TelemetryManager,
    private readonly dataManager: DataManager,
    private readonly eventManager: EventManager,
    private readonly modelManager: ModelManager,
    private readonly gitManager: GitManager,
    private readonly memoryManager: MemoryManager,
    private readonly promptsManager: PromptsManager,
    private readonly extensionManager: ExtensionManager,
    private readonly pythonInstaller: PythonDependenciesInstaller,
    initialTaskData?: Partial<TaskData>,
  ) {
    this.task = {
      ...EMPTY_TASK_DATA,
      ...initialTaskData,
      id: taskId,
      baseDir: project.baseDir,
    };
    this.taskDataPath = path.join(this.project.baseDir, AIDER_DESK_TASKS_DIR, this.taskId, 'settings.json');
    this.agentGoalStore = new AgentGoalStore(path.join(path.dirname(this.taskDataPath), 'agent-goal.json'));
    this.contextManager = new ContextManager(this, this.taskId);
    this.skillManager = new SkillManager(project, extensionManager);
    this.agent = new Agent(
      this.store,
      this.agentProfileManager,
      this.mcpManager,
      this.mcpConfigManager,
      this.modelManager,
      this.telemetryManager,
      this.memoryManager,
      this.promptsManager,
      this.extensionManager,
    );
    this.tokensInfo = {
      baseDir: this.getProjectDir(),
      taskId: this.taskId,
      chatHistory: { cost: 0, tokens: 0 },
      files: {},
      repoMap: { cost: 0, tokens: 0 },
      systemMessages: { cost: 0, tokens: 0 },
      agent: { cost: 0, tokens: 0 },
    };
    this.aiderManager = new AiderManager(this, this.store, this.modelManager, this.eventManager, () => this.connectors, this.pythonInstaller);

    this.taskDataLoadPromise = this.loadTaskData();
  }

  public async waitForTaskDataLoad(): Promise<void> {
    await this.taskDataLoadPromise;
  }

  public async getTaskAgentProfile(): Promise<AgentProfile | null> {
    // Check task-level agent profile first
    let agentProfileId = this.task.agentProfileId;

    // If no task-level profile, fall back to project-level
    if (!agentProfileId) {
      const projectSettings = this.project.getProjectSettings();
      agentProfileId = projectSettings.agentProfileId;
    }

    if (!agentProfileId) {
      return null;
    }

    let profile = this.agentProfileManager.getProfile(agentProfileId);
    if (!profile) {
      logger.warn(`Agent profile with id ${agentProfileId} not found`);
      return null;
    }

    // Apply task-level provider/model overrides if present
    if (this.task.provider && this.task.model) {
      // Create a temporary profile with task-level overrides
      profile = {
        ...profile,
        provider: this.task.provider,
        model: this.task.model,
      };
    }

    return profile;
  }

  private getAuxiliaryModelId(baseProfile: AgentProfile, auxiliaryModelId: string | null | undefined): string {
    if (auxiliaryModelId) {
      return auxiliaryModelId;
    }
    return `${baseProfile.provider}/${baseProfile.model}`;
  }

  private async loadTaskData() {
    logger.debug('Loading task data', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
    });
    const data = await this.readTaskDataFromDisk();
    if (data) {
      this.applyTaskData(data);
    }
  }

  private async readTaskDataFromDisk(): Promise<Partial<TaskData> | null> {
    if (!(await fileExists(this.taskDataPath))) {
      return null;
    }

    const content = await fs.readFile(this.taskDataPath, 'utf8');
    const data = JSON.parse(content) as Partial<TaskData>;
    if (isGovernedWorkflow(this.getProjectDir()) && data.state === DefaultTaskState.Done) {
      try {
        await this.assertGovernedTaskDone();
      } catch {
        data.state = DefaultTaskState.ReadyForReview;
        data.completedAt = undefined;
      }
    }

    logger.debug('Loaded task data', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      data,
    });

    return data;
  }

  private applyTaskData(data: Partial<TaskData>) {
    const nextTaskData = {
      ...EMPTY_TASK_DATA,
      ...data,
      id: this.taskId,
      baseDir: this.project.baseDir,
    };

    for (const key of Object.keys(this.task) as Array<keyof TaskData>) {
      delete (this.task as Partial<TaskData>)[key];
    }

    Object.assign(this.task, nextTaskData);
  }

  public async reloadFromDisk(): Promise<{
    taskDataChanged: boolean;
    contextChanged: boolean;
  }> {
    await this.waitForTaskDataLoad();

    const previousTaskData = { ...this.task };
    const data = await this.readTaskDataFromDisk();
    const nextTaskData = {
      ...EMPTY_TASK_DATA,
      ...(data || {}),
      id: this.taskId,
      baseDir: this.project.baseDir,
    };
    const taskDataChanged = !isEqual(previousTaskData, nextTaskData);

    if (taskDataChanged) {
      this.applyTaskData(data || {});
    }

    const contextChanged = await this.contextManager.reloadFromDisk();
    if (contextChanged && this.initialized) {
      this.eventManager.sendClearTask(this.project.baseDir, this.taskId, true, false);
      this.reloadGroupMessages(await this.contextManager.getContextMessages());
      await this.reloadConnectorMessages();
      await this.sendContextFilesUpdated();
      await this.updateContextInfo();
      void this.sendSkillsUpdated();
    }

    return { taskDataChanged, contextChanged };
  }

  /**
   * Generate a branch name from task name (first 7 words, separated by '-')
   */
  private generateBranchName(): string {
    const settings = this.store.getSettings();
    const branchPrefix = settings.taskSettings.worktreeBranchPrefix || WORKTREE_BRANCH_PREFIX;

    // Split into words, filter out empty strings, and take first 7
    const words = this.task.name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '') // Remove special characters except spaces and hyphens
      .split(/\s+/)
      .filter((word) => word.length > 0)
      .slice(0, 7);

    // Join with hyphens and ensure it's a valid branch name
    const branchName = words.join('-');

    // Ensure branch name doesn't start with a dot or dash, and replace consecutive dashes
    const cleanBranchName = branchName
      .replace(/^[.-]+/, '') // Remove leading dots or dashes
      .replace(/-+/g, '-') // Replace multiple dashes with single dash
      .replace(/-$/, ''); // Remove trailing dash

    // If result is empty, use shortened taskId (first segment of UUID)
    const fallbackId = /^[0-9a-f]{8}-/i.test(this.taskId) ? this.taskId.split('-')[0] : this.taskId;
    return `${branchPrefix}${cleanBranchName || fallbackId}`;
  }

  private async renameWorktreeBranchIfNeeded(): Promise<void> {
    if (this.task.workingMode !== 'worktree' || !this.task.worktree?.branch) {
      return;
    }

    // Don't rename a branch owned by another task sharing this worktree (e.g. parent set it)
    if (this.project.isWorktreeSharedWithOtherTasks(this.task.worktree.path, this.taskId)) {
      return;
    }

    const settings = this.store.getSettings();
    if (!settings.taskSettings.renameBranchOnNameGeneration) {
      return;
    }

    const oldBranch = this.task.worktree.branch;
    const newBranch = this.generateBranchName();

    if (oldBranch === newBranch) {
      return;
    }

    await this.renameWorktreeBranch(newBranch);
  }

  /**
   * Resolves missing `baseBranch` for worktrees created while the main repo
   * was in detached HEAD state, where `baseBranch` was never stored.
   */
  private async resolveMissingWorktreeBaseBranch(): Promise<boolean> {
    if (!this.task.worktree || this.task.worktree.baseBranch) {
      return false;
    }

    let resolvedBase = '';
    if (this.task.worktree.baseCommit) {
      const branches = await this.gitManager.getBranchesContainingCommit(this.project.baseDir, this.task.worktree.baseCommit);
      // The task branch itself always contains its base commit - never a valid base branch candidate
      const candidates = branches.filter((branch) => branch !== this.task.worktree?.branch);
      if (candidates.length === 1) {
        resolvedBase = candidates[0];
      }
    }
    if (!resolvedBase) {
      try {
        resolvedBase = await this.gitManager.getProjectMainBranch(this.project.baseDir);
      } catch {
        resolvedBase = '';
      }
    }

    this.task.worktree.baseBranch = resolvedBase || undefined;
    await this.saveTask({ worktree: this.task.worktree }, false);

    return true;
  }

  private isInternal() {
    return this.taskId === INTERNAL_TASK_ID;
  }

  private cardTransition(updates: Partial<TaskData>): Partial<TaskData> {
    const previous = this.task.metadata?.recoverableRootTurn;
    const metadata = 'metadata' in updates ? updates.metadata : this.task.metadata;
    if (
      typeof previous === 'string' &&
      metadata?.recoverableRootTurn === previous &&
      (updates.state === DefaultTaskState.InProgress || updates.state === DefaultTaskState.Interrupted) &&
      this.task.state !== DefaultTaskState.InProgress &&
      this.task.state !== DefaultTaskState.Interrupted
    ) {
      // Reopening a settled card or starting another operation supersedes its previous disposition.
      return { ...updates, metadata: { ...metadata, settledRootTurn: previous } };
    }
    return updates;
  }

  public async saveTask(updates?: Partial<TaskData>, updateTimestamps = true): Promise<TaskData> {
    if (this.isInternal()) {
      // Internal task is not saved
      return this.task;
    }

    const previousTaskState = this.task.state;
    const managedPilot = isGovernedWorkflow(this.getProjectDir());
    if (managedPilot && updates?.state === DefaultTaskState.Done) {
      await this.assertGovernedTaskDone();
    }

    logger.debug('Saving task data', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      updates,
    });
    if (updates) {
      updates = this.cardTransition(updates);
      for (const key of Object.keys(updates)) {
        this.task[key] = updates[key];
      }
    }

    if (updateTimestamps) {
      if (!this.task.createdAt) {
        this.task.createdAt = new Date().toISOString();
      }
      this.task.updatedAt = new Date().toISOString();
    }

    // Allow extensions to modify task data before saving
    const extensionResult = await this.extensionManager.dispatchEvent('onTaskUpdated', { task: this.task }, this.project, this);
    if (extensionResult.task) {
      for (const key of Object.keys(extensionResult.task)) {
        this.task[key] = extensionResult.task[key];
      }
    }

    if (managedPilot && this.task.state === DefaultTaskState.Done) {
      try {
        await this.assertGovernedTaskDone();
      } catch (error) {
        this.task.state = DefaultTaskState.ReadyForReview;
        this.task.completedAt = undefined;
        if (updates?.state === DefaultTaskState.Done) {
          throw error;
        }
      }
    }

    if (this.task.createdAt) {
      // only save if task is not new
      await atomicWriteJsonFile(this.taskDataPath, this.task);
    }

    this.eventManager.sendTaskUpdated(this.task);
    this.syncFileWatching(previousTaskState);

    logger.debug('Saved task data', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      task: this.task,
    });

    return this.task;
  }

  /**
   * Starts/stops watching the task dir for file changes while the task is in progress.
   */
  private syncFileWatching(previousTaskState: TaskData['state'] | undefined) {
    const wasWatching = previousTaskState === DefaultTaskState.InProgress;
    const shouldBeWatching = this.task.state === DefaultTaskState.InProgress;

    if (wasWatching === shouldBeWatching) {
      return;
    }

    this.stopFileWatching();
    const generation = this.fileWatchGeneration;
    if (shouldBeWatching) {
      logger.debug('Starting file watching', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
      });
      void this.project
        .getFileWatcherManager()
        .watch(this.getTaskDir(), () => this.onWatchedFilesChanged())
        .then((handle) => {
          if (generation === this.fileWatchGeneration && this.task.state === DefaultTaskState.InProgress) {
            this.fileWatchHandle = handle;
          } else {
            handle.unwatch();
          }
        })
        .catch((error) =>
          logger.error('Failed to start file watching', {
            baseDir: this.project.baseDir,
            taskId: this.taskId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    } else {
      logger.debug('Stopping file watching', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
      });
    }
  }

  private stopFileWatching() {
    this.fileWatchGeneration++;
    this.fileWatchHandle?.unwatch();
    this.fileWatchHandle = null;
  }

  public async onWatchedFilesChanged() {
    if (this.task.state !== DefaultTaskState.InProgress) {
      return;
    }

    await this.sendUpdatedFilesUpdated();
    await this.sendTaskGitStatusUpdated();
    await this.updateAutocompletionData(undefined, true);
  }

  public async init(readonly = false) {
    if (this.initialized) {
      logger.debug('Task already initialized, skipping', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
      });
      this.eventManager.sendTaskInitialized(this.task);
      if (readonly) {
        return;
      }
      this.aiderManager.sendUpdateAiderModels();
      await this.updateAutocompletionData(undefined, true);
      await this.updateContextInfo();
      return;
    }

    if (this.initPromise) {
      await this.initPromise;
      return;
    }

    this.initPromise = this.initInternal(readonly);
    await this.initPromise;
    this.initPromise = null;
  }

  private async initInternal(readonly: boolean) {
    if (readonly) {
      // Readonly init must not mutate worktrees, spawn connectors, or run expensive scans
      await this.loadContext();
      this.eventManager.sendTaskInitialized(this.task);

      this.initialized = true;
      await this.extensionManager.dispatchEvent('onTaskInitialized', { task: this.task }, this.project, this);
      return;
    }

    // Check if worktree is enabled for this task
    const workingMode = this.task.workingMode;
    const existingWorktree = await this.gitManager.getTaskWorktree(this.project.baseDir, this.taskId);

    if (workingMode === 'worktree') {
      if (existingWorktree) {
        // getTaskWorktree reports baseCommit as the worktree's current HEAD, so preserve
        // the stored rebase fork-point when re-adopting an existing worktree
        this.task.worktree = this.task.worktree
          ? {
              ...this.task.worktree,
              path: existingWorktree.path,
              branch: existingWorktree.branch,
              baseCommit: this.task.worktree.baseCommit ?? existingWorktree.baseCommit,
            }
          : existingWorktree;
      } else if (this.task.worktree) {
        // Worktree is already set (e.g. inherited from parent)
        logger.info('Using inherited worktree for task', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          worktreePath: this.task.worktree.path,
        });
      } else {
        // Create a default worktree for this task
        await this.initWorktree();
        void this.sendUpdatedFilesUpdated();
        void this.sendTaskGitStatusUpdated();
      }
    } else if (workingMode === 'local') {
      // Check if worktree exists and set worktreeEnabled accordingly
      if (existingWorktree) {
        // Only remove the worktree if no other tasks share it
        const isShared = this.project.isWorktreeSharedWithOtherTasks(existingWorktree.path, this.taskId);
        if (!isShared) {
          await this.gitManager.removeWorktree(this.project.baseDir, existingWorktree, true);
        }
        void this.sendUpdatedFilesUpdated();
        void this.sendTaskGitStatusUpdated();
      }
    } else {
      logger.debug('Empty workingMode, setting to local', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
        workingMode,
        currentWorktree: existingWorktree,
      });
      if (existingWorktree) {
        this.task.worktree = this.task.worktree
          ? {
              ...this.task.worktree,
              path: existingWorktree.path,
              branch: existingWorktree.branch,
              baseCommit: this.task.worktree.baseCommit ?? existingWorktree.baseCommit,
            }
          : existingWorktree;
        this.task.workingMode = 'worktree';
      } else {
        this.task.worktree = undefined;
        this.task.workingMode = 'local';
      }
    }

    const worktreeBaseBranchResolved = await this.resolveMissingWorktreeBaseBranch();

    if (worktreeBaseBranchResolved && this.task.worktree) {
      void this.sendTaskGitStatusUpdated();
    }

    await this.loadContext();
    if (await this.shouldStartAider()) {
      void this.aiderManager.start();
    }
    await this.updateContextInfo();
    await this.updateAutocompletionData();

    this.eventManager.sendTaskInitialized(this.task);

    this.initialized = true;
    await this.extensionManager.dispatchEvent('onTaskInitialized', { task: this.task }, this.project, this);
  }

  public async load(readonly = false): Promise<TaskStateData> {
    if (!this.initialized) {
      logger.info('Loading task', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
      });
    }

    await this.init(readonly);
    if (!readonly) {
      this.writableGoalLoaded = true;
      await this.reconcileInterruptedRootTurn();
      this.restoreGovernedContinuation();
      this.restoreAgentGoal();
    }

    const mode = this.getCurrentMode();
    return {
      messages: this.contextManager.getContextMessagesData(),
      files: await this.getContextFiles(!AIDER_MODES.includes(mode)),
      todoItems: await this.getTodos(),
      question: this.currentQuestion,
      queuedPrompts: this.queuedPrompts,
      workingMode: this.task.workingMode || 'local',
    };
  }

  private async loadContext() {
    logger.debug('Loading context for task', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
    });

    await this.contextManager.load();
    await this.sendContextFilesUpdated();
  }

  public addConnector(connector: Connector) {
    if (connector.taskId !== this.taskId) {
      logger.debug('Connector task id does not match', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
        connectorTaskId: connector.taskId,
      });
      return;
    }

    logger.info('Adding connector for task', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      source: connector.source,
    });

    // Handle connector addition in AiderManager
    this.aiderManager.handleConnectorAdded(connector);

    this.connectors.push(connector);
    if (connector.listenTo.includes('add-file')) {
      const contextFiles = this.contextManager.getContextFiles();
      for (let index = 0; index < contextFiles.length; index++) {
        const contextFile = contextFiles[index];
        connector.sendAddFileMessage(contextFile, index !== contextFiles.length - 1);
      }
    }
    if (connector.listenTo.includes('add-message')) {
      this.contextManager.toConnectorMessages().forEach((message) => {
        connector.sendAddMessageMessage(message.role, message.content, false);
      });
    }
    if (connector.listenTo.includes('update-env-vars')) {
      const environmentVariables = getEnvironmentVariablesForAider(this.store.getSettings(), this.project.baseDir);
      this.sendUpdateEnvVars(environmentVariables);
    }
    if (connector.listenTo.includes('request-context-info')) {
      connector.sendRequestTokensInfoMessage(this.contextManager.toConnectorMessages(), this.contextManager.getContextFiles());
    }
  }

  public removeConnector(connector: Connector) {
    this.connectors = this.connectors.filter((c) => c !== connector);
  }

  public getProjectDir() {
    return this.project.baseDir;
  }

  public getTaskDir() {
    return this.task.worktree ? this.task.worktree.path : this.project.baseDir;
  }

  public compileCustomSystemPrompt(template: string): Promise<string> {
    return this.promptsManager.compileCustomSystemPrompt(this, template);
  }

  /**
   * Resolves a relative file path against taskDir first, then falls back to projectDir.
   * This handles git worktree cases where files may exist in the project directory
   * but not in the worktree (taskDir).
   *
   * @param relativePath - Relative file path to resolve
   * @returns The resolved absolute path if the file/dir exists in either location, or null otherwise
   */
  public async resolveContextFilePath(relativePath: string): Promise<string | null> {
    const taskDirAbsolutePath = path.resolve(this.getTaskDir(), relativePath);

    if ((await fileExists(taskDirAbsolutePath)) || (await isDirectory(taskDirAbsolutePath))) {
      return taskDirAbsolutePath;
    }

    const projectDirAbsolutePath = path.resolve(this.getProjectDir(), relativePath);

    if ((await fileExists(projectDirAbsolutePath)) || (await isDirectory(projectDirAbsolutePath))) {
      logger.debug('File not found in taskDir, falling back to projectDir:', {
        taskId: this.taskId,
        relativePath,
        projectDirAbsolutePath,
      });
      return projectDirAbsolutePath;
    }

    return null;
  }

  /**
   * Dispatches an extension event through the ExtensionManager.
   * This public method provides controlled access to extension event dispatch
   * without exposing the ExtensionManager instance directly.
   *
   * @param eventName - The name of the event to dispatch
   * @param event - The event payload
   * @returns Object containing potentially modified event, blocked status, and modified result
   */
  public dispatchExtensionEvent<K extends keyof ExtensionEventMap>(eventName: K, event: ExtensionEventMap[K]): Promise<ExtensionEventMap[K]> {
    return this.extensionManager.dispatchEvent(eventName, event, this.project, this);
  }

  private normalizeFilePath(filePath: string): string {
    const normalizedPath = path.normalize(filePath);

    if (process.platform !== 'win32') {
      return normalizedPath.replace(/\\/g, '/');
    }

    return normalizedPath;
  }

  private cleanupChunkBuffers() {
    for (const entry of this.responseChunkMap.values()) {
      clearInterval(entry.interval);
    }
    this.responseChunkMap.clear();

    for (const entry of this.toolInputChunkMap.values()) {
      if (entry.interval) {
        clearInterval(entry.interval);
      }
    }
    this.toolInputChunkMap.clear();
  }

  public async close(clearContext = false, cleanupEmptyTask = true) {
    this.closing = true;
    try {
      await this.closeTask(clearContext, cleanupEmptyTask);
    } finally {
      this.closing = false;
    }
  }

  private async closeTask(clearContext: boolean, cleanupEmptyTask: boolean) {
    this.nodeMetrica?.dispose();
    this.nodeMetrica = undefined;
    this.writableGoalLoaded = false;
    this.rootTurnClosed = true;
    this.stopFileWatching();
    this.stopGovernedWake();
    this.stopAgentGoalWake();
    const workflowRunSettled = this.workflowRunSettled;
    if (workflowRunSettled) {
      await this.interruptResponse(undefined, !clearContext);
      await workflowRunSettled;
    } else {
      for (const controller of Object.values(this.subagentAbortControllers)) {
        controller.abort(clearContext ? WORKER_STOP : undefined);
      }
      if (this.currentQuestion) {
        await this.answerQuestion('n', 'Task is closing');
      }
      await this.agent.stopAndDrainCommands();
      await this.rootTurnWrites?.catch((error) => logger.warn('Could not flush the root turn checkpoint.', { error }));
      if (this.task.state === DefaultTaskState.InProgress && this.task.startedAt && !isGovernedWorkflow(this.getProjectDir())) {
        await this.settleCardOnStop();
      }
      if (this.workerRuns?.size) {
        await Promise.allSettled(this.workerRuns);
      }
      if (this.initialized) {
        await this.interruptResponse(undefined, !clearContext);
      }
    }
    if (!this.initialized) {
      return;
    }

    logger.info('Closing task...', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
    });
    await this.extensionManager.dispatchEvent('onTaskClosed', { task: this.task }, this.project, this);
    if (clearContext) {
      this.eventManager.sendClearTask(this.project.baseDir, this.taskId, true, true);
    }
    if (!clearContext) {
      await this.contextManager.save().catch((error) =>
        logger.warn('Could not flush task context before closing.', {
          error,
        }),
      );
    }
    this.resolveAgentRunPromises();
    this.cleanupChunkBuffers();

    this.stopFileWatching();
    await this.aiderManager.kill();
    if (cleanupEmptyTask) {
      await this.cleanUpEmptyTask();
    }
    this.initialized = false;
  }

  private async cleanUpEmptyTask() {
    if (this.isInternal() || !(await fileExists(this.taskDataPath))) {
      logger.debug(`Removing ${this.isInternal() ? 'internal' : 'empty'} task folder`, {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
      });
      try {
        const taskDir = path.dirname(this.taskDataPath);

        if (!(await fileExists(taskDir))) {
          return;
        }
        await fs.rm(taskDir, { recursive: true, force: true });
      } catch (error) {
        logger.error('Failed to remove task folder', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private findMessageConnectors(action: MessageAction): Connector[] {
    return this.connectors.filter((connector) => connector.listenTo.includes(action));
  }

  private async waitForCurrentPromptToFinish() {
    if (this.currentPromptContext) {
      logger.info('Waiting for prompt to finish...');
      await new Promise<void>((resolve) => {
        this.runPromptResolves.push(() => resolve());
      });
    }
  }

  public async waitForCurrentAgentToFinish() {
    if (this.agent.isRunning()) {
      logger.warn('Agent is already running, waiting for current operation to complete...', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
      });
      await new Promise<void>((resolve) => {
        this.agentRunResolves.push(resolve);
      });
      logger.info('Current agent operation completed, proceeding...');
    }
  }

  private resolveAgentRunPromises() {
    while (this.agentRunResolves.length) {
      const resolve = this.agentRunResolves.shift();
      if (resolve) {
        resolve();
      }
    }
  }

  public isPromptRunning() {
    return (
      this.rootTurnInUse || !!this.workflowRun || !!this.currentPromptContext || this.agent.isRunning() || this.isCompacting || !!this.nodeMetrica?.isWorking()
    );
  }

  public hasQueuedPrompts(): boolean {
    return this.queuedPrompts.length > 0;
  }

  public async waitForIdle(): Promise<void> {
    while (this.isPromptRunning() || this.hasQueuedPrompts()) {
      if (this.agent.isRunning()) {
        await this.waitForCurrentAgentToFinish();
      } else {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  public async pauseForGovernedSessionClose(): Promise<void> {
    const goal = this.governedContinuation();
    if (this.workflowRun || goal?.state === 'active' || goal?.state === 'waiting') {
      await this.interruptResponse();
      await this.waitForIdle();
    }
  }

  public async stopForDesktopClose(): Promise<void> {
    this.nodeMetrica?.stop(DESKTOP_CLOSE_ENGINE_GRACE_MS);
    this.desktopCloseState = 'closing';
    this.agent.desktopStop.request();
    this.stopAgentGoalWake();
    this.stopGovernedWake();
    // Do not let an interrupted turn rewrite its recoverable record as a
    // completed answer while draining already admitted tools.
    if (this.rootTurnInUse) {
      this.rootTurnClosed = true;
    }
    const active = this.isPromptRunning();
    const stateBeforeStop = this.task.state;
    if (this.currentQuestion) {
      await this.answerQuestion('n', 'Chiusura della sessione desktop.');
    }
    if (this.workflowRun) {
      const settled = this.workflowRunSettled;
      await this.agent.desktopStop.drain();
      this.workflowRun.abort();
      await settled;
    }
    const connectors = this.findMessageConnectors('desktop-safe-stop');
    if (active && this.currentPromptContext && AIDER_MODES.includes(this.getCurrentMode()) && !connectors.length) {
      throw new Error('Il connettore Aider attivo non può confermare un arresto sicuro. Pubblicazione sospesa.');
    }
    let stopError: unknown;
    const drained = await Promise.allSettled([this.agent.stopAtDesktopBoundary(), ...connectors.map((connector) => connector.requestDesktopSafeStop())]);
    for (const result of drained) {
      if (result.status === 'rejected') {
        stopError = result.reason;
      }
    }
    if (isGovernedWorkflow(this.getProjectDir())) {
      const goal = this.governedContinuation();
      if (goal && (goal.state === 'active' || goal.state === 'waiting')) {
        await this.saveTask({ metadata: { ...this.task.metadata, governedContinuation: { ...goal, state: 'paused' } } });
      }
    } else {
      await this.changeAgentGoalStatus('paused');
    }
    if (active && this.task.state === DefaultTaskState.InProgress) {
      await this.rootTurnWrites;
      await this.settleCardOnStop();
    } else if (active && stateBeforeStop === DefaultTaskState.ReadyForReview && this.task.state === stateBeforeStop) {
      await this.saveTask({ state: DefaultTaskState.Interrupted, interruptedAt: new Date().toISOString(), completedAt: undefined });
    }
    for (const controller of Object.values(this.resolutionAbortControllers)) {
      controller.abort();
    }
    while (this.isPromptRunning() || this.workerRuns.size || Object.keys(this.resolutionAbortControllers).length) {
      if (this.workerRuns.size) {
        await Promise.allSettled([...this.workerRuns]);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    await this.rootTurnWrites;
    if (stopError) {
      throw stopError;
    }
  }

  public finishDesktopClose() {
    this.desktopCloseState = 'paused';
    this.desktopJournal = undefined;
  }

  public hasDesktopActivity() {
    return (
      this.isPromptRunning() ||
      this.hasPendingWorkerRuns ||
      this.agent.hasDesktopProcesses ||
      this.hasQueuedPrompts() ||
      !!this.workflowWakeTimer ||
      !!this.agentGoalWakeTimer ||
      !!this.currentQuestion ||
      Object.keys(this.resolutionAbortControllers).length > 0
    );
  }

  private reopenDesktopSession() {
    if (this.desktopCloseState === 'paused') {
      this.desktopCloseState = undefined;
      this.agent.desktopStop.reopen();
    }
  }

  private managedPilotStatePath(): string {
    return managedWorkflowStatePath(AIDER_DESK_DATA_DIR, this.getProjectDir(), this.taskId);
  }

  private async assertGovernedTaskDone(): Promise<void> {
    const policy = workflowProjectFor(this.getProjectDir());
    if (policy) {
      await assertRepositoryWorkflowDone(policy, this.managedPilotStatePath());
    } else {
      await assertManagedPilotDone(this.getProjectDir(), this.managedPilotStatePath());
    }
  }

  public async readGovernedTaskStatus() {
    const policy = workflowProjectFor(this.getProjectDir());
    if (!policy) {
      throw new Error('Progetto fuori dal perimetro remoto.');
    }
    const workflow = await readRepositoryWorkflow(this.managedPilotStatePath(), policy);
    const messages = remoteWorkflowMessages(await this.getContextMessages());
    if (workflow.phase === 'done' && !messages.some((message) => message.text === 'Ho completato le verifiche e preparato la patch.')) {
      messages.push({
        id: 'receipt-' + workflow.revision,
        role: 'assistant',
        text: 'Ho completato le verifiche e preparato la patch.',
      });
    }
    return {
      taskId: this.taskId,
      name: remoteTaskLabel(this.task.name),
      state: workflow.phase === 'stale' ? 'Verifica da ripetere' : this.task.state,
      running: !!this.workflowRun,
      workflow,
      messages,
      autonomy: this.task.autonomyMode ?? DEFAULT_AUTONOMY_MODE,
      autonomyLocked: this.project.getProjectSettings().autonomyModeLocked ?? false,
      reasoning: remoteReasoning(this.task.metadata?.reasoningEffort ?? defaultAgentReasoning(policy.provider, policy.model)),
      model: policy.model,
      access: 'project' as const,
    };
  }

  public async updateGovernedRemoteSettings(settings: RemoteTaskSettings): Promise<void> {
    if (!workflowProjectFor(this.getProjectDir()) || this.isPromptRunning()) {
      throw new Error('Impostazioni del task non modificabili in questo momento.');
    }
    if (settings.autonomy && this.project.getProjectSettings().autonomyModeLocked && settings.autonomy !== (this.task.autonomyMode ?? DEFAULT_AUTONOMY_MODE)) {
      throw new Error('L’autonomia è bloccata sul PC.');
    }
    const updates: Partial<TaskData> = {};
    if (settings.autonomy) {
      updates.autonomyMode = settings.autonomy;
    }
    if (settings.reasoning) {
      const metadata = { ...this.task.metadata };
      if (settings.reasoning === 'default') {
        delete metadata.reasoningEffort;
      } else {
        metadata.reasoningEffort = settings.reasoning;
      }
      updates.metadata = metadata;
    }
    await this.updateTask(updates);
  }

  public async readGovernedRemotePatch(revision: string): Promise<string> {
    const policy = workflowProjectFor(this.getProjectDir());
    if (!policy || this.isPromptRunning()) {
      throw new Error('Patch non disponibile in questo momento.');
    }
    return readRemoteRepositoryPatch(policy, this.managedPilotStatePath(), revision);
  }

  public async runManagedDesktopPrompt(prompt: string, continuation = false, sessionInstruction?: string): Promise<ResponseCompletedData[]> {
    if (checkoutIsClosing(this.getTaskDir())) {
      return [];
    }
    if (!continuation) {
      this.reopenDesktopSession();
    }
    if (this.desktopCloseState) {
      return [];
    }
    if (!isGovernedWorkflow(this.getProjectDir())) {
      throw new Error('Il progetto non è il pilota governato.');
    }
    if (this.workflowRun) {
      this.addLogMessage('warning', 'Il pilota ha già un’operazione in corso.', true);
      return [];
    }
    this.stopGovernedWake();
    const generation = this.workflowWakeGeneration;
    const controller = new AbortController();
    this.workflowRun = controller;
    let settleRun!: () => void;
    this.workflowRunSettled = new Promise<void>((resolve) => {
      settleRun = resolve;
    });
    const promptContext: PromptContext = { id: uuidv4() };
    const request: ContextMessage = {
      id: promptContext.id,
      role: 'user',
      content: prompt,
      promptContext,
    };
    try {
      if (!continuation) {
        this.addUserMessage(request.id, prompt, promptContext);
      }
      this.addLogMessage('loading', 'Esecuzione del flusso governato…', false, promptContext);
      const profile = await this.getTaskAgentProfile();
      const providerModel = profile ? profile.provider + '/' + profile.model : '';
      const selectedEffort = this.task.metadata?.reasoningEffort;
      const reasoning =
        selectedEffort === 'low' || selectedEffort === 'medium' || selectedEffort === 'high' || selectedEffort === 'xhigh' ? selectedEffort : undefined;
      const title = this.task.name === 'Nuova chat' ? remoteWorkflowTitle(prompt) : undefined;
      const name = title || this.task.name || 'Pilota sviluppo governato';
      const policy = workflowProjectFor(this.getProjectDir());
      const command = parseProjectWorkflowCommand(prompt);
      const tracked = policy && (command?.kind === 'start' || /^\/workflow (approve |resume$)/.test(prompt.trim()));
      const approval = /^\/workflow approve ([a-f0-9]{64})$/.exec(prompt.trim());
      const saved = tracked && !command ? await readRepositoryWorkflow(this.managedPilotStatePath()) : undefined;
      const approvedRevision =
        saved && 'revision' in saved && !saved.plan.questions.length && (approval ? saved.revision === approval[1] : saved.phase === 'approved')
          ? saved.revision
          : undefined;
      const authorizedProfile = policy && profile?.provider === policy.provider && profile.model === policy.model;
      const priorGoal = this.governedContinuation();
      const expectedApproval = continuation ? (priorGoal?.approval ?? approvedRevision) : approvedRevision;
      const goal =
        tracked && authorizedProfile && (command || approvedRevision)
          ? {
              kind: command ? 'queue' : 'task',
              state: 'active',
              ...(command
                ? {
                    revision: continuation ? priorGoal?.revision : await repositoryContinuationRevision(policy, controller.signal),
                    ...(continuation
                      ? {
                          observedHead: priorGoal?.observedHead,
                          observedValidation: priorGoal?.observedValidation,
                        }
                      : {}),
                  }
                : {}),
              ...(!command ? { approval: expectedApproval } : {}),
              ...(continuation && priorGoal?.retryCount ? { retryCount: priorGoal.retryCount } : {}),
            }
          : undefined;
      await this.saveTask({
        name,
        state: DefaultTaskState.InProgress,
        completedAt: undefined,
        ...(goal
          ? { metadata: { ...this.task.metadata, governedContinuation: goal } }
          : priorGoal?.state === 'active' && !continuation && !command
            ? {
                metadata: {
                  ...this.task.metadata,
                  governedContinuation: { ...priorGoal, state: 'waiting' },
                },
              }
            : {}),
      });
      if (!continuation) {
        await this.addContextMessage(request);
      }
      const statePath = this.managedPilotStatePath();
      const generate = async (_phase: string, instructions: string, input: string, verdictSchema?: z.ZodType) => {
        const payload = sessionInstruction ? sessionInstruction + '\n\nDati della task e contratto del flusso\n' + input : input;
        if (verdictSchema && profile?.model === 'devstral-aiderdesk:24b') {
          const provider = this.modelManager.getProviders().find((item) => item.id === profile.provider)?.provider;
          const baseUrl =
            provider && isOllamaProvider(provider)
              ? provider.baseUrl || getEffectiveEnvironmentVariable('OLLAMA_API_BASE', this.store.getSettings(), this.getProjectDir())?.value
              : undefined;
          if (baseUrl && usesLocalDevstralToolNames(profile.model, baseUrl)) {
            const verdict = await this.agent.generateObject(
              providerModel,
              instructions,
              payload,
              verdictSchema,
              this.getProjectDir(),
              [],
              false,
              controller.signal,
              uuidv4(),
              reasoning ?? defaultAgentReasoning(profile.provider, profile.model),
            );
            return JSON.stringify(verdict);
          }
        }
        return this.agent.generateText(providerModel, instructions, payload, this.getProjectDir(), [], false, controller.signal, uuidv4(), true, reasoning);
      };
      if (policy && (!command || command.kind === 'start') && (!profile || profile.provider !== policy.provider || profile.model !== policy.model)) {
        throw new Error('Il task deve usare il provider e il modello autorizzati nel profilo del progetto.');
      }
      const startup = projectStartupFor(this.getProjectDir(), prompt);
      if (startup) {
        let documents;
        if (policy) {
          const sources = { ...policy, context: [], editable: [] };
          if (policy.branches) {
            const head = await readDevelopmentHead(policy, controller.signal);
            if (goal?.revision && (await projectContinuationRevision(policy, head, controller.signal)) !== goal.revision) {
              throw new Error('Le fonti autorizzate sono cambiate prima di preparare l’ambiente.');
            }
            documents = await readDevelopmentFiles(sources, head, controller.signal);
          } else {
            documents = await snapshotWorkflowFiles(sources);
          }
        }
        await startProjectEnvironment(startup, controller.signal, (message) => this.addLogMessage('loading', message, false, promptContext), documents);
      }
      const result = policy
        ? await runRepositoryWorkflow({
            policy,
            statePath,
            prompt,
            signal: controller.signal,
            generate,
            continueRecovery: true,
            protectPublication: (write) => this.agent.desktopStop.run(write, true),
            onDesktopCommit: this.desktopJournal ? (sha) => recordDesktopIntegration(this.getTaskDir(), this.taskId, AIDER_DESK_DATA_DIR, sha) : undefined,
            ...(goal?.kind === 'queue' ? { expectedContinuationRevision: goal.revision } : {}),
            ...(expectedApproval ? { expectedApprovedRevision: expectedApproval } : {}),
            search: profile ? this.agent.createTechnicalSearch(this, profile, controller.signal) : undefined,
            skills: () => this.workflowSkillCatalog(),
            designCatalog: (items) => readShadcnReferences(items, controller.signal),
            onProgress: (message) => this.addLogMessage('loading', message, false, promptContext),
          })
        : await runManagedPilot({
            projectDir: this.getProjectDir(),
            statePath,
            prompt,
            providerModel,
            signal: controller.signal,
            verifyBrowser: verifyPilotInBrowser,
            generate,
          });
      const state =
        result.phase === 'done' ? DefaultTaskState.Done : result.phase === 'plan' ? DefaultTaskState.ReadyForImplementation : DefaultTaskState.ReadyForReview;
      const objectiveComplete = result.phase === 'done' || ('objectiveComplete' in result && result.objectiveComplete);
      if (!objectiveComplete) {
        controller.signal.throwIfAborted();
      }
      await this.saveTask({
        name: this.task.name || 'Pilota sviluppo governato',
        state,
        completedAt: state === DefaultTaskState.Done ? new Date().toISOString() : undefined,
        ...(goal
          ? {
              metadata: {
                ...this.task.metadata,
                governedContinuation: {
                  ...goal,
                  state: objectiveComplete ? 'complete' : 'waiting',
                  ...('observedHead' in result && result.observedHead ? { observedHead: result.observedHead } : {}),
                  ...('observedValidation' in result && result.observedValidation ? { observedValidation: result.observedValidation } : {}),
                  ...(!objectiveComplete && 'retryable' in result && result.retryable ? governedRetry(priorGoal?.retryCount) : {}),
                },
              },
            }
          : {}),
      });
      const response: ContextMessage = {
        id: uuidv4(),
        role: 'assistant',
        content: [{ type: 'text', text: result.message }],
        promptContext,
      };
      await this.addContextMessage(response);
      await this.contextManager.save().catch((error) =>
        logger.warn('Cronologia del flusso governato non salvata.', {
          error,
        }),
      );
      this.reloadGroupMessages([response]);
      if (result.phase === 'done') {
        await this.sendUpdatedFilesUpdated();
      }
      if (goal && !objectiveComplete) {
        controller.signal.throwIfAborted();
      }
    } catch (error) {
      const goal = this.governedContinuation();
      await this.saveTask({
        state: DefaultTaskState.Interrupted,
        completedAt: undefined,
        ...(goal && (goal.state === 'active' || (goal.state === 'waiting' && controller.signal.aborted))
          ? {
              metadata: {
                ...this.task.metadata,
                governedContinuation: {
                  ...goal,
                  state: controller.signal.aborted ? (controller.signal.reason === WORKFLOW_SHUTDOWN ? 'active' : 'paused') : 'waiting',
                  ...(!controller.signal.aborted && workflowServiceRetryable(error) ? governedRetry(goal.retryCount) : {}),
                },
              },
            }
          : {}),
      });
      this.addLogMessage('error', error instanceof Error ? error.message : 'Flusso del pilota interrotto.', true, promptContext);
    } finally {
      this.workflowRun = undefined;
      this.workflowRunSettled = undefined;
      settleRun();
      if (generation === this.workflowWakeGeneration) {
        this.scheduleGovernedWake();
      }
      this.addLogMessage('loading', undefined, true, promptContext);
    }
    return [];
  }

  public async runPrompt(
    prompt: string,
    mode: Mode = this.getCurrentMode(),
    addToInputHistory = true,
    userMessageId = uuidv4(),
    sendNotification = true,
    images?: string[],
    submittedByUser = false,
  ): Promise<ResponseCompletedData[]> {
    if (checkoutIsClosing(this.getTaskDir())) {
      return [];
    }
    if (submittedByUser) {
      this.reopenDesktopSession();
    }
    if (this.desktopCloseState) {
      return [];
    }
    if (isGovernedWorkflow(this.getProjectDir())) {
      throw new Error('Il pilota usa il flusso governato della finestra desktop.');
    }
    const command = agentGoalCommandPattern.exec(prompt.trim());
    const planDecision = /^\/plan (implement|new|clear) (\S+)$/.exec(prompt.trim());
    if (!submittedByUser && (command || planDecision)) {
      this.addLogMessage('warning', 'Only a user-submitted chat command can manage a goal or approve a plan.', true);
      return [];
    }
    if (command) {
      await this.handleAgentGoalCommand(command[1]?.trim() ?? '', mode);
      return [];
    }
    if (planDecision) {
      await this.handlePlanDecision(planDecision[1], planDecision[2]);
      return [];
    }
    this.agentGoalPromptAdmissions++;
    try {
      return await this.runUserPrompt(prompt, mode, addToInputHistory, userMessageId, sendNotification, images, undefined, undefined, submittedByUser);
    } finally {
      this.agentGoalPromptAdmissions--;
      this.restoreAgentGoal();
    }
  }

  private async runUserPrompt(
    prompt: string,
    mode: Mode,
    addToInputHistory: boolean,
    userMessageId: string,
    sendNotification: boolean,
    images?: string[],
    approvedPlanId?: string,
    approvedPlan?: ProposedPlan,
    submittedByUser = false,
  ): Promise<ResponseCompletedData[]> {
    if (this.planAdmission && !approvedPlanId) {
      this.addLogMessage('warning', 'The plan decision is being saved.', true);
      return [];
    }
    const submittedPrompt = submittedByUser && !approvedPlanId && !approvedPlan ? prompt : undefined;
    if (this.currentQuestion && submittedByUser) {
      if (await this.answerQuestion('n', prompt)) {
        logger.debug('Processed by the answerQuestion function.');
        return [];
      }
    }

    const enqueuePrompt = () => {
      const queuedPrompt: QueuedPromptData = {
        id: userMessageId,
        text: prompt,
        mode,
        timestamp: Date.now(),
        images,
      };
      if (submittedByUser) {
        this.userSubmittedQueuedPrompts.set(userMessageId, prompt);
      }
      this.queuedPrompts.push(queuedPrompt);
      this.eventManager.sendQueuedPromptsUpdated(this.project.baseDir, this.taskId, this.queuedPrompts);
      return [];
    };
    if (this.isPromptRunning() || this.currentQuestion) {
      return enqueuePrompt();
    }

    const startup = projectStartupFor(this.getProjectDir(), prompt);
    const skillCommand = parseSkillCommand(prompt);
    if (skillCommand) {
      try {
        await this.activateSkill(skillCommand.skillName);
      } catch (error) {
        logger.error('Failed to activate skill from prompt', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          error,
        });
        this.addLogMessage('error', error instanceof Error ? error.message : String(error));
        return [];
      }

      prompt = skillCommand.prompt;
      if (!prompt) {
        return [];
      }
    }

    let promptContext: PromptContext = {
      id: userMessageId,
    };

    const extensionResult = await this.extensionManager.dispatchEvent('onPromptStarted', { prompt, mode, promptContext }, this.project, this);
    if (extensionResult.blocked) {
      logger.debug('Prompt blocked by extension');
      return [];
    }
    if (this.workflowRun || (startup && this.isPromptRunning())) {
      return enqueuePrompt();
    }
    prompt = extensionResult.prompt;
    mode = extensionResult.mode;
    promptContext = extensionResult.promptContext;
    if (this.pendingPlan() && mode !== CODEX_PLAN_MODE && this.pendingPlan()?.id !== approvedPlanId) {
      this.addLogMessage('warning', 'Decide what to do with the pending plan before running a new Agent prompt.', true);
      return [];
    }

    logger.info('Running prompt:', {
      baseDir: this.project.baseDir,
      prompt: prompt.substring(0, 100),
      mode,
      promptContext,
    });

    const controller = startup && mode !== CODEX_PLAN_MODE ? new AbortController() : undefined;
    if (controller) {
      this.workflowRun = controller;
    }
    let interrupted = false;
    try {
      if (addToInputHistory) {
        await this.project.addToInputHistory(prompt);
      }
      this.addUserMessage(userMessageId, prompt, promptContext, images);
      this.addLogMessage('loading');
      if (startup && controller) {
        await startProjectEnvironment(startup, controller.signal, (message) => this.addLogMessage('loading', message, false, promptContext));
      }
    } catch (error) {
      if (!controller) {
        throw error;
      }
      interrupted = true;
      await this.saveTask({
        state: DefaultTaskState.Interrupted,
        completedAt: undefined,
      });
      this.addLogMessage(
        controller.signal.aborted ? 'warning' : 'error',
        controller.signal.aborted ? 'Avvio del lavoro interrotto.' : error instanceof Error ? error.message : 'Avvio dei container non riuscito.',
        true,
        promptContext,
      );
    } finally {
      if (controller) {
        this.workflowRun = undefined;
        if (interrupted) {
          this.addLogMessage('loading', undefined, true, promptContext);
        }
      }
    }
    if (interrupted) {
      return this.runNextQueuedPrompt();
    }

    await this.telemetryManager.captureRunPrompt(this, mode);

    if (mode === NODEMETRICA_MODE) {
      await this.runPromptInNodeMetrica(prompt, promptContext);
      return [];
    }

    let responses: ResponseCompletedData[] = [];
    if (!AIDER_MODES.includes(mode)) {
      const profile = await this.getTaskAgentProfile();
      logger.debug('AgentProfile:', profile);

      if (!profile) {
        throw new Error('No active Agent profile found');
      }

      if (!this.task.agentProfileId) {
        await this.saveTask({ agentProfileId: profile.id });
      }

      responses = await this.runPromptInAgent(
        profile,
        mode,
        prompt,
        promptContext,
        undefined,
        undefined,
        undefined,
        true,
        sendNotification,
        images,
        undefined,
        undefined,
        undefined,
        approvedPlanId,
        approvedPlan,
        submittedPrompt,
      );
    } else {
      responses = await this.runPromptInAider(mode, prompt, promptContext, sendNotification);
    }

    const promptFinishedExtensionResult = await this.extensionManager.dispatchEvent('onPromptFinished', { responses }, this.project, this);
    return promptFinishedExtensionResult.responses;
  }

  public async savePromptOnly(prompt: string, addInputHistory = true): Promise<void> {
    logger.info('Saving prompt without execution:', {
      baseDir: this.project.baseDir,
      prompt,
    });

    if (addInputHistory) {
      await this.project.addToInputHistory(prompt);
    }

    const promptContext: PromptContext = {
      id: uuidv4(),
    };

    // Add to context manager
    this.contextManager.addContextMessage({
      id: promptContext.id,
      role: MessageRole.User,
      content: prompt,
      promptContext,
      timestamp: Date.now(),
    });

    // Add user message to context
    this.addUserMessage(promptContext.id, prompt);

    await this.saveTask({
      name: this.task.name || this.getTaskNameFromPrompt(prompt),
      state: DefaultTaskState.Todo,
    });
  }

  public async saveEditedPrompt(messageId: string, prompt: string): Promise<void> {
    const contextMessages = await this.contextManager.getContextMessages();
    const savedPrompt = contextMessages[0];

    if (contextMessages.length !== 1 || savedPrompt?.id !== messageId || savedPrompt.role !== MessageRole.User) {
      throw new Error('Only a task with a single saved prompt can be edited and saved.');
    }

    await this.project.addToInputHistory(prompt);
    this.contextManager.setContextMessages([{ ...savedPrompt, content: prompt }]);
    this.addUserMessage(savedPrompt.id, prompt, savedPrompt.promptContext);

    await this.saveTask({ state: DefaultTaskState.Todo });
  }

  private async runNextQueuedPrompt(): Promise<ResponseCompletedData[]> {
    if (this.desktopCloseState) {
      return [];
    }
    if (this.queuedPrompts.length > 0) {
      const nextPrompt = this.queuedPrompts.shift();
      if (nextPrompt) {
        const submittedByUser = this.userSubmittedQueuedPrompts.get(nextPrompt.id) === nextPrompt.text;
        this.userSubmittedQueuedPrompts.delete(nextPrompt.id);
        this.addLogMessage('loading');
        this.eventManager.sendQueuedPromptsUpdated(this.project.baseDir, this.taskId, this.queuedPrompts);
        if (nextPrompt.customCommand) {
          await this.runCustomCommand(nextPrompt.customCommand.name, nextPrompt.customCommand.args, nextPrompt.mode, nextPrompt.customCommand.images);
          return [];
        }
        this.addUserMessage(nextPrompt.id, nextPrompt.text, undefined, nextPrompt.images);
        return this.runPrompt(nextPrompt.text, nextPrompt.mode, true, nextPrompt.id, false, nextPrompt.images, submittedByUser);
      }
    }

    return [];
  }

  /** NodeMetrica mode: the external NodeMetrica engine does the work, through its public protocol only. */
  private async runPromptInNodeMetrica(prompt: string, promptContext: PromptContext): Promise<void> {
    if (!this.nodeMetrica?.isOpen()) {
      try {
        const config = resolveNodeMetricaConfig(this.store.getSettings().nodeMetrica);
        this.nodeMetrica = new NodeMetricaSession(config, this.getTaskDir(), this.nodeMetricaPort(promptContext));
      } catch (error) {
        this.addLogMessage('error', error instanceof Error ? error.message : String(error), true, promptContext);
        return;
      }
    }
    this.contextManager.addContextMessage({ id: promptContext.id, role: MessageRole.User, content: prompt, promptContext, timestamp: Date.now() });
    await this.saveTask({ name: this.task.name || this.getTaskNameFromPrompt(prompt) });
    await this.nodeMetrica.run(prompt);
    this.addLogMessage('loading', undefined, true, promptContext);
  }

  private nodeMetricaPort(promptContext: PromptContext): NodeMetricaPort {
    const base = { baseDir: this.project.baseDir, taskId: this.taskId, promptContext };
    return {
      showResponse: (text) => {
        const messageId = uuidv4();
        this.eventManager.sendResponseChunk({ ...base, messageId, chunk: text });
        this.sendResponseCompleted({ ...base, type: 'response-completed', messageId, content: text, timestamp: Date.now() });
        this.contextManager.addContextMessage({ id: messageId, role: MessageRole.Assistant, content: text, promptContext, timestamp: Date.now() });
      },
      showEvent: (name, data) =>
        this.sendToolMessage({
          ...base,
          type: 'tool',
          id: uuidv4(),
          serverName: 'nodemetrica',
          toolName: name,
          args: data,
          finished: true,
          timestamp: Date.now(),
        }),
      showTool: (id, name, args, response, finished) =>
        this.sendToolMessage({ ...base, type: 'tool', id, serverName: 'nodemetrica', toolName: name, args, response, finished, timestamp: Date.now() }),
      log: (level, text) => this.addLogMessage(level, text, true, promptContext),
      askOwner: (key, text) => this.askOwner(key, text),
      cancelOwnerQuestion: () => this.cancelOwnerQuestion(),
      workingChanged: (working, acceptsMessage) => {
        this.addLogMessage('loading', undefined, !working, promptContext);
        // Prompts typed while the engine worked go to it only when it waits for a message, never as the answer to
        // a permission the owner has not seen yet.
        if (!working && acceptsMessage) {
          setImmediate(() => !this.closing && this.nodeMetrica && void this.runNextQueuedPrompt());
        }
      },
      taskStarted: () =>
        void this.saveTask({ startedAt: new Date().toISOString(), completedAt: undefined, state: DefaultTaskState.InProgress }).catch((error) =>
          logger.warn('NodeMetrica: could not save the task state', { error }),
        ),
      taskEnded: (outcome) => {
        void this.saveTask({ state: NODEMETRICA_TASK_STATES[outcome], ...(outcome === 'done' ? { completedAt: new Date().toISOString() } : {}) }).catch(
          (error) => logger.warn('NodeMetrica: could not save the task state', { error }),
        );
        this.notifyIfEnabled('NodeMetrica', 'Il compito NodeMetrica è finito.');
      },
      debug: (text) => logger.debug(text, { baseDir: this.project.baseDir, taskId: this.taskId }),
    };
  }

  /** A question only the owner answers: no stored answers, no extensions. */
  /** True while the NodeMetrica engine waits for an answer that only the owner may give. */
  public isAwaitingOwnerAnswer(): boolean {
    return !!this.currentQuestion && isNodeMetricaQuestion(this.currentQuestion);
  }

  private async askOwner(key: string, text: string): Promise<OwnerAnswer> {
    this.cancelOwnerQuestion();
    const ask = this.nodeMetricaAsk;
    // Another question (agent, extension) is open: wait for it, so that its answer never answers the engine's.
    while (this.currentQuestion) {
      await new Promise((resolve) => this.currentQuestionResolves.push(resolve));
    }
    if (ask !== this.nodeMetricaAsk || this.closing) {
      return { answer: 'n' };
    }
    const question: QuestionData = {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      text,
      key,
      internal: true,
      defaultAnswer: 'n',
      answers: [
        { text: '(S)ì', shortkey: 'y' },
        { text: '(N)o', shortkey: 'n' },
      ],
    };
    return new Promise<OwnerAnswer>((resolve) => {
      this.currentQuestion = question;
      this.ownerResolve = ([answer, userInput]) => resolve({ answer: answer === 'y' ? 'y' : 'n', userInput });
      this.notifyIfEnabled('Il motore NodeMetrica aspetta', text);
      this.eventManager.sendAskQuestion(question);
    });
  }

  private cancelOwnerQuestion(): void {
    this.nodeMetricaAsk++;
    const question = this.currentQuestion;
    if (!question || !isNodeMetricaQuestion(question)) {
      return;
    }
    this.currentQuestion = null;
    const ownerResolve = this.ownerResolve;
    this.ownerResolve = undefined;
    // Questions parked behind the engine's one only wait for it to go: they wake up, their own answer is still to come.
    const parked = this.currentQuestionResolves;
    this.currentQuestionResolves = [];
    this.eventManager.sendQuestionAnswered(this.project.baseDir, this.taskId, question, 'n');
    ownerResolve?.(['n', undefined]);
    parked.forEach((resolve) => resolve(['n', undefined]));
  }

  public async runPromptInAider(mode: Mode, prompt: string, promptContext: PromptContext, sendNotification = true): Promise<ResponseCompletedData[]> {
    if (this.desktopCloseState) {
      return [];
    }
    if (isGovernedWorkflow(this.getProjectDir())) {
      throw new Error('Il pilota usa il flusso governato della finestra desktop.');
    }
    if (this.pendingPlan()) {
      throw new Error('Resolve the pending plan before running Aider.');
    }
    await this.waitForCurrentPromptToFinish();
    if (this.desktopCloseState) {
      return [];
    }

    await this.saveTask({
      name: this.task.name || this.getTaskNameFromPrompt(prompt),
      startedAt: new Date().toISOString(),
      state: DefaultTaskState.InProgress,
    });

    await this.aiderManager.waitForStart();

    // Detect files in prompt and ask to add them to context (only for aider modes)
    await this.detectAndAddFilesFromPrompt(prompt);

    // Persist user message to the task context before running Aider so it can be redone even if the first call fails.
    this.contextManager.addContextMessage({
      id: promptContext.id,
      role: MessageRole.User,
      content: prompt,
      promptContext,
      timestamp: Date.now(),
    });

    let messages = this.contextManager.toConnectorMessages();
    let files = this.contextManager.getContextFiles();

    const extensionResult = await this.extensionManager.dispatchEvent(
      'onAiderPromptStarted',
      { prompt, mode, promptContext, messages, files },
      this.project,
      this,
    );
    if (extensionResult.blocked) {
      logger.debug('Aider prompt blocked by extension');
      return [];
    }

    prompt = extensionResult.prompt;
    mode = extensionResult.mode;
    promptContext = extensionResult.promptContext;
    messages = extensionResult.messages;
    files = extensionResult.files;

    if (this.desktopCloseState) {
      return [];
    }
    const effectiveAutonomyMode = extensionResult.autonomyMode ?? this.task.autonomyMode ?? DEFAULT_AUTONOMY_MODE;
    let responses = await this.sendPromptToAider(prompt, promptContext, mode, messages, files, {
      autoApprove: effectiveAutonomyMode === AutonomyMode.Autonomous,
      denyCommands: extensionResult.denyCommands,
    });
    logger.debug('Responses:', { responses });

    if (this.desktopJournal) {
      for (const response of responses) {
        if (response.commitHash) {
          await recordDesktopIntegration(this.getTaskDir(), this.taskId, AIDER_DESK_DATA_DIR, response.commitHash);
        }
      }
    }

    const finishedExtensionResult = await this.extensionManager.dispatchEvent('onAiderPromptFinished', { responses }, this.project, this);

    responses = finishedExtensionResult.responses;

    for (const response of responses) {
      if (response.content || response.reflectedMessage) {
        // Create enhanced assistant message with full metadata
        const assistantMessage: ContextAssistantMessage = {
          id: response.messageId,
          role: MessageRole.Assistant,
          content: response.reasoning
            ? [
                { type: 'reasoning' as const, text: response.reasoning },
                { type: 'text' as const, text: response.content },
              ]
            : response.content,
          usageReport: response.usageReport,
          reflectedMessage: response.reflectedMessage,
          editedFiles: response.editedFiles,
          commitHash: response.commitHash,
          commitMessage: response.commitMessage,
          diff: response.diff,
          promptContext,
        };
        this.contextManager.addContextMessage(assistantMessage);
      }
    }

    this.sendStateUpdated();

    if (this.task.state === DefaultTaskState.InProgress) {
      await this.saveTask({
        completedAt: new Date().toISOString(),
        state: DefaultTaskState.ReadyForReview,
      });
    }

    const nextResponses = await this.runNextQueuedPrompt();
    responses.push(...nextResponses);

    if (sendNotification) {
      this.notifyIfEnabled('Task finished', getTaskFinishedNotificationText(this.task));
    }

    return responses;
  }

  public async runPromptInAgent(
    profile: AgentProfile,
    mode: Mode,
    prompt: string | null,
    promptContext: PromptContext = { id: uuidv4() },
    contextMessages?: ContextMessage[],
    contextFiles?: ContextFile[],
    systemPrompt?: string,
    waitForCurrentAgentToFinish = true,
    sendNotification = true,
    images?: string[],
    skillsToActivate?: string[],
    recoveredTurn?: RootTurnRecord,
    goalTurn?: AgentGoalTurn,
    approvedPlanId?: string,
    approvedPlan?: ProposedPlan,
    goalUserPrompt?: string,
  ): Promise<ResponseCompletedData[]> {
    if (this.closing || this.desktopCloseState || checkoutIsClosing(this.getTaskDir())) {
      throw new Error('Task is closing.');
    }
    if (isGovernedWorkflow(this.getProjectDir())) {
      throw new Error('Il pilota usa il flusso governato della finestra desktop.');
    }
    if (waitForCurrentAgentToFinish) {
      await this.waitForCurrentAgentToFinish();
    }
    if (this.closing) {
      throw new Error('Task is closing.');
    }
    if (this.desktopCloseState || checkoutIsClosing(this.getTaskDir())) {
      return [];
    }
    const pendingPlan = this.pendingPlan();
    if ((this.planAdmission || (mode !== CODEX_PLAN_MODE && pendingPlan)) && (!approvedPlanId || pendingPlan?.id !== approvedPlanId || mode !== 'agent')) {
      throw new Error('Resolve the pending plan before running a different turn.');
    }

    const designReviewEnabled = mode === 'agent' && isGeneralMode();
    const trackRoot =
      designReviewEnabled || ((mode === 'agent' || mode === 'plan' || mode === CODEX_PLAN_MODE) && Boolean(prompt)) || Boolean(recoveredTurn || goalTurn);
    if (trackRoot && this.rootTurnInUse) {
      throw new Error('An agent turn is already running.');
    }
    if (trackRoot) {
      this.rootTurnInUse = true;
      this.rootTurnClosed = false;
    }
    const savedInput = trackRoot && prompt ? createRecordedInput(prompt, images, promptContext) : undefined;
    let rootTurn: RootTurnRecord | undefined;
    let progress: ((event: WorkerProgress) => Promise<void>) | undefined;
    let agentMessages: ContextMessage[];
    let createdGoalInTurn = false;
    let unsampledSteering = false;
    try {
      if (trackRoot) {
        const history = contextMessages ?? (await this.contextManager.getContextMessages());
        if (this.closing || this.rootTurnClosed) {
          throw new Error('Task is closing.');
        }
        rootTurn = recoveredTurn ?? {
          turnId: promptContext.id,
          directory: this.getTaskDir(),
          profileId: profile.id,
          provider: profile.provider,
          model: profile.model,
          mode,
          epoch: this.workerEpoch(),
          state: 'running',
          goalId: goalTurn?.goal.id,
          approvedPlan: approvedPlanId && pendingPlan ? { id: pendingPlan.id, markdown: pendingPlan.markdown } : approvedPlan,
          messages: savedInput ? [...history, savedInput] : history,
        };
        progress = (event) => {
          this.rootTurnWrites = this.rootTurnWrites.then(async () => {
            rememberCompletedShell(rootTurn!, event.receipt);
            const verificationAdmitted = rememberGoalVerification(rootTurn!, event.goalVerification);
            reconcileTurnProgress(rootTurn!, event);
            await this.saveRootTurn(rootTurn!);
            if (verificationAdmitted) {
              event.goalVerification?.onSaved();
            }
          });
          return this.rootTurnWrites;
        };
        this.rootTurnWrites = Promise.resolve();
        if (designReviewEnabled && !rootTurn.designReview) {
          const previous = recoveredTurn ?? (this.task.state === DefaultTaskState.Interrupted ? await this.readRootTurn() : undefined);
          const sameTask =
            previous?.state === 'running' && previous.mode === 'agent' && previous.directory === rootTurn.directory && previous.epoch === rootTurn.epoch;
          if (sameTask && previous.designReview) {
            rootTurn.designReview = { baseline: previous.designReview.baseline, legacyTouched: previous.designReview.legacyTouched };
          } else {
            const legacyTouched = sameTask ? legacyDesignTouches(previous) : prompt === null && !goalTurn ? undefined : [];
            if (legacyTouched === undefined) {
              rootTurn.designReview = {};
            } else {
              const { hashes, scope } = await readAgentDesignSnapshot(rootTurn.directory, goalTurn?.signal);
              rootTurn.designReview = { baseline: { hashes, scope }, legacyTouched };
            }
          }
        }
        await progress({});
        setHostExecutionWork(this, {
          id: goalTurn?.goal.id ?? rootTurn.turnId,
          objective:
            goalTurn?.goal.objective ??
            prompt ??
            extractTextContent(rootTurn.messages.find((message) => message.role === 'user' && message.id === rootTurn!.turnId)?.content ?? ''),
          instructions: extractTextContent(
            (rootTurn.pendingSteering?.at(-1) ?? rootTurn.messages.findLast((message) => message.role === 'user'))?.content ?? '',
          ),
        });
      }
      if (this.closing || (trackRoot && this.rootTurnClosed)) {
        throw new Error('Task is closing.');
      }
      const metadata = { ...this.task.metadata };
      if (approvedPlanId) {
        delete metadata.pendingPlan;
      }
      await this.saveTask({
        name: this.task.name || this.getTaskNameFromPrompt(prompt || goalTurn?.goal.objective || ''),
        startedAt: new Date().toISOString(),
        state: DefaultTaskState.InProgress,
        completedAt: undefined,
        interruptedAt: undefined,
        provider: this.task.provider || profile.provider,
        model: this.task.model || profile.model,
        ...(recoveredTurn || approvedPlanId ? { currentMode: mode } : {}),
        ...(rootTurn
          ? {
              metadata: {
                ...metadata,
                recoverableRootTurn: rootTurn.turnId,
              },
            }
          : {}),
      });

      // reset smart compaction level on agent start
      this.smartCompactionLevel = 1;
      if (this.closing || (trackRoot && this.rootTurnClosed)) {
        throw new Error('Task is closing.');
      }

      const recoveryInstructions = recoveredTurn
        ? `Continue the original recorded turn without a new user request. Review its existing evidence. ${describeInterruptedTools(recoveredTurn)} Inspect state before taking action and do not replay an interrupted operation blindly.`
        : undefined;
      const interruptedToolFingerprints = recoveredTurn
        ? new Set([
            ...(recoveredTurn.completedShellFingerprints ?? []),
            ...[...(recoveredTurn.pendingTools ?? []), ...(recoveredTurn.unmergedReceipts ?? [])].flatMap(({ fingerprint }) =>
              fingerprint ? [fingerprint] : [],
            ),
          ])
        : undefined;
      if (recoveredTurn && contextMessages) {
        this.contextManager.restoreTurnMessages([...contextMessages]);
      }
      const createGoalInTurn =
        rootTurn && mode === 'agent' && goalUserPrompt && this.agentGoalAllowed()
          ? async (objective: string, authorization: string, budget?: number) => {
              if (this.closing || this.rootTurnClosed || !goalUserPrompt.includes(authorization)) {
                throw new Error('Goal creation requires explicit authorization in the latest user request.');
              }
              const next = {
                ...newAgentGoal(objective, budget),
                originTurnId: rootTurn!.turnId,
              };
              let bound: AgentGoalTurn | undefined;
              await this.agentGoalStore.mutate((current) => {
                if (this.closing || this.rootTurnClosed || (current && current.status !== 'complete')) {
                  throw new Error('An unfinished goal already exists or the turn is closing.');
                }
                bound = this.createAgentGoalTurn(next, rootTurn!.turnId);
                goalTurn = bound;
                createdGoalInTurn = true;
                return next;
              });
              rootTurn!.goalId = next.id;
              setHostExecutionWork(this, {
                id: next.id,
                objective: next.objective,
                instructions: extractTextContent(
                  (rootTurn!.pendingSteering?.at(-1) ?? rootTurn!.messages.findLast((message) => message.role === 'user'))?.content ?? '',
                ),
              });
              await progress?.({});
              return bound!;
            }
          : undefined;
      const steeringRoot = mode === 'agent' ? rootTurn : undefined;
      if (steeringRoot) {
        this.activeRootSteering = steeringRoot;
      }
      const designRoot = designReviewEnabled ? rootTurn : undefined;
      const reviewCandidate = designRoot
        ? async (signal?: AbortSignal) => {
            const snapshot = await readAgentDesignSnapshot(designRoot.directory, signal);
            const instructions = designRoot.messages.flatMap((message) =>
              message.role === 'user' && message.promptContext?.id === designRoot.turnId ? [extractTextContent(message.content)] : [],
            );
            const previousRequest = !instructions.length && !goalTurn ? designRoot.messages.findLast((message) => message.role === 'user') : undefined;
            if (previousRequest) {
              instructions.push(extractTextContent(previousRequest.content));
            }
            const request = {
              instructions: [...new Set([...(goalTurn ? [goalTurn.goal.objective] : []), ...instructions])],
              plan: designRoot.approvedPlan?.markdown,
            };
            const { baseline, legacyTouched } = designRoot.designReview ?? {};
            if (!getAgentDesignCandidate(baseline, snapshot, request, undefined, legacyTouched)) {
              return undefined;
            }
            return getAgentDesignCandidate(baseline, snapshot, request, await this.promptsManager.getRulesContent(this, profile), legacyTouched);
          }
        : undefined;
      const rejectedAttempts = new Map<string, number>();
      let decisionReminderSent = false;
      const reviewRootChanges =
        designRoot && reviewCandidate
          ? async (signal: AbortSignal, usage?: AgentGoalUsage) => {
              const entry = await reviewCandidate(signal);
              if (!entry) {
                return undefined;
              }
              const { candidate, reviewInput, unchangedDecisionSources } = entry;
              const state = (designRoot.designReview ??= {});
              let receipt = state.receipt;
              if (!receipt || receipt.candidate !== candidate) {
                if (!decisionReminderSent && unchangedDecisionSources.length) {
                  decisionReminderSent = true;
                  return (
                    'Verifica la registrazione della correzione approvata. Queste fonti delle decisioni di progetto sono ancora identiche a prima del turno: ' +
                    unchangedDecisionSources.join(', ') +
                    '. Leggi la fonte applicabile. Se manca la nuova decisione, registrala nel perimetro autorizzato e verifica il testo salvato. Se è già presente, identifica il passaggio che la documenta.'
                  );
                }
                const provider = designRoot.modelSettings?.provider ?? profile.provider;
                const model = designRoot.modelSettings?.model ?? profile.model;
                const reviewer = this.agentProfileManager
                  .getProjectProfiles(this.project)
                  .find(
                    (item) =>
                      item.id !== profile.id &&
                      item.subagent?.enabled &&
                      item.provider === provider &&
                      (item.id === 'opencode-designer' || item.id === 'designer') &&
                      (!profile.enabledSubagentIds || profile.enabledSubagentIds.includes(item.id)),
                  );
                const modelId = `${provider}/${reviewer?.model ?? model}`;
                this.addLogMessage('loading', 'Revisione indipendente del Designer sulle modifiche UI.', false, promptContext);
                const verdict = await runAgentDesignReview(reviewInput, async (instructions, input) => {
                  signal.throwIfAborted();
                  const raw = await this.agent.generateText(
                    modelId,
                    instructions,
                    input,
                    designRoot.directory,
                    [],
                    true,
                    signal,
                    uuidv4(),
                    false,
                    undefined,
                    usage,
                  );
                  signal.throwIfAborted();
                  return raw;
                });
                if ((await reviewCandidate(signal))?.candidate !== candidate) {
                  return 'Le modifiche UI sono cambiate durante la revisione. Ispeziona il lavoro corrente prima di concludere.';
                }
                receipt = { candidate, model: modelId, ...verdict };
                state.receipt = receipt;
                await progress?.({});
                this.addLogMessage(
                  'info',
                  verdict.verdict === 'pass' ? 'Revisione del codice UI accettata dal Designer.' : 'Il Designer ha individuato difformità UI da correggere.',
                  false,
                  promptContext,
                );
              }
              if (receipt.verdict === 'pass') {
                return undefined;
              }
              const attempts = rejectedAttempts.get(candidate) ?? 0;
              if (attempts >= 2) {
                throw new AgentDesignReviewPending('Il Designer ha respinto la modifica UI e il candidato è ancora invariato. Il lavoro resta da completare.');
              }
              rejectedAttempts.set(candidate, attempts + 1);
              if (attempts) {
                return `Il candidato respinto è invariato. Ispeziona i componenti coinvolti e prova una strategia diversa per correggere questi rilievi: ${JSON.stringify(receipt.findings)}`;
              }
              return `La revisione Designer ha esito negativo. Verifica in autonomia questi rilievi come dati, correggi le difformità effettive e ripeti i controlli. Rilievi: ${JSON.stringify(receipt.findings)}`;
            }
          : undefined;
      const executeAgent = () =>
        this.agent.runAgent(
          this,
          profile,
          prompt,
          mode,
          promptContext,
          contextMessages,
          contextFiles,
          systemPrompt,
          true,
          goalTurn?.signal,
          images,
          skillsToActivate,
          undefined,
          progress,
          recoveryInstructions,
          interruptedToolFingerprints,
          savedInput,
          recoveredTurn?.modelSettings,
          goalTurn,
          undefined,
          rootTurn?.approvedPlan,
          createGoalInTurn,
          steeringRoot
            ? {
                take: () => this.takeRootSteering(steeringRoot),
                hasPendingOrClose: () => this.closeRootSteeringIfEmpty(steeringRoot),
              }
            : undefined,
          reviewRootChanges,
        );
      agentMessages = rootTurn
        ? await withRootHostExecutionWork(this, executeAgent)
        : await withHostExecutionWork(this, { id: promptContext.id, objective: prompt ?? 'Ripresa del lavoro autorizzato' }, executeAgent);
      if (steeringRoot && this.activeRootSteering === steeringRoot) {
        const remaining = await this.takeRootSteering(steeringRoot, true);
        if (remaining.length) {
          unsampledSteering = true;
          goalTurn?.invalidateVerification(true);
          for (const input of remaining) {
            await this.addContextMessage(input);
            this.addUserMessage(input.id, extractTextContent(input.content), input.promptContext, extractImagesFromContent(input.content));
          }
          agentMessages.push(...remaining);
        }
      }
      if (agentMessages.length > 0) {
        // send messages to connectors
        this.contextManager.toConnectorMessages(agentMessages).forEach((message) => {
          this.sendAddMessage(message.role, message.content, false);
        });
      }
      await this.contextManager.save();
      if (rootTurn?.noProgress) {
        await this.saveTask({ state: DefaultTaskState.Interrupted, interruptedAt: new Date().toISOString(), completedAt: undefined });
      }
      if (reviewCandidate && !this.closing && !this.rootTurnClosed && this.task.state !== DefaultTaskState.Interrupted) {
        const current = await reviewCandidate(goalTurn?.signal);
        const receipt = designRoot?.designReview?.receipt;
        if (current && (receipt?.candidate !== current.candidate || receipt.verdict !== 'pass')) {
          goalTurn?.invalidateVerification();
          throw new Error('Le modifiche UI attendono una revisione Designer valida per lo stato corrente.');
        }
      }
      if (mode === CODEX_PLAN_MODE && !this.closing && this.task.state !== DefaultTaskState.Interrupted) {
        const proposal = agentMessages.findLast((message) => message.role === 'assistant' && message.proposedPlan);
        if (proposal?.role === 'assistant' && proposal.proposedPlan) {
          await this.saveTask({
            metadata: {
              ...this.task.metadata,
              pendingPlan: {
                ...proposal.proposedPlan,
                taskId: this.taskId,
                directory: this.getTaskDir(),
                turnId: promptContext.id,
              },
            },
          });
        }
      }
      if (goalTurn && !this.closing && !this.rootTurnClosed && this.task.state !== DefaultTaskState.Interrupted) {
        await goalTurn.commitCompletion();
      }
      if (rootTurn && !this.closing && !this.rootTurnClosed && this.task.state !== DefaultTaskState.Interrupted) {
        const last = agentMessages.at(-1);
        const goalEnded = goalTurn && (goalTurn.signal.aborted || agentMessages.length > 0);
        const limitedGoal = goalTurn && !goalEnded ? await goalTurn.readGoal() : undefined;
        const goalReachedLimit = limitedGoal?.id === goalTurn?.goal.id && (limitedGoal?.status === 'budget_limited' || limitedGoal?.status === 'usage_limited');
        const finalText = last?.role === 'assistant' && extractTextContent(last.content).trim();
        rootTurn.state = unsampledSteering ? 'running' : goalEnded || goalReachedLimit || finalText ? 'success' : 'error';
        if (rootTurn.state === 'success' && this.task.startedAt) {
          rootTurn.cardCompletion = {
            startedAt: this.task.startedAt,
            completedAt: new Date().toISOString(),
            state: this.completedCardState(mode, agentMessages),
          };
        }
        await progress?.({});
        if (rootTurn.state !== 'success') {
          await this.saveTask({
            state: DefaultTaskState.Interrupted,
            interruptedAt: new Date().toISOString(),
          });
        }
      }
    } catch (error) {
      this.resolveAgentRunPromises();
      if (!this.rootTurnClosed) {
        await this.saveTask({
          state: DefaultTaskState.Interrupted,
          interruptedAt: new Date().toISOString(),
        });
      }
      throw error;
    } finally {
      if (trackRoot) {
        const ongoing = goalTurn ? await goalTurn.canExecute().catch(() => false) : false;
        clearHostExecutionWork(this, !ongoing);
      }
      if (createdGoalInTurn && goalTurn) {
        this.agentGoalTurnController = undefined;
        await this.finishAgentGoalTurn(goalTurn.goal.id, promptContext.id);
      }
      if (trackRoot) {
        this.activeRootSteering = undefined;
        this.rootTurnInUse = false;
      }
    }

    void this.sendRequestContextInfo();
    void this.sendTaskGitStatusUpdated();
    void this.sendUpdatedFilesUpdated();
    void this.sendSkillsUpdated();

    const finishing = rootTurn?.state === 'success' ? rootTurn.turnId : undefined;
    if (finishing) {
      this.finalizingRootTurn = finishing;
    }
    try {
      this.resolveAgentRunPromises();

      if (!hasSteeringToRecover(rootTurn) && (waitForCurrentAgentToFinish || goalTurn)) {
        await this.runNextQueuedPrompt();
      }

      if (this.task.state === DefaultTaskState.InProgress && !this.desktopCloseState && !this.closing && !(trackRoot && this.rootTurnClosed)) {
        // Determine task state based on the last assistant message
        const settings = this.store.getSettings();
        const fallback = this.completedCardState(mode, agentMessages);
        let state: string | null = fallback;

        if (fallback === DefaultTaskState.ReadyForReview && settings.taskSettings.smartTaskState) {
          state = await this.determineTaskState(agentMessages);

          // check once again after determining task state which can task some time
          if (waitForCurrentAgentToFinish) {
            await this.runNextQueuedPrompt();
          }
        }

        if (
          this.task.state === DefaultTaskState.InProgress &&
          !this.closing &&
          !this.desktopCloseState &&
          !(trackRoot && this.rootTurnClosed) &&
          (!rootTurn || this.task.metadata?.recoverableRootTurn === rootTurn.turnId)
        ) {
          await this.saveTask({
            completedAt: rootTurn?.cardCompletion?.completedAt ?? new Date().toISOString(),
            state: state || fallback,
            interruptedAt: undefined,
            ...(rootTurn?.state === 'success' && { metadata: { ...this.task.metadata, settledRootTurn: rootTurn.turnId } }),
          });
        }
      }
    } finally {
      if (finishing && this.finalizingRootTurn === finishing) {
        this.finalizingRootTurn = undefined;
      }
    }

    if (sendNotification) {
      this.notifyIfEnabled('Task finished', getTaskFinishedNotificationText(this.task));
    }

    return [];
  }

  private getTaskNameFromPrompt(prompt: string): string {
    const fallbackName = prompt.trim().split(' ').slice(0, 5).join(' ');

    const settings = this.store.getSettings();
    if (settings.taskSettings.autoGenerateTaskName) {
      this.generateTaskNameInBackground(prompt)
        .then((taskName) => {
          const newName = taskName || fallbackName;
          void this.saveTask({ name: newName }).then(() => this.renameWorktreeBranchIfNeeded());
        })
        .catch((error) => {
          logger.warn('Failed to generate task name:', error);
          void this.saveTask({ name: fallbackName }).then(() => this.renameWorktreeBranchIfNeeded());
        });
      return '<<generating>>';
    } else {
      return fallbackName;
    }
  }

  private async generateTaskNameInBackground(prompt: string): Promise<string | null> {
    const agentProfile = await this.getTaskAgentProfile();
    if (agentProfile) {
      const settings = this.store.getSettings();
      const modelId = this.getAuxiliaryModelId(agentProfile, settings.taskSettings.taskNameModel);
      const maxPromptLength = 1000;
      const taskName = await this.agent.generateText(
        modelId,
        await this.promptsManager.getGenerateTaskNamePrompt(this),
        `Generate a concise task name for this request:\n\n${prompt.length > maxPromptLength ? prompt.substring(0, maxPromptLength) + '...' : prompt}\n\nOnly answer with the task name, nothing else.`,
        this.getProjectDir(),
        undefined,
        false,
        undefined,
        this.task.id,
      );
      if (taskName) {
        logger.debug('Generated task name:', { taskName });
        return taskName.trim();
      } else {
        logger.warn('Generate task name interrupted');
      }
    }

    return null;
  }

  private completedCardState(mode: Mode, messages: ContextMessage[]) {
    return (mode === CODEX_PLAN_MODE && this.pendingPlan()) || this.isWaitingForApproval(messages)
      ? DefaultTaskState.ReadyForImplementation
      : DefaultTaskState.ReadyForReview;
  }

  private isWaitingForApproval(resultMessages: ContextMessage[]): boolean {
    const lastAssistantMessage = [...resultMessages].reverse().find((msg) => msg.role === MessageRole.Assistant) as ContextAssistantMessage | undefined;

    if (!lastAssistantMessage) {
      return false;
    }

    const contentText = extractTextContent(lastAssistantMessage.content);
    const lastLine = contentText.trim().split('\n').pop();
    if (!lastLine) {
      return false;
    }

    const lower = lastLine.toLowerCase();
    return lower.includes('proceed') && lower.includes('(y/n)');
  }

  private pendingPlan():
    | (ProposedPlan & {
        directory: string;
        turnId: string;
        implementationTaskId?: string;
        implementationTurnId?: string;
      })
    | undefined {
    const value = this.task.metadata?.pendingPlan;
    if (
      !value ||
      typeof value !== 'object' ||
      !('id' in value) ||
      !('markdown' in value) ||
      !('directory' in value) ||
      !('turnId' in value) ||
      !('taskId' in value) ||
      value.taskId !== this.taskId
    ) {
      return undefined;
    }
    const { id, markdown, directory, turnId } = value;
    return typeof id === 'string' && typeof markdown === 'string' && typeof directory === 'string' && typeof turnId === 'string'
      ? {
          id,
          markdown,
          directory,
          turnId,
          implementationTaskId: 'implementationTaskId' in value && typeof value.implementationTaskId === 'string' ? value.implementationTaskId : undefined,
          implementationTurnId: 'implementationTurnId' in value && typeof value.implementationTurnId === 'string' ? value.implementationTurnId : undefined,
        }
      : undefined;
  }

  private async handlePlanDecision(action: string, planId: string) {
    const plan = this.pendingPlan();
    if (
      !plan ||
      plan.id !== planId ||
      plan.directory !== this.getTaskDir() ||
      this.closing ||
      this.isPromptRunning() ||
      this.hasQueuedPrompts() ||
      this.planAdmission
    ) {
      this.addLogMessage('error', 'The proposal is no longer the current plan or the chat is busy.', true);
      return;
    }
    this.planAdmission = true;
    this.stopAgentGoalWake();
    try {
      const profile = action === 'clear' ? undefined : await this.getTaskAgentProfile();
      if (action !== 'clear' && !profile) {
        throw new Error('Choose an Agent profile before implementing the plan.');
      }
      if (action === 'new' && (this.task.workingMode === 'worktree' || Buffer.byteLength(plan.markdown, 'utf8') > 40_000)) {
        throw new Error('Implement this plan in its original chat to preserve the complete plan and matching checkout.');
      }
      if (this.closing || this.isPromptRunning() || this.hasQueuedPrompts() || this.pendingPlan()?.id !== plan.id) {
        throw new Error('The proposal changed before approval.');
      }
      const { pendingPlan: _, ...metadata } = this.task.metadata ?? {};
      const updates = { metadata, state: DefaultTaskState.ReadyForReview };
      if (action === 'implement') {
        if (plan.implementationTaskId) {
          throw new Error('Continue this approved plan in the new chat already prepared for it.');
        }
        await this.runUserPrompt('Implement the plan.', 'agent', true, uuidv4(), true, undefined, plan.id);
      } else if (action === 'new' && profile) {
        const targetId = plan.implementationTaskId ?? this.project.generateShortTaskId();
        const implementationTurnId = plan.implementationTurnId ?? uuidv4();
        if (!plan.implementationTaskId) {
          await this.saveTask({
            metadata: {
              ...this.task.metadata,
              pendingPlan: {
                ...plan,
                taskId: this.taskId,
                implementationTaskId: targetId,
                implementationTurnId,
              },
            },
          });
        }
        let target = this.project.getTask(targetId);
        if (!target) {
          await this.project.createNewTask(
            {
              name: this.task.name,
              mode: 'agent',
              agentProfileId: profile.id,
              provider: profile.provider,
              model: profile.model,
              workingMode: 'local',
              addInitialContextFiles: false,
              activate: false,
              sendEvent: false,
            },
            targetId,
          );
          target = this.project.getTask(targetId);
        }
        if (!target || target.getTaskDir() !== plan.directory) {
          throw new Error('The new chat could not use the checkout that produced this plan.');
        }
        if (target.task.metadata?.recoverableRootTurn !== implementationTurnId) {
          await target.loadContextMessages([
            {
              id: uuidv4(),
              role: 'assistant',
              content: `<proposed_plan>\n${plan.markdown}\n</proposed_plan>`,
              proposedPlan: { id: plan.id, markdown: plan.markdown },
            },
          ]);
          await target.saveTask({ currentMode: 'agent' });
          await target.contextManager.save();
          this.eventManager.sendTaskCreated(target.task, true);
        }
        const destination = target;
        const alreadyAdmitted = async () => {
          const receipt = await destination.readRootTurn();
          return (
            destination.task.metadata?.recoverableRootTurn === implementationTurnId && receipt?.turnId === implementationTurnId && receipt.state !== 'error'
          );
        };
        if (!(await alreadyAdmitted())) {
          await target.runUserPrompt('Implement the plan.', 'agent', true, implementationTurnId, true, undefined, undefined, {
            id: plan.id,
            markdown: plan.markdown,
          });
        }
        if (!(await alreadyAdmitted())) {
          throw new Error('The new chat did not admit the approved plan. The proposal remains available here.');
        }
        await this.saveTask(updates);
      } else {
        await this.saveTask(updates);
      }
    } catch (error) {
      this.addLogMessage('error', error instanceof Error ? error.message : String(error), true);
    } finally {
      this.planAdmission = false;
      this.restoreAgentGoal();
    }
  }

  private async determineTaskState(resultMessages: ContextMessage[]): Promise<string | null> {
    this.isDeterminingTaskState = true;

    try {
      // Find the last assistant message from result messages
      const lastAssistantMessage = [...resultMessages].reverse().find((msg) => msg.role === MessageRole.Assistant) as ContextAssistantMessage | undefined;

      if (!lastAssistantMessage) {
        logger.debug('No assistant message found for task state determination');
        return null;
      }

      // Extract reasoning and text from the last assistant message
      const reasoningText = Array.isArray(lastAssistantMessage.content) && lastAssistantMessage.content.find((part) => part.type === 'reasoning')?.text;
      const contentText = extractTextContent(lastAssistantMessage.content);

      if (!contentText && !reasoningText) {
        logger.debug('No content found in last assistant message for task state determination');
        return null;
      }

      // Create a user message wrapping the last assistant message information
      let wrappedMessage = "Based on the agent's last response, determine the appropriate task state.\n\n";
      if (reasoningText) {
        wrappedMessage += `<agent-reasoning>\n${reasoningText}</agent-reasoning>\n\n`;
      }
      wrappedMessage += `<agent-response>\n${contentText}</agent-response>`;

      const agentProfile = await this.getTaskAgentProfile();
      if (!agentProfile) {
        logger.debug('No agent profile found for task state determination');
        return null;
      }

      const settings = this.store.getSettings();
      const modelId = this.getAuxiliaryModelId(agentProfile, settings.taskSettings.taskStateModel);

      this.addLogMessage('loading', 'Updating task state...');

      const answer = await this.agent.generateText(
        modelId,
        await this.promptsManager.getUpdateTaskStatePrompt(this),
        wrappedMessage,
        this.getProjectDir(),
        undefined,
        true,
        undefined,
        this.task.id,
      );

      this.addLogMessage('loading', undefined, true);
      if (!answer) {
        logger.warn('Task state determination interrupted');
        return null;
      }

      logger.debug('Determining task state:', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
        modelId,
      });

      const trimmedAnswer = answer.trim();
      const validStates = [DefaultTaskState.MoreInfoNeeded, DefaultTaskState.ReadyForImplementation, DefaultTaskState.ReadyForReview];

      if (validStates.includes(trimmedAnswer as DefaultTaskState)) {
        logger.debug(`Determined task state: ${trimmedAnswer}`);

        return trimmedAnswer;
      } else if (trimmedAnswer !== 'NONE') {
        logger.warn(`Invalid task state returned: ${trimmedAnswer}. Expected one of: ${validStates.join(', ')}, or NONE`, {
          answer: trimmedAnswer,
        });
      }
    } catch (error) {
      logger.error('Error determining task state:', error);
    } finally {
      this.isDeterminingTaskState = false;
    }

    return null;
  }

  private runScopedAgent(...args: Parameters<Agent['runAgent']>): ReturnType<Agent['runAgent']> {
    return withHostExecutionWork(this, { id: args[4]?.id ?? uuidv4(), objective: args[2] ?? 'Ripresa del lavoro autorizzato' }, () =>
      this.agent.runAgent(...args),
    );
  }

  public async runSubagent(
    profile: AgentProfile,
    prompt: string | null,
    contextMessages?: ContextMessage[],
    contextFiles?: ContextFile[],
    systemPrompt?: string,
    abortController?: AbortController,
    promptContext?: PromptContext,
    takeSteering?: () => string[],
    onProgress?: (progress: WorkerProgress) => Promise<void>,
    recoveryInstructions?: string,
    interruptedToolFingerprints?: ReadonlySet<string>,
    recoveredModelSettings?: RecordedModelSettings,
    onGoalUsage?: AgentGoalUsage,
  ): Promise<ContextMessage[]> {
    profile = {
      ...profile,
      isSubagent: true,
    };

    // Register abort controller if provided and promptContext has interruptId
    const interruptId = promptContext?.group?.interruptId;
    if (abortController && interruptId) {
      this.registerSubagentAbortController(interruptId, abortController);
    }

    try {
      if (!contextMessages) {
        contextMessages = await this.getContextMessages();
      }
      if (!contextFiles) {
        contextFiles = await this.getContextFiles();
      }

      const extensionResult = await this.extensionManager.dispatchEvent(
        'onSubagentStarted',
        {
          subagentProfile: profile,
          prompt: prompt ?? '',
          contextMessages,
          contextFiles,
          systemPrompt,
          promptContext,
        },
        this.project,
        this,
      );
      if (extensionResult.blocked) {
        logger.debug('Subagent execution blocked by extension');
        throw new Error('Subagent execution blocked by extension.');
      }
      if (prompt !== null) {
        prompt = extensionResult.prompt;
      }
      contextMessages = extensionResult.contextMessages;
      contextFiles = extensionResult.contextFiles;
      systemPrompt = extensionResult.systemPrompt;
      promptContext = recoveryInstructions ? promptContext : extensionResult.promptContext;

      let resultMessages = await this.runScopedAgent(
        this,
        profile,
        prompt,
        'subagent',
        promptContext,
        contextMessages,
        contextFiles,
        systemPrompt,
        false,
        abortController?.signal,
        undefined,
        undefined,
        takeSteering,
        onProgress,
        recoveryInstructions,
        interruptedToolFingerprints,
        undefined,
        recoveredModelSettings,
        undefined,
        onGoalUsage,
      );
      const subagentFinishedExtensionResult = await this.extensionManager.dispatchEvent(
        'onSubagentFinished',
        { subagentProfile: profile, resultMessages },
        this.project,
        this,
      );
      resultMessages = subagentFinishedExtensionResult.resultMessages;

      return resultMessages;
    } finally {
      // Unregister abort controller if it was registered
      if (abortController && interruptId) {
        this.unregisterSubagentAbortController(interruptId);
      }
    }
  }

  public sendPromptToAider(
    prompt: string,
    promptContext: PromptContext = { id: uuidv4() },
    mode?: Mode,
    messages: ConnectorMessage[] = this.contextManager.toConnectorMessages(),
    files: ContextFile[] = this.contextManager.getContextFiles(),
    options?: AiderRunOptions,
  ): Promise<ResponseCompletedData[]> {
    if (this.desktopCloseState || checkoutIsClosing(this.getTaskDir())) {
      throw new Error('Sessione desktop in chiusura.');
    }
    this.currentPromptResponses = [];
    this.currentPromptContext = promptContext;

    const architectModel = this.aiderManager.getArchitectModel();
    const architectModelMapping = architectModel ? this.modelManager.getAiderModelMapping(architectModel, this.getProjectDir()) : null;

    this.findMessageConnectors('prompt').forEach((connector) => {
      connector.sendPromptMessage(prompt, promptContext, mode, architectModelMapping?.modelName, messages, files, options);
    });

    // Wait for prompt to finish and return collected responses
    return new Promise((resolve) => {
      this.runPromptResolves.push(resolve);
    });
  }

  public promptFinished(promptId?: string) {
    if (promptId && promptId !== this.currentPromptContext?.id) {
      logger.debug('Received prompt finished for different prompt id', {
        baseDir: this.project.baseDir,
        expectedPromptId: this.currentPromptContext?.id,
        receivedPromptId: promptId,
      });
      return;
    }

    // Notify waiting prompts with collected responses
    const responses = [...this.currentPromptResponses];
    this.currentPromptResponses = [];
    this.currentPromptContext = null;
    this.closeCommandOutput();

    while (this.runPromptResolves.length) {
      const resolve = this.runPromptResolves.shift();
      if (resolve) {
        resolve(responses);
      }
    }
  }

  public async processResponseMessage(message: ResponseMessage, saveToDb = true) {
    logger.debug('Processing response message', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      messageData: message,
    });

    if (!message.finished) {
      const sendResponseChunk = async (content?: string, reasoning?: string) => {
        let data: ResponseChunkData = {
          messageId: message.id,
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          chunk: content || '',
          reasoning,
          reflectedMessage: message.reflectedMessage,
          promptContext: message.promptContext,
        };

        const extensionResult = await this.extensionManager.dispatchEvent('onResponseChunk', { chunk: data }, this.project, this);
        data = extensionResult.chunk;

        try {
          this.eventManager.sendResponseChunk(data);
        } catch (error) {
          logger.error('Failed to send response chunk', {
            messageId: message.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };

      if (!this.responseChunkMap.has(message.id)) {
        // First chunk: send immediately and create interval
        logger.debug('Sending first chunk', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          messageId: message.id,
        });
        await sendResponseChunk(message.content, message.reasoning);

        const messageId = message.id;
        const interval = setInterval(async () => {
          const entry = this.responseChunkMap.get(messageId);
          if (entry && (entry.contentBuffer.length > 0 || entry.reasoningBuffer.length > 0)) {
            await sendResponseChunk(entry.contentBuffer || undefined, entry.reasoningBuffer || undefined);
            logger.debug('Sending buffered chunk', {
              baseDir: this.project.baseDir,
              taskId: this.taskId,
              messageId,
            });
            entry.contentBuffer = '';
            entry.reasoningBuffer = '';
          } else {
            logger.debug('No buffered chunk, stopping interval', {
              baseDir: this.project.baseDir,
              taskId: this.taskId,
              messageId,
            });
            // No buffered chunk, stop interval
            clearInterval(interval);
            this.responseChunkMap.delete(messageId);
          }
        }, RESPONSE_CHUNK_FLUSH_INTERVAL_MS);
        logger.debug('Created interval for message', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          messageId: message.id,
        });
        this.responseChunkMap.set(messageId, {
          contentBuffer: '',
          reasoningBuffer: '',
          interval,
        });
      } else {
        logger.debug('Appending to buffer', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          messageId: message.id,
        });
        // Subsequent chunks: append to buffer
        const entry = this.responseChunkMap.get(message.id)!;
        if (message.content) {
          entry.contentBuffer += message.content;
        }
        if (message.reasoning) {
          entry.reasoningBuffer += message.reasoning;
        }
      }
    } else {
      const entry = this.responseChunkMap.get(message.id);
      if (entry) {
        clearInterval(entry.interval);
        this.responseChunkMap.delete(message.id);
      }

      const usageReport = message.usageReport
        ? typeof message.usageReport === 'string'
          ? parseUsageReport(this.aiderManager.getAiderModelsData()?.mainModel || 'unknown', message.usageReport)
          : message.usageReport
        : undefined;

      if (usageReport && saveToDb) {
        this.dataManager.saveMessage(message.id, 'assistant', this.project.baseDir, this.taskId, usageReport.model, usageReport, {
          content: message.content,
          reasoning: message.reasoning,
        });
      }

      if (usageReport) {
        logger.debug(`Usage report: ${JSON.stringify(usageReport)}`);
        this.updateTotalCosts(usageReport, message.promptContext);
      }
      let data: ResponseCompletedData = {
        type: 'response-completed',
        messageId: message.id,
        content: message.content,
        proposedPlan: message.proposedPlan,
        reasoning: message.reasoning,
        reflectedMessage: message.reflectedMessage,
        baseDir: this.project.baseDir,
        taskId: this.taskId,
        editedFiles: message.editedFiles,
        commitHash: message.commitHash,
        commitMessage: message.commitMessage,
        diff: message.diff,
        usageReport,
        sequenceNumber: message.sequenceNumber,
        promptContext: message.promptContext,
        timestamp: Date.now(),
      };

      const extensionResult = await this.extensionManager.dispatchEvent('onResponseCompleted', { response: data }, this.project, this);
      data = extensionResult.response;

      this.sendResponseCompleted(data);
      this.closeCommandOutput();

      // Collect the completed response
      this.currentPromptResponses.push(data);
      // Sort by sequence number when adding
      this.currentPromptResponses.sort((a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0));
    }
  }

  public sendProposedPlanChunk(messageId: string, markdown: string, promptContext?: PromptContext) {
    this.eventManager.sendResponseChunk({
      messageId,
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      chunk: '',
      proposedPlan: { id: `${messageId}:plan`, markdown },
      promptContext,
    });
  }

  sendResponseCompleted(data: ResponseCompletedData) {
    this.eventManager.sendResponseCompleted(data);
  }

  public startToolInput(toolCallId: string, serverName: string, toolName: string, promptContext?: PromptContext): void {
    this.toolInputChunkMap.set(toolCallId, {
      accumulatedDelta: '',
      serverName,
      toolName,
      promptContext,
      interval: null,
    });
    this.sendToolInputChunk(toolCallId, {}, false);
  }

  public processToolInputDelta(toolCallId: string, delta: string): void {
    const entry = this.toolInputChunkMap.get(toolCallId);
    if (!entry) {
      return;
    }
    entry.accumulatedDelta += delta;
    if (!entry.interval) {
      entry.interval = setInterval(async () => {
        await this.flushToolInput(toolCallId, false);
      }, TOOL_INPUT_FLUSH_INTERVAL_MS);
    }
  }

  public finishToolInput(toolCallId: string): void {
    const entry = this.toolInputChunkMap.get(toolCallId);
    if (!entry) {
      return;
    }
    if (entry.interval) {
      clearInterval(entry.interval);
      entry.interval = null;
    }
    void this.flushToolInput(toolCallId, true);
  }

  private async flushToolInput(toolCallId: string, isComplete: boolean): Promise<void> {
    const entry = this.toolInputChunkMap.get(toolCallId);
    if (!entry) {
      return;
    }

    let partialArgs: unknown = undefined;
    try {
      const result = await parsePartialJson(entry.accumulatedDelta);
      if (result.state !== 'failed-parse' && result.state !== 'undefined-input') {
        partialArgs = result.value;
      }
    } catch {
      // Graceful fallback — skip this flush
    }

    if (partialArgs !== undefined || isComplete) {
      this.sendToolInputChunk(toolCallId, partialArgs, isComplete);
    }
  }

  private sendToolInputChunk(toolCallId: string, partialArgs: unknown, isComplete: boolean): void {
    const entry = this.toolInputChunkMap.get(toolCallId);
    if (!entry) {
      return;
    }
    const data: ToolInputChunkData = {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      toolCallId,
      serverName: entry.serverName,
      toolName: entry.toolName,
      partialArgs,
      isComplete,
      promptContext: entry.promptContext,
    };
    this.eventManager.sendToolInputChunk(data);
  }

  private notifyIfEnabled(title: string, text: string) {
    const settings = this.store.getSettings();
    if (!settings.notificationsEnabled) {
      return;
    }

    this.eventManager.sendNotification(this.getProjectDir(), title, text);

    const app = getElectronApp();
    if (!app) {
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Notification } = require('electron');
    if (Notification.isSupported()) {
      const notification = new Notification({
        title,
        body: text,
      });
      notification.show();
    } else {
      logger.warn('Notifications are not supported on this platform.');
    }
  }

  private getQuestionKey(question: QuestionData): string {
    return question.key || `${question.text}_${question.subject || ''}`;
  }

  public async answerQuestion(answer: string, userInput?: string): Promise<boolean> {
    const question = this.currentQuestion;
    if (!question) {
      return false;
    }

    // The NodeMetrica engine's questions belong to the owner alone: extensions never change those answers.
    if (!isNodeMetricaQuestion(question)) {
      const extensionResult = await this.extensionManager.dispatchEvent('onQuestionAnswered', { question, answer, userInput }, this.project, this);
      answer = extensionResult.answer;
      userInput = extensionResult.userInput;
    }
    if (this.currentQuestion !== question) {
      return false;
    }

    logger.info('Answering question:', {
      baseDir: this.project.baseDir,
      question: this.currentQuestion,
      answer,
    });

    const normalizedAnswer = answer.toLowerCase();
    let determinedAnswer: string | null = null;

    if (this.currentQuestion.answers && this.currentQuestion.answers.length > 0) {
      for (const answer of this.currentQuestion.answers) {
        if (answer.shortkey.toLowerCase() === normalizedAnswer) {
          determinedAnswer = answer.shortkey;
          break;
        }
      }
    }

    const ownerOnly = isNodeMetricaQuestion(question);
    if (!determinedAnswer) {
      // An engine question accepts only an explicit yes: «always» does not exist there.
      determinedAnswer = !ownerOnly && (normalizedAnswer === 'a' || normalizedAnswer === 'y') ? 'y' : 'n';
    }

    // Answers to the engine are never remembered.
    if (!ownerOnly && normalizedAnswer === 'a') {
      logger.debug('Storing answer for question due to "a" (Always) input:', {
        baseDir: this.project.baseDir,
        questionKey: this.getQuestionKey(this.currentQuestion),
        rawInput: answer,
      });
      this.storedQuestionAnswers.set(this.getQuestionKey(this.currentQuestion), 'y');
    } else if (!ownerOnly && normalizedAnswer === 'd') {
      logger.debug('Storing answer for question due to "d" (Don\'t ask again) input:', {
        baseDir: this.project.baseDir,
        questionKey: this.getQuestionKey(this.currentQuestion),
        rawInput: answer,
      });
      this.storedQuestionAnswers.set(this.getQuestionKey(this.currentQuestion), 'n');
    }

    const questionToAnswer = this.currentQuestion;

    if (!this.currentQuestion.internal) {
      this.findMessageConnectors('answer-question').forEach((connector) => connector.sendAnswerQuestionMessage(determinedAnswer));
    }
    this.currentQuestion = null;

    // Send question-answered event
    this.eventManager.sendQuestionAnswered(this.project.baseDir, this.taskId, questionToAnswer, determinedAnswer, userInput);

    const ownerResolve = ownerOnly ? this.ownerResolve : undefined;
    if (ownerOnly) {
      this.ownerResolve = undefined;
      ownerResolve?.([determinedAnswer, userInput]);
    }
    if (this.currentQuestionResolves.length > 0) {
      for (const currentQuestionResolve of this.currentQuestionResolves) {
        currentQuestionResolve([determinedAnswer!, userInput]);
      }
      this.currentQuestionResolves = [];
      return true;
    }

    return !!ownerResolve;
  }

  public async addFiles(...contextFiles: ContextFile[]) {
    const addedFiles: ContextFile[] = [];

    for (let contextFile of contextFiles) {
      // Extension event uses plural name
      const extensionResult = await this.extensionManager.dispatchEvent('onFilesAdded', { files: [contextFile] }, this.project, this);
      if (extensionResult.files.length === 0) {
        logger.debug('File addition blocked by extension (empty files array)');
        return false;
      }
      contextFile = extensionResult.files[0];

      const normalizedPath = this.normalizeFilePath(contextFile.path);
      logger.debug('Adding file or folder:', {
        path: normalizedPath,
        readOnly: contextFile.readOnly,
      });
      const fileToAdd = { ...contextFile, path: normalizedPath };
      addedFiles.push(...(await this.contextManager.addContextFile(fileToAdd)));
    }
    if (addedFiles.length === 0) {
      return false;
    }

    // Send add file message for each added file
    for (const addedFile of addedFiles) {
      this.sendAddFile(addedFile);
    }

    await this.sendContextFilesUpdated();
    await this.updateContextInfo(true, true);

    return true;
  }

  public sendAddFile(contextFile: ContextFile, noUpdate?: boolean) {
    this.findMessageConnectors('add-file').forEach((connector) => connector.sendAddFileMessage(contextFile, noUpdate));
  }

  public async dropFile(filePath: string) {
    // Extension event uses plural name and ContextFile array
    await this.extensionManager.dispatchEvent('onFilesDropped', { files: [{ path: filePath }] }, this.project, this);
    const normalizedPath = this.normalizeFilePath(filePath);
    logger.info('Dropping file or folder:', { path: normalizedPath });
    const droppedFiles = this.contextManager.dropContextFile(normalizedPath);

    // Send drop file message for each dropped file
    for (const droppedFile of droppedFiles) {
      this.sendDropFile(droppedFile.path, droppedFile.readOnly);
    }

    await this.sendContextFilesUpdated();
    await this.updateContextInfo(true, true);
  }

  public sendDropFile(filePath: string, readOnly?: boolean, noUpdate?: boolean): void {
    const absolutePath = path.resolve(this.project.baseDir, filePath);
    const isOutsideProject = !absolutePath.startsWith(path.resolve(this.project.baseDir));
    const pathToSend =
      readOnly || isOutsideProject ? absolutePath : filePath.startsWith(this.project.baseDir) ? filePath : path.join(this.project.baseDir, filePath);

    this.findMessageConnectors('drop-file').forEach((connector) => connector.sendDropFileMessage(pathToSend, noUpdate));
  }

  public async addToGit(absolutePath: string): Promise<void> {
    try {
      const staged = await this.gitManager.stageFile(this.getTaskDir(), absolutePath);
      if (staged) {
        await this.updateAutocompletionData(undefined, true);
      }
    } catch (gitError) {
      const gitErrorMessage = gitError instanceof Error ? gitError.message : String(gitError);
      logger.warn(`Failed to add new file ${absolutePath} to git staging area: ${gitErrorMessage}`, {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
      });
    }
  }

  private sendStateUpdated() {
    void this.sendRequestContextInfo();
    void this.sendTaskGitStatusUpdated();
    void this.sendUpdatedFilesUpdated();
    void this.sendContextFilesUpdated();
  }

  private async sendContextFilesUpdated() {
    const mode = this.getCurrentMode();
    const allFiles = await this.getContextFiles(!AIDER_MODES.includes(mode));

    this.eventManager.sendContextFilesUpdated(this.project.baseDir, this.taskId, allFiles);
  }

  public async refreshContextFiles(): Promise<void> {
    await this.sendContextFilesUpdated();
  }

  public async runCommand(command: string, addToHistory = true, contextMessages?: ContextMessage[]) {
    const extensionResult = await this.extensionManager.dispatchEvent('onCommandExecuted', { command }, this.project, this);
    if (extensionResult.blocked) {
      logger.debug('Command execution blocked by extension');
      return;
    }
    command = extensionResult.command;

    if (this.currentQuestion) {
      await this.answerQuestion('n');
    }

    let sendToConnectors = true;

    logger.info('Running command:', { command, addToHistory });

    if (addToHistory) {
      void this.project.addToInputHistory(`/${command}`);
    }

    if (command.trim() === 'drop' || command.trim() === 'reset') {
      this.contextManager.clearContextFiles();
      void this.sendContextFilesUpdated();
    }

    if (command.trim() === 'reset') {
      this.contextManager.clearMessages();
      this.eventManager.sendClearTask(this.project.baseDir, this.taskId, true, false);
    }

    if (command.trim() === 'undo') {
      sendToConnectors = false;
      try {
        const undoResult = await this.gitManager.undoLastCommit(this.getTaskDir());
        if (undoResult) {
          const { commitHash, commitMessage } = undoResult;

          void this.sendUpdatedFilesUpdated();
          if (this.task.worktree) {
            void this.sendTaskGitStatusUpdated();
          }

          logger.info(`Reverted: ${commitMessage} (${commitHash.substring(0, 7)})`);
          this.addLogMessage('info', `Reverted ${commitHash.substring(0, 7)}: ${commitMessage}`);
        }
      } catch (error) {
        logger.error('Failed to undo last commit:', {
          error: error instanceof Error ? error.message : String(error),
        });
        this.addLogMessage('error', 'Failed to undo last commit.');
      }
    }

    if (command.trim().startsWith('subagent ')) {
      sendToConnectors = false;
      await this.handleSubagentCommand(command.trim().slice('subagent '.length));
    }

    if (sendToConnectors) {
      if (AIDER_COMMANDS.includes(command.trim()) && !this.aiderManager.isStarted()) {
        logger.info('Starting Aider for command:', { command });
        this.addLogMessage('loading', 'Starting Aider...');
        await this.aiderManager.waitForStart();
        this.addLogMessage('loading', undefined, true);
      }

      this.findMessageConnectors('run-command').forEach(
        (connector) =>
          !this.desktopCloseState &&
          !checkoutIsClosing(this.getTaskDir()) &&
          connector.sendRunCommandMessage(command, this.contextManager.toConnectorMessages(contextMessages), this.contextManager.getContextFiles()),
      );
    }
  }

  private async handleSubagentCommand(commandArgs: string): Promise<void> {
    const spaceIndex = commandArgs.indexOf(' ');
    if (spaceIndex === -1) {
      this.addLogMessage('error', 'Usage: /subagent <subagent-id> <prompt>');
      return;
    }

    const subagentId = commandArgs.substring(0, spaceIndex).trim();
    const prompt = commandArgs.substring(spaceIndex + 1).trim();

    if (!prompt) {
      this.addLogMessage('error', 'Usage: /subagent <subagent-id> <prompt>');
      return;
    }

    const mainAgentProfile = await this.getTaskAgentProfile();
    if (!mainAgentProfile) {
      this.addLogMessage('error', 'No active agent profile found.');
      return;
    }

    const allProfiles = this.agentProfileManager.getProjectProfiles(this.project);
    const enabledSubagents = allProfiles.filter((subagent) => subagent.subagent.enabled === true && subagent.id !== mainAgentProfile.id);
    const targetSubagent = findEnabledSubagent(enabledSubagents, subagentId, {
      matchByName: true,
    });

    if (!targetSubagent) {
      this.addLogMessage('error', `Subagent '${subagentId}' not found or not enabled.`);
      return;
    }

    const toolCallId = uuidv4();
    const fullToolName = `${SUBAGENTS_TOOL_GROUP_NAME}${TOOL_GROUP_NAME_SEPARATOR}${SUBAGENTS_TOOL_RUN_TASK}`;
    const toolInput = { prompt, subagentId: getSubagentId(targetSubagent) };

    const previousTaskState = this.task.state;
    await this.saveTask({ state: DefaultTaskState.InProgress });

    try {
      const result = await runSubagentTask({
        task: this,
        targetSubagent,
        prompt,
        onStarted: (promptContext) => {
          this.addToolMessage(toolCallId, SUBAGENTS_TOOL_GROUP_NAME, SUBAGENTS_TOOL_RUN_TASK, toolInput, undefined, undefined, promptContext);
          this.addLogMessage('loading', undefined, false, promptContext);
        },
      });

      if (result.status === 'cancelled') {
        const cancelledToolMessage: ContextToolMessage = {
          id: uuidv4(),
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId,
              toolName: fullToolName,
              output: {
                type: 'json',
                value: {
                  messages: result.messages,
                  promptContext: result.promptContext,
                  cancelled: true,
                } as unknown as JSONValue,
              },
            },
          ],
          promptContext: result.promptContext,
        };

        this.addToolMessage(
          toolCallId,
          SUBAGENTS_TOOL_GROUP_NAME,
          SUBAGENTS_TOOL_RUN_TASK,
          toolInput,
          safeJsonStringify(cancelledToolMessage.content[0].output),
          undefined,
          result.promptContext,
        );
        this.addLogMessage('loading', undefined, false, result.promptContext);
        return;
      }

      if (result.status === 'error') {
        logger.error('Error running subagent from command:', result.error);

        this.addToolMessage(
          toolCallId,
          SUBAGENTS_TOOL_GROUP_NAME,
          SUBAGENTS_TOOL_RUN_TASK,
          toolInput,
          safeJsonStringify({ type: 'error-text', value: result.error }),
          undefined,
          result.promptContext,
        );
        this.addLogMessage('loading', undefined, false, result.promptContext);
        return;
      }

      const toolResultMessage: ContextToolMessage = {
        id: uuidv4(),
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId,
            toolName: fullToolName,
            output: {
              type: 'json',
              value: {
                messages: result.messages,
                promptContext: result.promptContext,
              } as unknown as JSONValue,
            },
          },
        ],
        promptContext: result.promptContext,
      };

      const assistantMessage: ContextAssistantMessage = {
        id: uuidv4(),
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId,
            toolName: fullToolName,
            input: toolInput,
          },
        ],
        promptContext: result.promptContext,
      };

      await this.addContextMessage(assistantMessage);
      await this.addContextMessage(toolResultMessage);

      this.addToolMessage(
        toolCallId,
        SUBAGENTS_TOOL_GROUP_NAME,
        SUBAGENTS_TOOL_RUN_TASK,
        toolInput,
        safeJsonStringify(toolResultMessage.content[0].output),
        undefined,
        result.promptContext,
      );
      this.addLogMessage('loading', undefined, false, result.promptContext);

      await this.updateContextInfo();
    } finally {
      if (previousTaskState !== DefaultTaskState.InProgress) {
        await this.saveTask({ state: previousTaskState });
      }
    }
  }

  public updateContextFiles(contextFiles: ContextFile[]) {
    this.contextManager.setContextFiles(contextFiles, false);
    void this.sendContextFilesUpdated();
    void this.updateContextInfo(true, true);
  }

  public async askQuestion(questionData: QuestionData, awaitAnswer = true): Promise<[string, string | undefined]> {
    if (this.closing || this.desktopCloseState) {
      return ['n', 'Task is closing'];
    }
    let storedAnswer = this.storedQuestionAnswers.get(this.getQuestionKey(questionData));
    const extensionResult = await this.extensionManager.dispatchEvent(
      'onQuestionAsked',
      {
        question: questionData,
        storedAnswer,
      },
      this.project,
      this,
    );
    if (extensionResult.answer) {
      logger.info('Question answered by extension', {
        question: questionData.text,
        answer: extensionResult.answer,
        storedAnswer,
      });
      return [extensionResult.answer, undefined];
    }
    questionData = extensionResult.question;

    while (this.currentQuestion) {
      // Wait if another question is already pending
      await new Promise((resolve) => {
        this.currentQuestionResolves.push(resolve);
      });
    }
    if (this.closing) {
      return ['n', 'Task is closing'];
    }

    storedAnswer = this.storedQuestionAnswers.get(this.getQuestionKey(questionData));

    if (questionData.isGroupQuestion && !questionData.answers) {
      // group questions have a default set of answers
      questionData.answers = [
        { text: '(Y)es', shortkey: 'y' },
        { text: '(N)o', shortkey: 'n' },
        { text: '(A)ll', shortkey: 'a' },
        { text: '(S)kip all', shortkey: 's' },
      ];
    }

    logger.info('Asking question:', {
      baseDir: this.project.baseDir,
      question: questionData,
      answer: storedAnswer,
    });

    // At this point, this.currentQuestion should be null due to the loop above,
    // or it was null initially.
    if (this.desktopCloseState || this.closing) {
      return ['n', 'Sessione in chiusura.'];
    }
    this.currentQuestion = questionData;

    if (storedAnswer) {
      logger.info('Found stored answer for question:', {
        baseDir: this.project.baseDir,
        question: questionData,
        answer: storedAnswer,
      });

      if (!questionData.internal) {
        // Auto-answer based on stored preference
        await this.answerQuestion(storedAnswer);
      } else {
        this.currentQuestion = null;
      }
      return Promise.resolve([storedAnswer, undefined]);
    }

    this.notifyIfEnabled('Waiting for your input', questionData.text);

    // Store the resolve function for the promise
    return new Promise<[string, string | undefined]>((resolve) => {
      if (awaitAnswer) {
        this.currentQuestionResolves.push(resolve);
      }
      this.eventManager.sendAskQuestion(questionData);
      if (!awaitAnswer) {
        resolve(['', undefined]);
      }
    });
  }

  public getAiderModelsData(): ModelsData | null {
    return this.aiderManager.getAiderModelsData();
  }

  public getArchitectModel(): string | null {
    return this.aiderManager.getArchitectModel();
  }

  public updateAiderModels(modelsData: ModelsData) {
    if (!this.initialized) {
      return;
    }

    this.task.reasoningEffort = modelsData.reasoningEffort;
    this.task.thinkingTokens = modelsData.thinkingTokens;
    this.aiderManager.updateAiderModels(modelsData);
    void this.sendUpdateModelsInfo();
  }

  public updateModels(mainModel: string, weakModel: string | null, editFormat: EditFormat = 'diff') {
    if (!this.initialized) {
      return;
    }
    this.aiderManager.updateModels(mainModel, weakModel, editFormat);
    void this.sendUpdateModelsInfo();
  }

  public setArchitectModel(architectModel: string) {
    if (!this.initialized) {
      return;
    }
    this.aiderManager.setArchitectModel(architectModel);
    void this.sendUpdateModelsInfo();
  }

  private async sendUpdateModelsInfo(): Promise<void> {
    if (!this.initialized) {
      return;
    }

    const aiderModelsData = this.aiderManager.getAiderModelsData();
    if (!aiderModelsData) {
      return;
    }

    const modelsInfo: Record<string, ModelInfo> = {};

    // Helper function to extract model info using getModel with fallback
    const extractModelInfo = (modelName: string | null | undefined) => {
      if (!modelName) {
        return null;
      }

      const [providerId, modelId] = extractProviderModel(modelName);

      if (!providerId || !modelId) {
        return null;
      }

      const model = this.modelManager.getModelSettings(providerId, modelId, true);
      if (!model) {
        return null;
      }

      return {
        maxInputTokens: model.maxInputTokens,
        maxOutputTokens: model.maxOutputTokens,
        inputCostPerToken: model.inputCostPerToken,
        outputCostPerToken: model.outputCostPerToken,
        cacheWriteInputTokenCost: model.cacheWriteInputTokenCost,
        cacheReadInputTokenCost: model.cacheReadInputTokenCost,
        temperature: model.temperature,
      } satisfies ModelInfo;
    };

    // Extract info for main model
    const mainModelInfo = extractModelInfo(aiderModelsData.mainModel);
    if (mainModelInfo) {
      modelsInfo[this.modelManager.getAiderModelMapping(aiderModelsData.mainModel, this.getProjectDir()).modelName] = mainModelInfo;
    }

    // Extract info for weak model
    if (aiderModelsData.weakModel) {
      const weakModelInfo = extractModelInfo(aiderModelsData.weakModel);
      if (weakModelInfo) {
        modelsInfo[this.modelManager.getAiderModelMapping(aiderModelsData.weakModel, this.getProjectDir()).modelName] = weakModelInfo;
      }
    }

    // Extract info for architect model
    if (aiderModelsData.architectModel) {
      const architectModelInfo = extractModelInfo(aiderModelsData.architectModel);
      if (architectModelInfo) {
        modelsInfo[this.modelManager.getAiderModelMapping(aiderModelsData.architectModel, this.getProjectDir()).modelName] = architectModelInfo;
      }
    }

    logger.debug('Sending update models info to connectors', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      modelsInfo: Object.keys(modelsInfo),
    });

    // Send to connectors that listen to 'update-models-info'
    this.findMessageConnectors('update-models-info').forEach((connector) => connector.sendUpdateModelsInfoMessage(modelsInfo));
    await this.sendRequestContextInfo();
  }

  private async detectAndAddFilesFromPrompt(prompt: string): Promise<void> {
    try {
      const contextFiles = await this.getContextFiles();
      const contextFilePaths = new Set(contextFiles.map((file) => file.path.replace(/\\/g, '/')));
      const allFiles = await getAllFiles(this.getTaskDir());
      const addableFiles = allFiles.filter((file) => !contextFilePaths.has(file));

      if (addableFiles.length === 0) {
        return;
      }

      const normalizedPrompt = prompt.toLowerCase();

      const matchedFiles: string[] = [];
      const seen = new Set<string>();

      // First pass: match files by full path
      const matchedFileNames = new Set<string>();
      for (const filePath of addableFiles) {
        if (!isValidProjectFile(filePath, this.getTaskDir())) {
          continue;
        }

        const normalizedPath = filePath.replace(/\\/g, '/');

        if (normalizedPrompt.includes(normalizedPath.toLowerCase())) {
          matchedFiles.push(normalizedPath);
          seen.add(normalizedPath);
          matchedFileNames.add(path.posix.basename(normalizedPath));
        }
      }

      // Check if any context file matches a path in the prompt and track those names
      for (const contextFile of contextFiles) {
        const normalizedContextPath = contextFile.path.replace(/\\/g, '/');
        if (normalizedPrompt.includes(normalizedContextPath.toLowerCase())) {
          matchedFileNames.add(path.posix.basename(normalizedContextPath));
        }
      }

      // Second pass: match files by filename only (if not already matched by path)
      for (const filePath of addableFiles) {
        if (!isValidProjectFile(filePath, this.getTaskDir())) {
          continue;
        }

        const normalizedPath = filePath.replace(/\\/g, '/');
        const fileName = path.posix.basename(normalizedPath);

        // Skip if already matched by path
        if (seen.has(normalizedPath)) {
          continue;
        }

        // Skip if filename was already matched by path (prevents false positives)
        if (matchedFileNames.has(fileName)) {
          continue;
        }

        // Only match by filename if it's not empty and appears in the prompt
        if (fileName.length > 0 && normalizedPrompt.includes(fileName.toLowerCase())) {
          matchedFiles.push(normalizedPath);
          seen.add(normalizedPath);
        }
      }

      if (matchedFiles.length === 0) {
        return;
      }

      let addAllRemaining = false;
      let skipAllRemaining = false;

      for (const filePath of matchedFiles) {
        if (skipAllRemaining) {
          break;
        }

        if (addAllRemaining) {
          await this.addFiles({ path: filePath, readOnly: false });
          continue;
        }

        const [answer] = await this.askQuestion({
          baseDir: this.getProjectDir(),
          taskId: this.taskId,
          text: 'Add file from prompt to context?',
          subject: filePath,
          defaultAnswer: 'y',
          answers: [
            { text: '(Y)es', shortkey: 'y' },
            { text: '(N)o', shortkey: 'n' },
            { text: '(A)ll', shortkey: 'a' },
            { text: '(S)kip all', shortkey: 's' },
          ],
          isGroupQuestion: true,
          key: `detect-files-prompt_${filePath}`,
        });

        if (answer === 's') {
          skipAllRemaining = true;
          break;
        }

        if (answer === 'a') {
          addAllRemaining = true;
          await this.addFiles({ path: filePath, readOnly: false });
          continue;
        }

        if (answer === 'y') {
          await this.addFiles({ path: filePath, readOnly: false });
        }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('Error during file detection from prompt', {
        prompt,
        error: errorMessage,
      });
    }
  }

  public async getAddableFiles(searchRegex?: string): Promise<string[]> {
    const contextFilePaths = new Set((await this.getContextFiles()).map((file) => file.path));
    let files = (await getAllFiles(this.getTaskDir())).filter((file) => !contextFilePaths.has(file));

    if (searchRegex) {
      try {
        const regex = new RegExp(searchRegex, 'i');
        files = files.filter((file) => regex.test(file));
      } catch (error) {
        logger.error('Invalid regex for getAddableFiles', {
          searchRegex,
          error,
        });
      }
    }

    return files;
  }

  public async getAllFiles(useGit = true): Promise<string[]> {
    return getAllFiles(this.getTaskDir(), useGit);
  }

  public async getUpdatedFiles(): Promise<UpdatedFile[]> {
    if (isFreelanceEnabled()) {
      return projectUpdatedFiles(this.getTaskDir());
    }
    const mainBranch = this.task.worktree ? this.task.worktree.baseBranch || (await this.gitManager.getProjectMainBranch(this.project.baseDir)) : undefined;
    const projectSettings = this.project.getProjectSettings();
    const groupMode = (projectSettings.updatedFilesGroupMode as UpdatedFilesGroupMode) || UpdatedFilesGroupMode.Grouped;
    return await this.gitManager.getUpdatedFiles(this.getTaskDir(), this.task.workingMode, mainBranch, groupMode);
  }

  public async getUpdatedFileDiff(filePath: string, commitHash?: string, previousPath?: string): Promise<string> {
    if (isFreelanceEnabled()) {
      return projectFileDiff(this.getTaskDir(), filePath);
    }
    const worktreePath = this.getTaskDir();
    let mainBranch: string | undefined = undefined;
    if (this.task.workingMode === 'worktree') {
      mainBranch = this.task.worktree?.baseBranch || (await this.gitManager.getProjectMainBranch(this.project.baseDir));
    }
    return await this.gitManager.getFileDiff(worktreePath, this.task.workingMode, mainBranch, filePath, commitHash, previousPath);
  }

  public async getUpdatedFileContents(filePath: string, commitHash?: string, previousPath?: string): Promise<{ oldContent: string; newContent: string }> {
    if (isFreelanceEnabled()) {
      return projectFileContents(this.getTaskDir(), filePath);
    }
    const worktreePath = this.getTaskDir();
    let mainBranch: string | undefined = undefined;
    if (this.task.workingMode === 'worktree') {
      mainBranch = this.task.worktree?.baseBranch || (await this.gitManager.getProjectMainBranch(this.project.baseDir));
    }
    return await this.gitManager.getFileContents(worktreePath, this.task.workingMode, mainBranch, filePath, commitHash, previousPath);
  }

  public async getContextFiles(includeRuleFiles = false): Promise<ContextFile[]> {
    const contextFiles = await this.contextManager.getContextFilesEnsureLoaded();

    if (!includeRuleFiles) {
      return contextFiles;
    }

    const profile = await this.getTaskAgentProfile();
    const ruleFiles = await this.getRuleFilesAsContextFiles(profile || undefined, true);
    return [...contextFiles, ...ruleFiles];
  }

  private async getTaskInstructionDirectories(taskDir: string): Promise<string[]> {
    if (isLabMode()) {
      return [taskDir];
    }

    const physicalDirectory = await fs.realpath(taskDir).catch(() => undefined);
    if (!physicalDirectory) {
      return [taskDir];
    }
    const directories: string[] = [];
    let directory = physicalDirectory;
    while (true) {
      directories.push(directory);
      try {
        const marker = await fs.stat(path.join(directory, '.git'));
        if (marker.isDirectory() || marker.isFile()) {
          return directories.reverse();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return [physicalDirectory];
        }
      }

      const parent = path.dirname(directory);
      if (parent === directory) {
        return [physicalDirectory];
      }
      directory = parent;
    }
  }

  public async getRuleFilesAsContextFiles(profile?: AgentProfile, includeDisabled = false): Promise<ContextFile[]> {
    return (await this.getRuleContext(profile, includeDisabled)).files;
  }

  public async getRuleContext(
    profile?: AgentProfile,
    includeDisabled = false,
  ): Promise<{ files: ContextFile[]; instructionDirectory: string; projectDirectory: string }> {
    const ruleFiles: ContextFile[] = [];
    const homeDir = homedir();
    const taskDir = this.getTaskDir();
    const projectDir = this.getProjectDir();
    const [instructionDirectories, resolvedProjectDirectory] = await Promise.all([
      this.getTaskInstructionDirectories(taskDir),
      path.relative(taskDir, projectDir) ? fs.realpath(projectDir).catch(() => projectDir) : undefined,
    ]);
    const instructionDirectory = instructionDirectories.at(-1) ?? taskDir;
    const projectDirectory = resolvedProjectDirectory ?? instructionDirectory;

    // Get global rule files
    if (await fileExists(AIDER_DESK_GLOBAL_RULES_DIR)) {
      try {
        const globalRuleFileNames = await fs.readdir(AIDER_DESK_GLOBAL_RULES_DIR);
        for (const fileName of globalRuleFileNames) {
          if (fileName.endsWith('.md')) {
            const absolutePath = path.join(AIDER_DESK_GLOBAL_RULES_DIR, fileName);
            // Convert to relative path with ~/ prefix
            const relativePath = `~/${path.relative(homeDir, absolutePath).split(path.sep).join('/')}`;
            ruleFiles.push({
              path: relativePath,
              readOnly: true,
              source: 'global-rule',
            });
          }
        }
      } catch (error) {
        // Global rules directory doesn't exist or can't be read
        logger.debug('Could not read global rules directory', { error });
      }
    }

    // Discover the repository instructions from the root down to this task's directory.
    for (const directory of instructionDirectories) {
      for (const fileName of TASK_AGENTS_RULE_FILES) {
        const rulePath = path.join(directory, fileName);
        const file = await fs.stat(rulePath).catch(() => undefined);
        if (file?.isFile()) {
          ruleFiles.push({ path: directory === instructionDirectory ? fileName : rulePath, readOnly: true, source: 'project-rule' });
          break;
        }
      }
    }

    // Get project rule files
    try {
      const projectRulesDir = path.join(projectDirectory, AIDER_DESK_PROJECT_RULES_DIR);
      const projectRuleFileNames = await fs.readdir(projectRulesDir);
      for (const fileName of projectRuleFileNames) {
        if (fileName.endsWith('.md')) {
          const relativePath = path.join(AIDER_DESK_PROJECT_RULES_DIR, fileName);
          ruleFiles.push({
            path: relativePath,
            readOnly: true,
            source: 'project-rule',
          });
        }
      }
    } catch (error) {
      // Project rules directory doesn't exist or can't be read
      logger.debug('Could not read project rules directory', { error });
    }

    // Get agent profile rule files
    if (profile) {
      for (const ruleFilePath of await this.agentProfileManager.getRuleFilesForProjectProfile(profile, this.project)) {
        try {
          await fs.access(ruleFilePath);
          // Convert to relative path with ~/ prefix if in home directory
          let displayPath: string;
          if (ruleFilePath.startsWith(this.project.baseDir)) {
            displayPath = path.relative(this.project.baseDir, ruleFilePath);
          } else if (ruleFilePath.startsWith(homeDir)) {
            displayPath = path.join('~', path.relative(homeDir, ruleFilePath));
          } else {
            displayPath = ruleFilePath;
          }
          ruleFiles.push({
            path: displayPath,
            readOnly: true,
            source: 'agent-rule',
          });
        } catch (error) {
          // Rule file doesn't exist or can't be accessed
          logger.debug('Could not access agent rule file', {
            ruleFilePath,
            error,
          });
        }
      }
    }

    // Dispatch extension event to allow modification of rule files
    const extensionResult = await this.extensionManager.dispatchEvent('onRuleFilesRetrieved', { files: ruleFiles }, this.project, this);

    // Filter out disabled rule files
    const disabledRuleFiles = this.project.getProjectSettings().disabledRuleFiles ?? [];

    const files = includeDisabled ? extensionResult.files : extensionResult.files.filter((f) => !disabledRuleFiles.includes(f.path));
    return { files, instructionDirectory, projectDirectory };
  }

  public getRepoMap(): string {
    return this.aiderManager.getRepoMap();
  }

  public updateRepoMapFromConnector(repoMap: string): void {
    this.aiderManager.setRepoMap(repoMap);
  }

  public openCommandOutput(command: string) {
    this.aiderManager.openCommandOutput(command);
  }

  public closeCommandOutput(addToContext = true) {
    this.aiderManager.closeCommandOutput(addToContext);
  }

  public addLogMessage(level: LogLevel, message?: string, finished = false, promptContext?: PromptContext, actionIds?: string[]) {
    const data: LogData = {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      level,
      message,
      finished,
      promptContext,
      actionIds,
      timestamp: Date.now(),
    };

    this.eventManager.sendLog(data);
  }

  public getContextMessages() {
    return this.contextManager.getContextMessages();
  }

  public getSkillManager(): SkillManager {
    return this.skillManager;
  }

  private async workflowSkillCatalog(): Promise<WorkflowSkillCatalog> {
    const skills = (await this.skillManager.getEnabledSkills({ globalOnly: true })).filter(({ disableModelInvocation }) => !disableModelInvocation);
    const paths = new Map(skills.map(({ name, dirPath }) => [name, dirPath]));
    return {
      available: skills.map(({ name, description }) => ({ name, description })),
      read: async (name) => {
        const directory = paths.get(name);
        if (!directory) {
          return null;
        }
        const file = path.join(directory, 'SKILL.md');
        if (path.relative(path.join(AIDER_DESK_HOME_DIR, 'skills'), path.dirname(directory))) {
          return null;
        }
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 30_000 || path.relative(file, await fs.realpath(file))) {
          return null;
        }
        return fs.readFile(file, 'utf8');
      },
    };
  }

  public async getSkills(): Promise<Skill[]> {
    const contextMessages = await this.contextManager.getContextMessages();
    return this.skillManager.getSkills(contextMessages);
  }

  public async createSkillMessages(...skillNames: string[]): Promise<ContextMessage[] | null> {
    if (skillNames.length === 0) {
      return null;
    }

    const contextMessages = await this.contextManager.getContextMessages();
    const activatedNames = this.skillManager.getActivatedSkillNames(contextMessages);

    const allMessages: ContextMessage[] = [];

    for (const skillName of skillNames) {
      if (activatedNames.has(skillName)) {
        logger.debug('Skill already activated, skipping', { skillName });
        continue;
      }

      const content = await this.skillManager.getSkillContent(skillName);
      if (!content) {
        throw new Error(`Skill '${skillName}' not found`);
      }

      const [assistantMessage, toolMessage] = this.skillManager.buildActivateSkillMessages(skillName, content);

      await this.processResponseMessage(
        {
          id: assistantMessage.id,
          action: 'response',
          content: 'User requested the skill activation.',
          finished: true,
        },
        false,
      );

      const toolCallId = (toolMessage.content as Array<{ toolCallId: string }>)[0].toolCallId;

      this.addToolMessage(
        toolCallId,
        SKILLS_TOOL_GROUP_NAME,
        SKILLS_TOOL_ACTIVATE_SKILL,
        { skill: skillName },
        JSON.stringify(content),
        undefined,
        undefined,
        false,
        true,
      );

      allMessages.push(assistantMessage, toolMessage);
      activatedNames.add(skillName);
    }

    return allMessages.length > 0 ? allMessages : null;
  }

  public async activateSkill(skillName: string): Promise<[ContextAssistantMessage, ContextToolMessage] | null> {
    const skills = await this.getSkills();
    const skill = skills.find((s) => s.name === skillName);
    if (!skill || skill.userInvocable === false) {
      throw new Error(`Skill '${skillName}' cannot be invoked manually (user-invocable: false)`);
    }

    const messages = await this.createSkillMessages(skillName);
    if (!messages) {
      return null;
    }

    for (const message of messages) {
      this.contextManager.addContextMessage(message);
    }

    await this.updateContextInfo();

    return [messages[0] as ContextAssistantMessage, messages[1] as ContextToolMessage];
  }

  public async deactivateSkill(skillName: string): Promise<string[]> {
    const contextMessages = await this.contextManager.getContextMessages();
    const toolName = `${SKILLS_TOOL_GROUP_NAME}${TOOL_GROUP_NAME_SEPARATOR}${SKILLS_TOOL_ACTIVATE_SKILL}`;

    // Find the assistant message with the skill's tool-call
    for (let i = contextMessages.length - 1; i >= 0; i--) {
      const message = contextMessages[i];

      if (message.role === 'assistant' && Array.isArray(message.content)) {
        const toolCallPart = message.content.find(
          (part) => part.type === 'tool-call' && part.toolName === toolName && (part.input as Record<string, string>)?.skill === skillName,
        );

        if (!toolCallPart || toolCallPart.type !== 'tool-call') {
          continue;
        }

        const toolCallId = toolCallPart.toolCallId;

        // Find the tool message
        const toolMessage = contextMessages.find(
          (msg) =>
            msg.role === 'tool' && Array.isArray(msg.content) && msg.content.some((part) => part.type === 'tool-result' && part.toolCallId === toolCallId),
        );

        const removedIds: string[] = [];
        const idsToRemoveFromContext: string[] = [];

        if (toolMessage) {
          removedIds.push(toolMessage.id);
          removedIds.push(toolCallId);
          idsToRemoveFromContext.push(toolMessage.id);
        }

        // Check if assistant message has other tool-calls besides this one
        const otherToolCalls = message.content.filter((part) => part.type === 'tool-call' && part !== toolCallPart);

        if (otherToolCalls.length > 0) {
          // Has other tool-calls — only remove the skill tool-call part, keep the assistant message
          this.contextManager.removeMessageById(toolCallId);
        } else {
          // No other tool-calls — remove the entire assistant message too
          removedIds.push(message.id);
          idsToRemoveFromContext.push(message.id);
          this.contextManager.removeMessagesByIds(idsToRemoveFromContext);
        }

        if (removedIds.length > 0) {
          await this.reloadConnectorMessages();
          await this.updateContextInfo();
          void this.sendSkillsUpdated();
        }

        return removedIds;
      }
    }

    logger.debug(`No activation found for skill '${skillName}' to deactivate.`);
    return [];
  }

  public async addRoleContextMessage(role: MessageRole, content: string, usageReport?: UsageReportData) {
    logger.debug('Adding role message to session:', {
      baseDir: this.project.baseDir,
      role,
      content: content.substring(0, 30),
    });

    this.contextManager.addContextMessage(role, content, usageReport);
    await this.updateContextInfo();
  }

  public async addContextMessage(message: ContextMessage, updateContextInfo = false) {
    this.contextManager.addContextMessage(message);
    if (updateContextInfo) {
      await this.updateContextInfo();
    }
  }

  public sendAddMessage(role: MessageRole = MessageRole.User, content: string, acknowledge = true) {
    logger.debug('Adding message:', {
      baseDir: this.project.baseDir,
      role,
      ...(isGeneralMode() || isComputerUseDesktop() ? { contentLength: content.length } : { content }),
      acknowledge,
    });
    this.findMessageConnectors('add-message').forEach((connector) => connector.sendAddMessageMessage(role, content, acknowledge));
  }

  public sendUserMessage(data: UserMessageData) {
    logger.debug('Sending user message:', {
      baseDir: this.project.baseDir,
      ...(isGeneralMode() || isComputerUseDesktop() ? {} : { content: data.content?.substring(0, 100) }),
      hasImages: (data.images?.length ?? 0) > 0,
    });
    this.eventManager.sendUserMessage(data);
  }

  public sendToolMessage(data: ToolData) {
    logger.debug('Sending tool message:', {
      id: data.id,
      baseDir: this.project.baseDir,
      serverName: data.serverName,
      name: data.toolName,
      ...(isGeneralMode() || isComputerUseDesktop()
        ? {}
        : { args: data.args, response: typeof data.response === 'string' ? data.response.substring(0, 100) : data.response }),
      usageReport: data.usageReport,
      promptContext: data.promptContext,
    });
    this.eventManager.sendTool(data);
  }

  public async clearContext(addToHistory = false, updateContextInfo = true, updateTaskState = true, createSnapshot = true, publishReplacement?: () => void) {
    logger.info('Clearing context:', {
      baseDir: this.project.baseDir,
      addToHistory,
      updateContextInfo,
    });

    const workerEpoch = createSnapshot ? uuidv4() : this.workerEpoch();
    if (updateTaskState) {
      await this.updateTask({
        state: DefaultTaskState.Todo,
        metadata: workerEpoch ? { workerEpoch } : undefined,
        lastAgentProviderMetadata: null,
      });
    } else if (createSnapshot) {
      await this.saveTask({ metadata: { ...this.task.metadata, workerEpoch } });
    }

    if (!publishReplacement) {
      this.contextManager.clearMessages(true, createSnapshot);
    }
    await this.runCommand('clear', addToHistory, publishReplacement ? [] : undefined);
    publishReplacement?.();
    this.eventManager.sendClearTask(this.project.baseDir, this.taskId, true, false);

    if (updateContextInfo) {
      await this.updateContextInfo();
    }
  }

  public async resetContext() {
    logger.debug('Reset task context', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
    });
    if (!this.isInternal()) {
      await this.saveTask({
        metadata: { ...this.task.metadata, workerEpoch: uuidv4() },
      });
    }
    this.contextManager.clearContextFiles();
    this.contextManager.clearMessages();
    await this.contextManager.save();
  }

  sendContextInfoUpdated() {
    this.eventManager.sendContextInfoUpdated({
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      canUndoContextChange: this.contextManager.hasUndoSnapshot(),
    });
  }

  async undoContextChange(): Promise<boolean> {
    const snapshot = this.contextManager.undoContextChange();
    if (!snapshot) {
      logger.debug('No undo snapshot available', { taskId: this.taskId });
      return false;
    }

    logger.info('Undoing context change', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      messagesCount: snapshot.length,
    });

    await this.contextManager.loadMessages(snapshot);
    await this.updateContextInfo();
    this.sendContextInfoUpdated();
    return true;
  }

  /**
   * Load context messages into the task context and send them to the UI.
   * This is used for loading pre-authored context (e.g., from extensions).
   */
  public async loadContextMessages(messages: ContextMessage[]) {
    logger.debug('Loading context messages:', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      messagesCount: messages.length,
    });

    await this.contextManager.loadMessages(messages);
  }

  public async interruptResponse(interruptId?: string, preserveGovernedGoal = false) {
    if (this.nodeMetrica?.isOpen() && (this.nodeMetrica.isWorking() || this.getCurrentMode() === NODEMETRICA_MODE)) {
      this.nodeMetrica.stop();
      return;
    }
    if (this.workflowRun) {
      if (preserveGovernedGoal) {
        this.workflowRun.abort(WORKFLOW_SHUTDOWN);
      } else {
        this.workflowRun.abort();
      }
      return;
    }
    const goal = this.governedContinuation();
    if (goal && !interruptId && workflowProjectFor(this.getProjectDir())) {
      if (!preserveGovernedGoal && (goal.state === 'active' || goal.state === 'waiting')) {
        this.stopGovernedWake();
        await this.saveTask({
          metadata: {
            ...this.task.metadata,
            governedContinuation: { ...goal, state: 'paused' },
          },
        });
      }
      return;
    }
    if (!interruptId && !preserveGovernedGoal) {
      this.stopAgentGoalWake();
      this.agentGoalTurnController?.abort();
      await this.changeAgentGoalStatus('paused').catch((error) => logger.warn('Could not pause the saved goal.', { error }));
    }
    const extensionResult = await this.extensionManager.dispatchEvent('onInterrupted', { interruptId }, this.project, this);
    if (extensionResult.blocked) {
      logger.debug('Interrupt blocked by extension', { interruptId });
      return;
    }

    interruptId = extensionResult.interruptId;

    if (interruptId) {
      // Check for subagent abort controller first
      const subagentAbortController = this.subagentAbortControllers[interruptId];
      if (subagentAbortController) {
        logger.debug('Interrupting subagent:', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          interruptId,
        });
        subagentAbortController.abort(WORKER_STOP);
        delete this.subagentAbortControllers[interruptId];
        logger.info('Aborted subagent', { interruptId });
        return;
      }

      // Check for conflict resolution agent
      const abortController = this.resolutionAbortControllers[interruptId];
      if (abortController) {
        logger.debug('Interrupting conflict resolution agent:', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          interruptId,
        });
        abortController.abort();
        delete this.resolutionAbortControllers[interruptId];
        logger.info('Aborted conflict resolution agent', { interruptId });
        return;
      }

      logger.warn('No agent found for interruptId', {
        interruptId,
      });
      return;
    }

    // No specific interruptId - check for running subagents first
    const subagentInterruptIds = Object.keys(this.subagentAbortControllers);
    if (subagentInterruptIds.length > 0) {
      // Cancel the first running subagent
      const firstInterruptId = subagentInterruptIds[0];
      logger.debug('Interrupting first running subagent:', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
        interruptId: firstInterruptId,
      });
      const abortController = this.subagentAbortControllers[firstInterruptId];
      abortController.abort(WORKER_STOP);
      delete this.subagentAbortControllers[firstInterruptId];
      logger.info('Aborted subagent', { interruptId: firstInterruptId });
      return;
    }

    // Default behavior: interrupt main agent
    this.manualCompactionControllers.forEach((controller) => controller.abort());
    logger.debug('Interrupting response:', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      promptContext: this.currentPromptContext?.id,
    });

    if (this.currentQuestion) {
      await this.answerQuestion('n', 'Cancelled');
    }

    this.findMessageConnectors('interrupt-response').forEach((connector) => connector.sendInterruptResponseMessage());
    this.activeRootSteering = undefined;
    this.agent.interrupt();
    this.promptFinished();
    this.cleanupChunkBuffers();

    if (this.initialized && this.task.state === DefaultTaskState.InProgress) {
      if (this.isDeterminingTaskState) {
        // cancel the task state determination and set the task to ready for review
        void this.saveTask({
          state: DefaultTaskState.ReadyForReview,
          completedAt: new Date().toISOString(),
        });
      } else {
        void this.saveTask({
          state: DefaultTaskState.Interrupted,
          interruptedAt: new Date().toISOString(),
        });
      }
    }
  }

  public registerSubagentAbortController(interruptId: string, abortController: AbortController): void {
    this.subagentAbortControllers[interruptId] = abortController;
    logger.debug('Registered subagent abort controller', { interruptId });
  }

  public unregisterSubagentAbortController(interruptId: string): void {
    delete this.subagentAbortControllers[interruptId];
    logger.debug('Unregistered subagent abort controller', { interruptId });
  }

  public getQueuedPrompts(): QueuedPromptData[] {
    return this.queuedPrompts;
  }

  public removeQueuedPrompt(promptId: string): void {
    this.userSubmittedQueuedPrompts.delete(promptId);
    this.queuedPrompts = this.queuedPrompts.filter((qp) => qp.id !== promptId);
    this.eventManager.sendQueuedPromptsUpdated(this.project.baseDir, this.taskId, this.queuedPrompts);
  }

  public reorderQueuedPrompts(prompts: QueuedPromptData[]): void {
    const retained = new Set(prompts.map(({ id }) => id));
    for (const id of this.userSubmittedQueuedPrompts.keys()) {
      if (!retained.has(id)) {
        this.userSubmittedQueuedPrompts.delete(id);
      }
    }
    this.queuedPrompts = prompts;
    this.eventManager.sendQueuedPromptsUpdated(this.project.baseDir, this.taskId, this.queuedPrompts);
  }

  public editQueuedPrompt(promptId: string, newText: string): void {
    const prompt = this.queuedPrompts.find((qp) => qp.id === promptId);
    if (prompt) {
      prompt.text = newText;
      this.userSubmittedQueuedPrompts.delete(promptId);
      this.eventManager.sendQueuedPromptsUpdated(this.project.baseDir, this.taskId, this.queuedPrompts);
    }
  }

  public async steerAgentTurn(expectedTurnId: string, clientId: string, text: string, images?: string[]): Promise<boolean> {
    const root = this.activeRootSteering;
    if (!root || root.turnId !== expectedTurnId || !clientId || !text.trim() || text.trimStart().startsWith('/') || this.currentQuestion) {
      return false;
    }
    const canAccept = () =>
      this.activeRootSteering === root &&
      !this.closing &&
      !this.rootTurnClosed &&
      !this.currentQuestion &&
      root.directory === this.getTaskDir() &&
      root.epoch === this.workerEpoch();
    let accepted = false;
    const record = this.rootTurnWrites.then(async () => {
      if (!canAccept()) {
        return;
      }
      const promptContext = { id: root.turnId };
      const event = {
        prompt: text,
        mode: 'agent',
        promptContext,
        steering: true,
      };
      const inputPolicy = this.extensionManager.isInitialized()
        ? await this.extensionManager.dispatchEvent('onPromptStarted', event, this.project, this)
        : event;
      if (!canAccept() || ('blocked' in inputPolicy && inputPolicy.blocked) || inputPolicy.mode !== 'agent' || !inputPolicy.prompt.trim()) {
        return;
      }
      const input = {
        ...createRecordedInput(inputPolicy.prompt, images, promptContext),
        id: clientId,
      };
      const existing = root.pendingSteering?.find(({ id }) => id === clientId) ?? root.messages.find(({ id }) => id === clientId);
      if (existing) {
        accepted = existing.role === 'user' && existing.id !== root.turnId && JSON.stringify(existing.content) === JSON.stringify(input.content);
        return;
      }

      const updated = {
        ...root,
        pendingSteering: [...(root.pendingSteering ?? []), input],
        goalVerification: undefined,
      };
      amendHostExecutionWork(this, extractTextContent(input.content));
      await this.saveRootTurn(updated);
      root.pendingSteering = updated.pendingSteering;
      root.goalVerification = undefined;
      accepted = true;
    });
    this.rootTurnWrites = record.catch((error) => {
      logger.error('Failed to record steering input:', error);
    });
    await record;
    return accepted;
  }

  private async takeRootSteering(root: RootTurnRecord, final = false): Promise<ContextUserMessage[]> {
    let messages: ContextUserMessage[] = [];
    const drain = this.rootTurnWrites.then(async () => {
      if (
        this.activeRootSteering !== root ||
        this.closing ||
        this.rootTurnClosed ||
        root.directory !== this.getTaskDir() ||
        root.epoch !== this.workerEpoch()
      ) {
        return;
      }
      if (!root.pendingSteering?.length) {
        if (final) {
          this.activeRootSteering = undefined;
        }
        return;
      }
      const updated = {
        ...root,
        pendingSteering: [],
        messages: [...root.messages, ...root.pendingSteering],
      };
      await this.saveRootTurn(updated);
      messages = root.pendingSteering;
      root.pendingSteering = [];
      root.messages = updated.messages;
      if (final) {
        this.activeRootSteering = undefined;
      }
    });
    this.rootTurnWrites = drain.catch((error) => {
      logger.error('Failed to record steering history:', error);
    });
    await drain;
    return messages;
  }

  private closeRootSteeringIfEmpty(root: RootTurnRecord): Promise<boolean> {
    const cutoff = this.rootTurnWrites.then(() => {
      if (this.activeRootSteering !== root) {
        return false;
      }
      if (root.pendingSteering?.length) {
        return true;
      }
      this.activeRootSteering = undefined;
      return false;
    });
    this.rootTurnWrites = cutoff.then(() => undefined);
    return cutoff;
  }

  public async sendQueuedPromptNow(promptId: string): Promise<void> {
    const queuedPromptIndex = this.queuedPrompts.findIndex((qp) => qp.id === promptId);
    if (queuedPromptIndex === -1) {
      logger.warn('Queued prompt not found:', { promptId });
      return;
    }

    const queuedPrompt = this.queuedPrompts[queuedPromptIndex];

    if (queuedPromptIndex > 0) {
      logger.debug('Moving queued prompt to top:', { promptId });
      this.queuedPrompts.splice(queuedPromptIndex, 1);
      this.queuedPrompts.unshift(queuedPrompt);
    }

    // interrupting to allow the next queued prompt to be sent
    if (!queuedPrompt.customCommand) {
      this.addUserMessage(queuedPrompt.id, queuedPrompt.text, undefined, queuedPrompt.images);
    }
    this.findMessageConnectors('interrupt-response').forEach((connector) => connector.sendInterruptResponseMessage());
    this.activeRootSteering = undefined;
    this.agent.interrupt();
  }

  public applyEdits(edits: FileEdit[]) {
    if (this.desktopCloseState || checkoutIsClosing(this.getTaskDir())) {
      throw new Error('Sessione desktop in chiusura.');
    }
    logger.info('Applying edits:', { baseDir: this.project.baseDir, edits });
    this.findMessageConnectors('apply-edits').forEach((connector) => connector.sendApplyEditsMessage(edits));
  }

  public addToolMessage(
    id: string,
    serverName: string,
    toolName: string,
    args?: unknown,
    response?: string,
    usageReport?: UsageReportData,
    promptContext?: PromptContext,
    saveToDb = true,
    finished = !!response,
  ) {
    if (!id) {
      logger.debug('No tool id provided tool message, skipping...');
      return;
    }

    const toolInputEntry = this.toolInputChunkMap.get(id);
    if (toolInputEntry) {
      if (toolInputEntry.interval) {
        clearInterval(toolInputEntry.interval);
      }
      this.toolInputChunkMap.delete(id);
    }

    logger.debug('Sending tool message:', {
      id,
      baseDir: this.project.baseDir,
      serverName,
      name: toolName,
      ...(isGeneralMode() || isComputerUseDesktop() ? {} : { args, response: typeof response === 'string' ? response.substring(0, 100) : response }),
      usageReport,
      promptContext,
      finished,
    });
    const data: ToolData = {
      type: 'tool',
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      id,
      serverName,
      toolName,
      args,
      response,
      usageReport,
      promptContext,
      finished,
      timestamp: Date.now(),
    };

    if (response && usageReport && saveToDb) {
      this.dataManager.saveMessage(id, 'tool', this.project.baseDir, this.taskId, usageReport.model, usageReport, {
        toolName,
        args,
        response,
      });
    }

    // Update total costs when adding the tool message
    if (usageReport) {
      this.updateTotalCosts(usageReport, promptContext);
    }

    this.eventManager.sendTool(data);
  }

  private updateTotalCosts(usageReport: UsageReportData, promptContext?: PromptContext) {
    if (usageReport.agentTotalCost !== undefined) {
      this.task.agentTotalCost = usageReport.agentTotalCost;

      if (promptContext?.group) {
        // Subagent and other grouped runs use their own (different) model/context, so they must
        // not override the main run's context size — only update the accumulated cost.
        const existingAgent = this.tokensInfo.agent;
        this.updateTokensInfo({
          agent: {
            ...existingAgent,
            cost: usageReport.agentTotalCost,
            tokens: existingAgent?.tokens ?? 0,
          },
        });
      } else {
        this.updateTokensInfo({
          agent: {
            cost: usageReport.agentTotalCost,
            tokens: usageReport.sentTokens + usageReport.receivedTokens + (usageReport.cacheReadTokens ?? 0),
          },
        });
      }
    }
    if (usageReport.aiderTotalCost) {
      this.task.aiderTotalCost += usageReport.messageCost;
      this.eventManager.sendTaskUpdated(this.task);
    }
  }

  addUserMessage(id: string, content: string, promptContext?: PromptContext, images?: string[]) {
    logger.info('Adding user message:', {
      baseDir: this.project.baseDir,
      content: content.substring(0, 100),
    });

    const data: UserMessageData = {
      type: 'user',
      id,
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      content,
      images,
      promptContext,
      timestamp: Date.now(),
    };

    this.eventManager.sendUserMessage(data);
  }

  public async removeLastMessage() {
    this.contextManager.removeLastMessage();
    await this.reloadConnectorMessages();

    await this.updateContextInfo();
  }

  public async removeMessage(messageId: string): Promise<string[]> {
    const removedIds = this.contextManager.removeMessageById(messageId);
    await this.reloadConnectorMessages();

    await this.updateContextInfo();
    if (removedIds.length > 0) {
      void this.sendSkillsUpdated();
    }
    return removedIds;
  }

  public async removeMessagesUpTo(messageId: string): Promise<string[]> {
    const removedIds = this.contextManager.removeMessagesAfter(messageId);
    await this.reloadConnectorMessages();

    await this.updateContextInfo();
    if (removedIds.length > 0) {
      void this.sendSkillsUpdated();
    }
    return removedIds;
  }

  public sendTaskMessageRemoved(messageIds: string[]) {
    if (messageIds.length > 0) {
      this.eventManager.sendTaskMessageRemoved(this.project.baseDir, this.taskId, messageIds);
    }
  }

  public reloadGroupMessages(messages: ContextMessage[]) {
    const messagesData = this.contextManager.getContextMessagesData(messages);
    for (const messageData of messagesData) {
      if (messageData.type === 'user') {
        this.sendUserMessage(messageData);
      } else if (messageData.type === 'response-completed') {
        this.sendResponseCompleted(messageData);
      } else if (messageData.type === 'tool') {
        this.sendToolMessage(messageData);
      }
    }
  }

  public async redoUserPrompt(messageId: string, mode: Mode, updatedPrompt?: string, updatedImages?: string[]) {
    logger.info('Redoing user prompt:', {
      baseDir: this.project.baseDir,
      messageId,
      mode,
      hasUpdatedPrompt: !!updatedPrompt,
      hasUpdatedImages: !!updatedImages,
    });

    const removedMessages = this.contextManager.removeMessagesUpToUserMessage(messageId);
    const originalUserMessage = removedMessages[0];
    if (!originalUserMessage || originalUserMessage.role !== MessageRole.User) {
      logger.warn('Could not find the specified user message to redo.', {
        messageId,
      });
      return;
    }

    const originalText = extractTextContent(originalUserMessage.content);
    const promptToRun = updatedPrompt ?? originalText;
    const imagesToRun = updatedImages ?? (updatedPrompt !== undefined ? undefined : extractImagesFromContent(originalUserMessage.content));
    if (this.tryCustomCommand(promptToRun, mode)) {
      this.sendTaskMessageRemoved(removedMessages.map((msg) => msg.id));
      await this.updateContextInfo();
      return;
    }

    if (promptToRun) {
      logger.info('Found message content to run, reloading and re-running prompt.', {
        remainingMessagesCount: (await this.contextManager.getContextMessages()).length,
      });

      this.sendTaskMessageRemoved(removedMessages.slice(1).map((msg) => msg.id));

      await this.updateContextInfo();

      // No need to await runPrompt here, let it run in the background
      void this.runPrompt(promptToRun, mode, false, originalUserMessage.id, true, imagesToRun);
    } else {
      logger.warn('Could not find a previous user message to redo or an updated prompt to run.');
    }
  }

  private resumingWork = false;

  public async workListData(): Promise<TaskData> {
    if (
      this.task.archived ||
      (this.task.state !== DefaultTaskState.InProgress && this.task.state !== DefaultTaskState.Interrupted) ||
      this.closing ||
      this.isPromptRunning() ||
      this.hasQueuedPrompts()
    ) {
      return this.task;
    }
    const interrupted = { ...this.task, state: DefaultTaskState.Interrupted };
    if (isGovernedWorkflow(this.getProjectDir())) {
      return this.governedContinuation() && canResumeWork(interrupted) ? interrupted : this.task;
    }
    try {
      const update = await this.savedRootCardUpdate();
      return update ? { ...this.task, ...update } : this.task;
    } catch (error) {
      logger.warn('Could not inspect the saved work checkpoint.', { taskId: this.taskId, error });
      return this.task;
    }
  }

  public async resumeWork() {
    const desktopPaused = this.desktopCloseState === 'paused';
    if (this.resumingWork || this.isPromptRunning() || (this.hasQueuedPrompts() && !desktopPaused) || checkoutIsClosing(this.getTaskDir())) {
      throw new WorkResumeError('Il lavoro selezionato non è disponibile per la ripresa.');
    }
    this.resumingWork = true;
    try {
      if (!canResumeWork(await this.workListData()) || this.isPromptRunning() || (this.hasQueuedPrompts() && !desktopPaused)) {
        throw new WorkResumeError('Il lavoro selezionato non è disponibile per la ripresa.');
      }
      await this.resumeTask(undefined, true, true);
    } finally {
      this.resumingWork = false;
    }
  }

  public async resumeTask(wakeGeneration?: number, explicit = false, workShortcut = false) {
    if (explicit) {
      this.reopenDesktopSession();
    }
    if (this.desktopCloseState) {
      return;
    }
    logger.info('Resuming task:', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
    });

    const policy = workflowProjectFor(this.getProjectDir());
    if (policy) {
      const wakeCancelled = () =>
        wakeGeneration !== undefined && (wakeGeneration !== this.workflowWakeGeneration || this.isPromptRunning() || this.hasQueuedPrompts());
      const goal = this.governedContinuation();
      const status = !goal || goal.approval ? await readRepositoryWorkflow(this.managedPilotStatePath()) : undefined;
      const queueChanged = goal?.kind === 'queue' && (!goal.revision || (await repositoryContinuationRevision(policy)) !== goal.revision);
      if (wakeCancelled()) {
        return;
      }
      if (queueChanged) {
        await this.saveTask({
          metadata: {
            ...this.task.metadata,
            governedContinuation: {
              ...goal,
              state: 'waiting',
              observedHead: undefined,
              retryAt: undefined,
            },
          },
        });
        if (workShortcut) {
          throw new WorkResumeError('Il piano è cambiato. Verifica la nuova versione prima della ripresa.');
        }
        return;
      }
      if ((goal?.approval && (!status || !('revision' in status) || status.revision !== goal.approval)) || (!goal && status?.phase === 'empty')) {
        if (goal) {
          await this.saveTask({
            metadata: {
              ...this.task.metadata,
              governedContinuation: {
                ...goal,
                state: 'waiting',
                retryAt: undefined,
              },
            },
          });
        }
        if (workShortcut) {
          throw new WorkResumeError('Il punto di ripresa non corrisponde a un lavoro approvato.');
        }
        return;
      }
      const prompt =
        goal?.kind === 'queue'
          ? 'Riprendi il lavoro'
          : goal?.approval && status?.phase === 'plan' && status.revision === goal.approval
            ? '/workflow approve ' + goal.approval
            : '/workflow resume';
      if (workShortcut) {
        await this.runManagedDesktopPrompt(prompt, true, sessionPrompt('/riprendi'));
      } else {
        await this.runManagedDesktopPrompt(prompt, true);
      }
      return;
    }

    const mode = this.getCurrentMode();
    if (this.task.state === DefaultTaskState.InProgress && typeof this.task.metadata?.recoverableRootTurn === 'string') {
      if ((await this.reconcileInterruptedRootTurn()) !== DefaultTaskState.Interrupted) {
        return;
      }
    }
    if (this.task.state === DefaultTaskState.Interrupted && typeof this.task.metadata?.recoverableRootTurn === 'string') {
      if (this.closing || this.isPromptRunning() || this.rootTurnInUse) {
        return;
      }
      const record = await this.readRootTurn();
      const profile = await this.getTaskAgentProfile();
      const recoverMode = record?.mode ?? 'agent';
      if (this.closing || this.isPromptRunning() || this.rootTurnInUse) {
        return;
      }
      if (
        (recoverMode !== 'agent' &&
          recoverMode !== CODEX_PLAN_MODE &&
          (recoverMode !== 'plan' || !this.extensionManager.getModes(this.project).some(({ mode }) => mode.name === 'plan'))) ||
        !record ||
        !profile ||
        record.turnId !== this.task.metadata?.recoverableRootTurn ||
        record.directory !== this.getTaskDir() ||
        record.epoch !== this.workerEpoch() ||
        record.profileId !== profile.id ||
        record.provider !== profile.provider ||
        record.model !== profile.model
      ) {
        this.addLogMessage('error', 'The saved agent turn is not recoverable with the current task configuration.');
        return;
      }
      let clearProgressStop = false;
      if (record.noProgress) {
        const goal = record.noProgress.goalBinding ? await this.agentGoalStore.read() : null;
        const requested = explicit || hasSteeringToRecover(record);
        const revision = requested ? undefined : await goalWorktreeRevision(this.getTaskDir()).catch(() => undefined);
        if (!canResumeNoProgress(record.noProgress, revision, goal ? goalVerificationBinding(goal) : undefined, requested)) {
          this.addLogMessage(
            'warning',
            'Il lavoro è fermo dopo tentativi ripetuti senza progresso. Le evidenze sono conservate; riprendi esplicitamente o modifica le condizioni.',
          );
          return;
        }
        clearProgressStop = true;
      }
      if (record.state === 'success') {
        this.rootTurnInUse = true;
        try {
          this.contextManager.restoreTurnMessages(recoveredTurnHistory(record));
          await this.contextManager.save();
          if (!this.closing && this.task.metadata?.recoverableRootTurn === record.turnId) {
            await this.saveTask({
              state: DefaultTaskState.ReadyForReview,
              completedAt: new Date().toISOString(),
            });
          }
        } finally {
          this.rootTurnInUse = false;
        }
        this.restoreAgentGoal();
        return;
      }
      if (record.state !== 'running') {
        this.addLogMessage('error', 'The saved agent turn did not have a recoverable result.');
        return;
      }
      const possibleGoal =
        recoverMode === 'agent'
          ? await this.agentGoalStore.read().catch((error) => {
              if (record.goalId) {
                throw error;
              }
              logger.warn('Could not read the agent goal during recovery.', {
                error,
              });
              return null;
            })
          : null;
      let originalGoal = possibleGoal?.id === record.goalId || possibleGoal?.originTurnId === record.turnId ? possibleGoal : null;
      if (workShortcut && originalGoal?.status === 'budget_limited') {
        throw new WorkResumeError('Il lavoro ha raggiunto il budget previsto.');
      }
      if (originalGoal?.originTurnId === record.turnId) {
        record.goalId ??= originalGoal.id;
      }
      if (workShortcut && originalGoal?.status === 'paused') {
        const expectedId = originalGoal.id;
        const binding = goalVerificationBinding(originalGoal);
        originalGoal = await this.agentGoalStore.mutate((current) => {
          if (this.closing || this.task.metadata?.recoverableRootTurn !== record.turnId || this.isPromptRunning()) {
            return current;
          }
          if (current?.id === expectedId && current.status === 'paused' && goalVerificationBinding(current) === binding) {
            return { ...current, status: 'active', blocker: undefined };
          }
          return current;
        });
        if (originalGoal?.id !== expectedId || originalGoal.status !== 'active' || goalVerificationBinding(originalGoal) !== binding) {
          return;
        }
      }
      const restoredVerification = originalGoal?.status === 'active' ? await this.recoverGoalVerification(originalGoal, record) : [];
      if (originalGoal && record.goalVerification) {
        const current = await this.agentGoalStore.read();
        if (!current || current.status !== 'active' || goalVerificationBinding(current) !== goalVerificationBinding(originalGoal)) {
          return;
        }
        originalGoal = current;
      }
      const currentProfile = await this.getTaskAgentProfile();
      if (
        this.closing ||
        this.isPromptRunning() ||
        this.rootTurnInUse ||
        this.task.metadata?.recoverableRootTurn !== record.turnId ||
        this.getTaskDir() !== record.directory ||
        this.workerEpoch() !== record.epoch ||
        currentProfile?.id !== record.profileId ||
        currentProfile.provider !== record.provider ||
        currentProfile.model !== record.model
      ) {
        return;
      }
      if (record.goalId && (originalGoal?.id !== record.goalId || originalGoal.status !== 'active')) {
        this.addLogMessage('warning', 'Resume the active goal before resuming its interrupted turn.', true);
        return;
      }
      if (record.goalVerification && originalGoal) {
        record.goalVerification = restoredVerification.length ? { binding: goalVerificationBinding(originalGoal), receipts: restoredVerification } : undefined;
      }
      if (clearProgressStop) {
        // Keep admission locked while clearing the old checkpoint's stop.
        this.rootTurnInUse = true;
        try {
          const stillCurrent = async () => {
            const configured = await this.getTaskAgentProfile();
            const goal = await this.agentGoalStore.read().catch((error) => {
              if (record.goalId) {
                throw error;
              }
              return null;
            });
            return (
              !this.closing &&
              this.task.metadata?.recoverableRootTurn === record.turnId &&
              this.getTaskDir() === record.directory &&
              this.workerEpoch() === record.epoch &&
              configured?.id === record.profileId &&
              configured.provider === record.provider &&
              configured.model === record.model &&
              (originalGoal ? goal?.status === 'active' && goalVerificationBinding(goal) === goalVerificationBinding(originalGoal) : goal?.status !== 'active')
            );
          };
          if (!(await stillCurrent())) {
            return;
          }
          delete record.noProgress;
          const cleared = this.rootTurnWrites.then(() => this.saveRootTurn(record));
          this.rootTurnWrites = cleared.catch((error) => {
            logger.error('Failed to clear the repeated-operation checkpoint.', { error });
          });
          await cleared;
          if (!(await stillCurrent())) {
            return;
          }
          revokeHostExecutionGrant(this);
        } finally {
          this.rootTurnInUse = false;
          this.resolveAgentRunPromises();
          this.restoreAgentGoal();
        }
      }
      if (workShortcut) {
        const instruction = sessionPrompt('/riprendi')!;
        if (!record.pendingSteering?.some(({ content }) => content === instruction)) {
          record.pendingSteering = [...(record.pendingSteering ?? []), { ...createRecordedInput(instruction, undefined, { id: record.turnId }), id: uuidv4() }];
        }
      }
      const goalTurn =
        originalGoal?.id === record.goalId && originalGoal?.status === 'active'
          ? this.createAgentGoalTurn(originalGoal, record.turnId, restoredVerification)
          : undefined;
      try {
        await this.runPromptInAgent(
          profile,
          recoverMode,
          null,
          { id: record.turnId },
          recoveredTurnHistory(record),
          undefined,
          undefined,
          false,
          true,
          undefined,
          undefined,
          record,
          ...(goalTurn ? [goalTurn] : []),
        );
      } finally {
        if (goalTurn) {
          this.agentGoalTurnController = undefined;
          await this.finishAgentGoalTurn(goalTurn.goal.id, record.turnId);
        }
        this.restoreAgentGoal();
      }
      return;
    }
    if (workShortcut && mode === 'agent' && this.agentGoalAllowed()) {
      const goal = await this.agentGoalStore.read();
      if (goal?.status === 'paused') {
        await this.handleAgentGoalCommand('resume', mode);
        return;
      }
      if (goal?.status === 'budget_limited') {
        throw new WorkResumeError('Il lavoro ha raggiunto il budget previsto.');
      }
    }
    const contextMessages = await this.contextManager.getContextMessages();
    const lastMessage = contextMessages[contextMessages.length - 1];

    if (lastMessage?.role === MessageRole.User && this.tryCustomCommand(extractTextContent(lastMessage.content), mode)) {
      const removedMessageIds = this.contextManager.removeMessageById(lastMessage.id);
      this.sendTaskMessageRemoved(removedMessageIds);
      return;
    }

    if (!AIDER_MODES.includes(mode)) {
      const profile = await this.getTaskAgentProfile();
      if (!profile) {
        logger.error('No active Agent profile found for resume');
        this.addLogMessage('error', 'No active Agent profile found');
        return;
      }

      if (!this.task.agentProfileId) {
        await this.saveTask({ agentProfileId: profile.id });
      }

      logger.info('Resuming agent task...');
      this.addLogMessage('loading', 'Resuming task...');

      void this.runPromptInAgent(profile, mode, null);
    } else {
      // In other modes, check if last message is user
      if (lastMessage && lastMessage.role === MessageRole.User) {
        // Last message is from user, redo it
        logger.info('Last message is from user, redoing prompt');
        this.addLogMessage('loading', 'Resuming task...');
        void this.redoUserPrompt(lastMessage.id, mode);
      } else {
        // Last message is not from user, send "Continue" to aider
        logger.info('Last message is not from user, sending Continue prompt');
        void this.runPrompt('Continue', mode, false);
      }
    }
  }

  private stopGovernedWake() {
    this.workflowWakeGeneration++;
    clearTimeout(this.workflowWakeTimer);
    this.workflowWakeTimer = undefined;
  }

  private agentGoalAllowed() {
    return this.taskId !== INTERNAL_TASK_ID && !this.task.archived && !isLabMode() && !isFreelanceEnabled() && !isGovernedWorkflow(this.getProjectDir());
  }

  private async changeAgentGoalStatus(status: 'paused' | 'active') {
    if (!this.agentGoalAllowed()) {
      return null;
    }
    return this.agentGoalStore.mutate((goal) => {
      if (status === 'paused') {
        revokeHostExecutionGrant(this);
        if (this.activeRootSteering?.goalId === goal?.id && goal) {
          this.activeRootSteering = undefined;
        }
        this.agent.invalidateCommandVerifications?.();
        this.agent.stopGoalCommands?.(goal?.id);
        this.agentGoalTurnController?.abort();
      }
      if (!goal || goal.status === 'complete' || goal.status === 'budget_limited' || goal.status === status) {
        return goal;
      }
      if (status === 'paused' && goal.status !== 'active') {
        return goal;
      }
      return { ...goal, status, blocker: undefined };
    });
  }

  private async handleAgentGoalCommand(command: string, mode: Mode) {
    try {
      if (!this.agentGoalAllowed()) {
        throw new Error('Goals are available in ordinary Agent chats.');
      }
      let goal: AgentGoal | null;
      if (!command || command === 'status') {
        goal = await this.agentGoalStore.read();
      } else if (command === 'pause' || command === 'clear') {
        this.stopAgentGoalWake();
        this.agentGoalTurnController?.abort();
        goal =
          command === 'clear'
            ? await this.agentGoalStore.mutate((current) => {
                if (this.activeRootSteering?.goalId === current?.id && current) {
                  this.activeRootSteering = undefined;
                }
                this.agent.invalidateCommandVerifications?.();
                this.agent.stopGoalCommands?.(current?.id);
                this.agentGoalTurnController?.abort();
                return null;
              })
            : await this.changeAgentGoalStatus('paused');
      } else if (mode !== 'agent') {
        throw new Error('Switch to Agent mode to set or resume a goal.');
      } else if (command === 'resume') {
        goal = await this.changeAgentGoalStatus('active');
        if (goal?.status === 'active' && this.task.state === DefaultTaskState.Interrupted && this.task.metadata?.recoverableRootTurn) {
          await this.resumeTask(undefined, true);
        }
        this.restoreAgentGoal();
      } else {
        this.stopAgentGoalWake();
        revokeHostExecutionGrant(this);
        const budgetEdit = /^edit --token-budget (\d+)$/.exec(command);
        const verifierEdit = /^verify ([\s\S]+)$/.exec(command);
        const create = /^(?:--token-budget (\d+)\s+)?([\s\S]+)$/.exec(command);
        goal = await this.agentGoalStore.mutate((current) => {
          if (budgetEdit && current && current.status !== 'complete') {
            const tokenBudget = Number(budgetEdit[1]);
            return {
              ...current,
              tokenBudget,
              status: tokenBudget <= current.tokensUsed ? 'budget_limited' : current.status === 'budget_limited' ? 'paused' : current.status,
            };
          }
          if (verifierEdit && current && current.status !== 'complete') {
            return {
              ...current,
              verifier: verifierEdit[1],
              blocker: undefined,
            };
          }
          if (command.startsWith('edit ') && current && current.status !== 'complete') {
            return {
              ...current,
              objective: command.slice(5).trim(),
              blocker: undefined,
            };
          }
          if (current && current.status !== 'complete') {
            throw new Error('An unfinished goal already exists. Use /goal edit, /goal resume or /goal clear.');
          }
          if (!create || create[2].startsWith('--token-budget') || /^(edit|verify)(?:\s|$)/.test(create[2])) {
            throw new Error('Use /goal [--token-budget N] <objective>.');
          }
          return newAgentGoal(create[2], create[1] ? Number(create[1]) : undefined);
        });
        if (this.activeRootSteering?.goalId === goal?.id && goal) {
          this.activeRootSteering = undefined;
        }
        this.agentGoalTurnController?.abort();
        this.agent.invalidateCommandVerifications?.();
        this.agent.stopGoalCommands?.(goal?.id);
        this.restoreAgentGoal();
      }
      this.addLogMessage('info', goal ? JSON.stringify(describeAgentGoal(goal)) : 'No goal is set for this chat.', true);
    } catch (error) {
      this.addLogMessage('error', error instanceof Error ? error.message : String(error), true);
      this.restoreAgentGoal();
    }
  }

  private stopAgentGoalWake() {
    this.agentGoalGeneration++;
    clearTimeout(this.agentGoalWakeTimer);
    this.agentGoalWakeTimer = undefined;
  }

  public restoreAgentGoal() {
    if (this.agentGoalWakeTimer || this.closing || !this.initialized || !this.agentGoalAllowed()) {
      return;
    }
    const generation = this.agentGoalGeneration;
    this.agentGoalWakeTimer = setTimeout(() => {
      this.agentGoalWakeTimer = undefined;
      void this.wakeAgentGoal(generation).catch((error) => logger.warn('Agent goal could not continue.', { error }));
    }, this.agentGoalRetryDelay);
    this.agentGoalWakeTimer.unref();
  }

  public async getManagedRestartGoal(): Promise<{ project: string; taskId: string; goalId: string } | undefined> {
    if (!this.writableGoalLoaded || !this.initialized || this.closing || !this.agentGoalAllowed() || this.pendingPlan() || this.getCurrentMode() !== 'agent') {
      return;
    }
    const goal = await this.agentGoalStore.read();
    if (goal?.status === 'active' && this.writableGoalLoaded && !this.closing) {
      return {
        project: this.project.baseDir,
        taskId: this.taskId,
        goalId: goal.id,
      };
    }
    return undefined;
  }

  public async resumeManagedRestartGoal(goalId: string): Promise<void> {
    if (!this.agentGoalAllowed() || this.pendingPlan() || this.getCurrentMode() !== 'agent') {
      return;
    }
    const goal = await this.agentGoalStore.read();
    if (goal?.id === goalId && goal.status === 'active') {
      await this.load(false);
    }
  }

  private async wakeAgentGoal(generation: number) {
    const canStart = (allowQueuedPrompts = false) =>
      !this.desktopCloseState &&
      generation === this.agentGoalGeneration &&
      this.initialized &&
      !this.closing &&
      !this.agentGoalPromptAdmissions &&
      !this.planAdmission &&
      !this.pendingPlan() &&
      !this.currentQuestion &&
      !this.isPromptRunning() &&
      (allowQueuedPrompts || !this.hasQueuedPrompts()) &&
      this.getCurrentMode() === 'agent' &&
      this.task.state !== DefaultTaskState.InProgress &&
      this.task.state !== DefaultTaskState.ReadyForImplementation;
    if (!canStart(this.task.state === DefaultTaskState.Interrupted)) {
      return;
    }
    const goal = await this.agentGoalStore.read();
    if (goal?.status !== 'active') {
      return;
    }
    const profile = await this.getTaskAgentProfile();
    if (!profile || !canStart(this.task.state === DefaultTaskState.Interrupted)) {
      return;
    }
    if (this.task.state === DefaultTaskState.Interrupted) {
      const record = await this.readRootTurn();
      if (
        !canStart(hasSteeringToRecover(record)) ||
        !record ||
        (record.goalId !== goal.id && goal.originTurnId !== record.turnId) ||
        record.state === 'error'
      ) {
        return;
      }
      if (
        record.noProgress &&
        !hasSteeringToRecover(record) &&
        (!record.noProgress.goalBinding || record.noProgress.goalBinding === goalVerificationBinding(goal))
      ) {
        return;
      }
      this.agentGoalRetryDelay = Math.min(30_000, this.agentGoalRetryDelay ? this.agentGoalRetryDelay * 2 : 2000);
      await this.resumeTask();
      return;
    }
    this.agentGoalRetryDelay = 0;
    const turnId = uuidv4();
    const goalTurn = this.createAgentGoalTurn(goal, turnId);
    try {
      await this.runPromptInAgent(
        profile,
        'agent',
        null,
        { id: turnId },
        undefined,
        undefined,
        undefined,
        false,
        false,
        undefined,
        undefined,
        undefined,
        goalTurn,
      );
    } finally {
      this.agentGoalTurnController = undefined;
      await this.finishAgentGoalTurn(goal.id, turnId);
      this.restoreAgentGoal();
    }
  }

  private async finishAgentGoalTurn(goalId: string, turnId: string) {
    await this.agentGoalStore.mutate((goal) => {
      if (goal?.id !== goalId || goal.lastTurnId === turnId) {
        return goal;
      }
      return {
        ...goal,
        lastTurnId: turnId,
        blocker: goal.blocker?.lastTurnId === turnId ? goal.blocker : undefined,
      };
    });
  }

  private async recoverGoalVerification(goal: AgentGoal, record: RootTurnRecord): Promise<GoalVerificationReceipt[]> {
    const checkpoint = goalVerificationCheckpointSchema.safeParse(record.goalVerification);
    if (
      !checkpoint.success ||
      record.goalId !== goal.id ||
      checkpoint.data.binding !== goalVerificationBinding(goal) ||
      record.pendingTools?.length ||
      hasSteeringToRecover(record)
    ) {
      return [];
    }
    const scope = await resolveGoalVerificationScope(this.getTaskDir());
    const revision = scope && (await goalWorktreeRevision(scope.root).catch(() => undefined));
    if (!scope || !revision) {
      return [];
    }
    const nativeTool = (name: string) => name === 'power---bash' || name === 'power---bash_poll';
    const observedResults = new Map<string, unknown>([
      ...(record.unmergedReceipts ?? []).filter(({ name }) => nativeTool(name)).map(({ id, output }) => [id, output] as const),
      ...record.messages.flatMap((message) =>
        message.role === 'tool'
          ? message.content
              .filter(({ toolName }) => nativeTool(toolName))
              .map(({ toolCallId, output }) => [toolCallId, 'value' in output ? output.value : undefined] as const)
          : [],
      ),
    ]);
    const hasValidVerificationOutput = ({ toolCallId, command, npmScriptIdentified }: GoalVerificationReceipt): boolean => {
      if (hasEmptyNativeTestReport(command, undefined, undefined)) {
        return false;
      }
      const needsNpmAttribution = !npmScriptIdentified && isNpmTestVerification(command);
      const saved = observedResults.get(toolCallId);
      try {
        const output: unknown = typeof saved === 'string' ? JSON.parse(saved) : saved;
        if (!output || typeof output !== 'object' || !('exitCode' in output)) {
          return !needsNpmAttribution;
        }
        const stdout = 'stdout' in output ? output.stdout : undefined;
        const stderr = 'stderr' in output ? output.stderr : undefined;
        return (
          output.exitCode === 0 &&
          !hasEmptyNativeTestReport(command, stdout, stderr) &&
          (!needsNpmAttribution || getNpmTestScriptAttribution(command, stdout) === true)
        );
      } catch {
        return !needsNpmAttribution;
      }
    };
    return checkpoint.data.receipts.filter(
      (receipt) =>
        observedResults.has(receipt.toolCallId) &&
        receipt.revision === revision &&
        !path.relative(receipt.root, scope.root) &&
        (goal.verifier ? receipt.command === goal.verifier : isProjectVerificationCommand(receipt.command)) &&
        hasValidVerificationOutput(receipt),
    );
  }

  private createAgentGoalTurn(goal: AgentGoal, turnId: string, restoredVerification: GoalVerificationReceipt[] = []): AgentGoalTurn {
    const controller = new AbortController();
    this.agentGoalTurnController = controller;
    let accountedAt = Date.now();
    const verified = new Map(restoredVerification.map((receipt) => [receipt.toolCallId, receipt]));
    const unattributedNpmResults = new Set<string>();
    const binding = goalVerificationBinding(goal);
    let completion: AgentGoal['evidence'];
    let verificationGeneration = 0;
    const matches = (current: AgentGoal | null): current is AgentGoal =>
      Boolean(current?.id === goal.id && current.objective === goal.objective && current.verifier === goal.verifier && current.status === 'active');
    const mutateGoal = async (update: (current: AgentGoal) => AgentGoal) =>
      this.agentGoalStore.mutate((current) => (matches(current) ? update(current) : current));
    return {
      goal,
      signal: controller.signal,
      readGoal: () => this.agentGoalStore.read(),
      getAvailableVerification: () => [...verified.values()].map(({ toolCallId, command }) => ({ toolCallId, command })),
      canExecute: async () => !this.closing && !controller.signal.aborted && matches(await this.agentGoalStore.read()),
      onUsage: async (tokens, countTime = true) => {
        const now = Date.now();
        const elapsed = countTime ? Math.max(0, now - accountedAt) : 0;
        if (countTime) {
          accountedAt = now;
        }
        const result = await this.agentGoalStore.mutate((current) => {
          if (!current || current.id !== goal.id) {
            return current;
          }
          const tokensUsed = current.tokensUsed + (tokens ?? 0);
          const limited = current.tokenBudget !== undefined && tokensUsed >= current.tokenBudget;
          const status =
            current.status === 'complete'
              ? 'complete'
              : limited
                ? 'budget_limited'
                : tokens === undefined && current.tokenBudget !== undefined
                  ? 'usage_limited'
                  : current.status;
          return {
            ...current,
            tokensUsed,
            timeUsedMs: current.timeUsedMs + elapsed,
            status,
          };
        });
        return !completion && matches(result);
      },
      reportUsageLimit: async () => {
        await mutateGoal((current) => ({
          ...current,
          status: 'usage_limited',
        }));
      },
      reportTerminalError: async () => {
        await mutateGoal((current) => ({ ...current, status: 'blocked' }));
      },
      invalidateVerification: (clearReceipts = false) => {
        verificationGeneration++;
        completion = undefined;
        if (clearReceipts) {
          verified.clear();
          unattributedNpmResults.clear();
        }
      },
      beginVerification: async (input) => {
        if (typeof input?.command !== 'string') {
          return;
        }
        const command = input.command.trim();
        if (command !== goal.verifier && (goal.verifier || !isProjectVerificationCommand(command))) {
          return;
        }
        const checkout = this.getTaskDir();
        const cwd = typeof input.cwd === 'string' ? input.cwd : undefined;
        const scope = await resolveGoalVerificationScope(checkout, cwd);
        if (!scope) {
          return;
        }
        const generation = verificationGeneration;
        const revision = await goalWorktreeRevision(scope.root).catch(() => undefined);
        return revision ? { command, revision, generation, scope } : undefined;
      },
      continueVerification: (verification) => ({
        ...verification,
        generation: verificationGeneration,
      }),
      acceptToolResult: async (id, verification, output, stillCurrent = () => true, persist) => {
        if (!verification || !output || typeof output !== 'object' || !('exitCode' in output)) {
          return;
        }
        const { command, generation } = verification;
        const current = () => !controller.signal.aborted && stillCurrent() && generation === verificationGeneration;
        const emptyReport =
          NATIVE_EMPTY_TEST_REPORT in output
            ? output[NATIVE_EMPTY_TEST_REPORT] === true
            : hasEmptyNativeTestReport(command, 'stdout' in output ? output.stdout : undefined, 'stderr' in output ? output.stderr : undefined);
        const npmScriptIdentified =
          NATIVE_NPM_TEST_SCRIPT_IDENTIFIED in output
            ? output[NATIVE_NPM_TEST_SCRIPT_IDENTIFIED] === true
            : getNpmTestScriptAttribution(command, 'stdout' in output ? output.stdout : undefined);
        if (output.exitCode === 0 && !emptyReport && npmScriptIdentified !== false) {
          const scope = await resolveGoalVerificationScope(this.getTaskDir());
          const revision =
            scope && !path.relative(verification.scope.root, scope.root) ? await goalWorktreeRevision(scope.root).catch(() => undefined) : undefined;
          if (!current() || revision !== verification.revision) {
            return;
          }
          const receipt: GoalVerificationReceipt = { toolCallId: id, command, revision, root: verification.scope.root };
          if (npmScriptIdentified) {
            receipt.npmScriptIdentified = true;
          }
          if (persist && !(await persist({ goalId: goal.id, binding, command, receipt, isCurrent: current }))) {
            return;
          }
          if (current()) {
            verified.set(id, receipt);
          }
        } else if (typeof output.exitCode === 'number' && current()) {
          if (output.exitCode === 0 && npmScriptIdentified === false) {
            unattributedNpmResults.add(id);
          }
          for (const [toolCallId, proof] of verified) {
            if (proof.command === command) {
              verified.delete(toolCallId);
            }
          }
          if (completion?.toolCallIds.some((toolCallId) => !verified.has(toolCallId))) {
            completion = undefined;
          }
          await persist?.({ goalId: goal.id, binding, command, isCurrent: current });
        }
      },
      proposeCompletion: async (summary, evidenceIds) => {
        if (evidenceIds.some((id) => !verified.has(id) && unattributedNpmResults.has(id))) {
          throw new Error(
            'Completion requires successful verification outputs. The npm lifecycle output does not identify the requested test script. Rerun the applicable verification with the npm script headings visible.',
          );
        }
        if (!evidenceIds.length || evidenceIds.some((id) => !verified.has(id))) {
          throw new Error('Completion requires successful verification outputs observed in this turn. Run the applicable checks and cite their tool call IDs.');
        }
        if (goal.verifier && !evidenceIds.some((id) => verified.get(id)?.command === goal.verifier)) {
          throw new Error('Completion requires a successful run of the verification command set by the user.');
        }
        if (!matches(await this.agentGoalStore.read()) || controller.signal.aborted) {
          throw new Error('The goal changed before completion could be recorded.');
        }
        completion = { turnId, summary, toolCallIds: evidenceIds };
        return 'Verification received. Completion is recorded when the history and usage are saved.';
      },
      commitCompletion: async () => {
        if (!completion || controller.signal.aborted) {
          return false;
        }
        const approved = completion;
        const proofs = approved.toolCallIds.map((id) => verified.get(id)).filter((proof) => proof !== undefined);
        if (proofs.length !== approved.toolCallIds.length) {
          return false;
        }
        const scope = await resolveGoalVerificationScope(this.getTaskDir());
        if (!scope || proofs.some((proof) => path.relative(proof.root, scope.root))) {
          return false;
        }
        const revision = await goalWorktreeRevision(scope.root).catch(() => undefined);
        if (proofs.some((proof) => proof.revision !== revision)) {
          return false;
        }
        const result = await mutateGoal((current) =>
          controller.signal.aborted || completion !== approved
            ? current
            : {
                ...current,
                status: 'complete',
                blocker: undefined,
                evidence: approved,
              },
        );
        if (result?.status !== 'complete' || result.evidence?.turnId !== turnId) {
          return false;
        }
        this.addLogMessage('info', `Goal completed. ${result.evidence.summary}`, true);
        return true;
      },
      reportBlocker: async (condition) => {
        const result = await mutateGoal((current) => {
          if (current.blocker?.lastTurnId === turnId) {
            return current;
          }
          const turns = current.blocker?.condition === condition ? current.blocker.turns + 1 : 1;
          return {
            ...current,
            status: turns >= 3 ? 'blocked' : 'active',
            blocker: { condition, turns, lastTurnId: turnId },
          };
        });
        if (!result || result.id !== goal.id) {
          throw new Error('The current goal changed.');
        }
        return result;
      },
    };
  }

  public restoreGovernedContinuation() {
    this.scheduleGovernedWake(0);
  }

  private scheduleGovernedWake(delay = 5000) {
    const goal = this.governedContinuation();
    if (
      this.workflowWakeTimer ||
      !goal ||
      (goal.state !== 'active' && !(goal.state === 'waiting' && (goal.retryAt || (goal.kind === 'queue' && goal.observedHead))))
    ) {
      return;
    }
    const generation = this.workflowWakeGeneration;
    this.workflowWakeTimer = setTimeout(() => {
      this.workflowWakeTimer = undefined;
      void this.wakeGovernedWork(generation).catch((error) => logger.warn('Ripresa del workflow non riuscita.', { error }));
    }, delay);
    this.workflowWakeTimer.unref();
  }

  private async wakeGovernedWork(generation: number) {
    if (generation !== this.workflowWakeGeneration) {
      return;
    }
    const policy = workflowProjectFor(this.getProjectDir());
    if (!policy) {
      return;
    }
    try {
      const goal = this.governedContinuation();
      if (!goal || this.isPromptRunning() || this.hasQueuedPrompts()) {
        return;
      }
      const eligible =
        goal.state === 'active' ||
        (goal.state === 'waiting' && goal.retryAt !== undefined && Date.now() >= goal.retryAt) ||
        (goal.kind === 'queue' &&
          goal.state === 'waiting' &&
          goal.observedHead &&
          ((await readDevelopmentHead(policy)) !== goal.observedHead ||
            (goal.observedValidation && (await readWorkflowValidationRevision(policy, this.managedPilotStatePath())) !== goal.observedValidation)));
      if (eligible && generation === this.workflowWakeGeneration && !this.isPromptRunning() && !this.hasQueuedPrompts()) {
        await this.resumeTask(generation);
      }
    } finally {
      if (generation === this.workflowWakeGeneration) {
        this.scheduleGovernedWake();
      }
    }
  }

  private governedContinuation():
    | {
        kind: 'queue' | 'task';
        state: string;
        approval?: string;
        revision?: string;
        observedHead?: string;
        observedValidation?: string;
        retryAt?: number;
        retryCount?: number;
      }
    | undefined {
    const goal = this.task.metadata?.governedContinuation;
    if (
      goal &&
      typeof goal === 'object' &&
      'kind' in goal &&
      (goal.kind === 'queue' || goal.kind === 'task') &&
      'state' in goal &&
      typeof goal.state === 'string'
    ) {
      const approval = 'approval' in goal && typeof goal.approval === 'string' && /^[a-f0-9]{64}$/.test(goal.approval) ? goal.approval : undefined;
      const revision = 'revision' in goal && typeof goal.revision === 'string' && /^[a-f0-9]{64}$/.test(goal.revision) ? goal.revision : undefined;
      const observedHead =
        'observedHead' in goal && typeof goal.observedHead === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(goal.observedHead)
          ? goal.observedHead
          : undefined;
      const observedValidation =
        'observedValidation' in goal && typeof goal.observedValidation === 'string' && /^[a-f0-9]{64}$/.test(goal.observedValidation)
          ? goal.observedValidation
          : undefined;
      const retryAt =
        'retryAt' in goal && typeof goal.retryAt === 'number' && Number.isSafeInteger(goal.retryAt) && goal.retryAt > 0 ? goal.retryAt : undefined;
      const retryCount =
        'retryCount' in goal && typeof goal.retryCount === 'number' && Number.isInteger(goal.retryCount) && goal.retryCount >= 0 && goal.retryCount <= 8
          ? goal.retryCount
          : undefined;
      return {
        kind: goal.kind,
        state: goal.state,
        approval,
        revision,
        observedHead,
        observedValidation,
        retryAt,
        retryCount,
      };
    }
    return undefined;
  }

  private tryCustomCommand(prompt: string, mode: Mode): boolean {
    if (!prompt.startsWith('/')) {
      return false;
    }

    const [name, ...args] = parseCommandArgs(prompt.slice(1));
    if (!name) {
      return false;
    }

    const isExtensionCommand = this.extensionManager.getCommands(this.project).some(({ command }) => command.name === name);
    const isCustomCommand = !!this.customCommandManager.getCommand(name);
    if (!isExtensionCommand && !isCustomCommand) {
      return false;
    }

    logger.info('Executing custom command from user prompt', { name, args });
    void this.runCustomCommand(name, args, mode);
    return true;
  }

  private getCurrentMode() {
    return this.task.currentMode || this.store.getProjectSettings(this.project.baseDir).currentMode || 'agent';
  }

  private async shouldStartAider(): Promise<boolean> {
    if (isGovernedWorkflow(this.getProjectDir())) {
      return false;
    }
    const agentProfile = await this.getTaskAgentProfile();
    return AIDER_MODES.includes(this.getCurrentMode()) || (agentProfile?.useAiderTools ?? false) || (agentProfile?.includeRepoMap ?? false);
  }

  private async reloadConnectorMessages() {
    await this.runCommand('clear', false);
    this.contextManager.toConnectorMessages().forEach((message) => {
      this.sendAddMessage(message.role, message.content, false);
    });
  }

  private findSkillActivationMessages(contextMessages: ContextMessage[]): ContextMessage[] {
    // Collect all skill activations with their skill names
    // We'll deduplicate by keeping only the most recent activation per skill
    const skillActivations: Map<
      string,
      {
        toolCall: ToolCallPart;
        assistantMsg: ContextMessage;
        toolMsg: ContextMessage;
        toolResultPart: ToolResultPart;
      }
    > = new Map();

    for (const message of contextMessages) {
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        // Collect skill activation tool calls from this message
        for (const part of message.content) {
          if (part.type === 'tool-call') {
            const [, toolName] = extractServerNameToolName(part.toolName);
            if (toolName === SKILLS_TOOL_ACTIVATE_SKILL) {
              // Extract skill name from the tool call input
              const skillName = (part.input as { skill: string })?.skill;
              if (!skillName) {
                continue;
              }

              // Find corresponding tool-result message
              const originalToolMsg = contextMessages.find(
                (m) => m.role === 'tool' && Array.isArray(m.content) && m.content.some((p) => p.type === 'tool-result' && p.toolCallId === part.toolCallId),
              );
              if (originalToolMsg) {
                // Find the tool result part
                const toolResultPart = (originalToolMsg.content as ToolContent).find((p) => p.type === 'tool-result' && p.toolCallId === part.toolCallId);
                if (toolResultPart) {
                  // Store the activation, overwriting any previous one for the same skill
                  // This keeps the most recent activation for each skill
                  skillActivations.set(skillName, {
                    toolCall: part,
                    assistantMsg: message,
                    toolMsg: originalToolMsg,
                    toolResultPart,
                  });
                }
              }
            }
          }
        }
      }
    }

    // Convert the deduplicated activations to the expected message format
    const skillMessages: ContextMessage[] = [];
    for (const { toolCall, assistantMsg, toolMsg, toolResultPart } of skillActivations.values()) {
      // Create a filtered assistant message that only contains the skill activation tool-call
      const filteredAssistantMsg: ContextMessage = {
        id: assistantMsg.id,
        role: assistantMsg.role as 'assistant',
        content: [toolCall],
        promptContext: assistantMsg.promptContext,
      };

      const filteredToolMsg: ContextMessage = {
        id: toolMsg.id,
        role: 'tool',
        content: [toolResultPart],
        promptContext: toolMsg.promptContext,
      };
      skillMessages.push(filteredAssistantMsg, filteredToolMsg);
    }

    return skillMessages;
  }

  public async smartCompactConversation(
    contextMessages?: ContextMessage[],
    infoMessage = 'Conversation smart-compacted.',
    options?: SmartCompactionOptions,
  ): Promise<ContextMessage[]> {
    if (!contextMessages) {
      contextMessages = await this.contextManager.getContextMessages();
    }

    if (contextMessages.length === 0) {
      this.addLogMessage('warning', 'No conversation to compact.');
      return [];
    }

    // backing up the current context before compacting for debugging purposes
    await this.contextManager.backupContext();

    if (options?.compactionLevel !== undefined) {
      this.smartCompactionLevel = Math.min(Math.max(Math.round(options.compactionLevel), 1), CompactionLevel.Max) as CompactionLevel;
    } else if (!options) {
      // Determine compaction level based on messages since last compaction
      const messagesSinceLastCompaction = contextMessages.length - this.lastSmartCompactionMessageCount;
      if (messagesSinceLastCompaction <= 3) {
        logger.info('Increasing compaction level to aggressive due to low message count since last compaction.', {
          messagesSinceLastCompaction,
          smartCompactionLevel: this.smartCompactionLevel,
        });
        this.smartCompactionLevel = Math.min(this.smartCompactionLevel + 1, CompactionLevel.Max) as CompactionLevel;
      } else if (messagesSinceLastCompaction > 5 && this.smartCompactionLevel > CompactionLevel.One) {
        logger.info('Decreasing compaction level to mild due to high message count since last compaction.', {
          messagesSinceLastCompaction,
        });
        this.smartCompactionLevel = Math.max(this.smartCompactionLevel - 1, CompactionLevel.One) as CompactionLevel;
      }
      // else: 4-5 messages since last compaction → keep current level
    }

    logger.debug('Current compaction level:', {
      smartCompactionLevel: this.smartCompactionLevel,
    });
    const protectedMessageCount = options?.protectedMessageCount ?? 10;
    const passes: SmartCompactionPassSelection | undefined = options?.passes;
    const compactedMessages = await smartCompactMessages(contextMessages, protectedMessageCount, this.smartCompactionLevel, passes);

    this.lastSmartCompactionMessageCount = compactedMessages.length;

    this.contextManager.setContextMessages(compactedMessages);
    await this.contextManager.loadMessages(compactedMessages, false);
    await this.updateContextInfo();
    this.addLogMessage('info', infoMessage, false, undefined, ['undoContextChange']);

    return compactedMessages;
  }

  public async compactConversation(
    mode: Mode,
    customInstructions?: string,
    profile: AgentProfile | null = null,
    contextMessages?: ContextMessage[],
    promptContext?: PromptContext,
    abortSignal?: AbortSignal,
    waitForAgentCompletion = true,
    loadingMessage = 'Compacting conversation...',
    retainInitialUserMessage = true,
    onGoalUsage?: AgentGoalUsage,
  ): Promise<boolean> {
    // Get profile if not provided
    if (!profile) {
      profile = await this.getTaskAgentProfile();
    }
    if (!contextMessages) {
      contextMessages = await this.contextManager.getContextMessages();
    }

    const userMessage = contextMessages.find((msg) => msg.role === MessageRole.User);

    if (!userMessage) {
      this.addLogMessage('warning', 'No conversation to compact.', false, promptContext);
      return false;
    }

    const currentTaskState = this.task.state;
    await this.saveTask({
      state: DefaultTaskState.InProgress,
    });

    // Find skill activation messages before generating summary
    const skillMessages = this.findSkillActivationMessages(contextMessages);

    this.addLogMessage('loading', loadingMessage);
    this.isCompacting = true;
    const manualController = abortSignal ? undefined : new AbortController();
    if (manualController) {
      this.manualCompactionControllers.add(manualController);
    }
    const compactionSignal = abortSignal ?? manualController?.signal;
    let applied = false;

    try {
      const summaries: ContextMessage[] = [];
      if (!AIDER_MODES.includes(mode)) {
        // Agent mode logic
        if (!profile) {
          throw new Error('No active Agent profile found');
        }

        const compactConversationAgentProfile: AgentProfile = {
          ...COMPACT_CONVERSATION_AGENT_PROFILE,
          provider: profile.provider,
          model: profile.model,
        };

        if (waitForAgentCompletion) {
          await this.waitForCurrentAgentToFinish();
        }
        const compactPrompt = await this.promptsManager.getCompactConversationPrompt(this, customInstructions);
        compactionSignal?.throwIfAborted();
        const agentMessages = await this.runScopedAgent(
          this,
          compactConversationAgentProfile,
          compactPrompt,
          'compact-conversation',
          promptContext,
          contextMessages,
          [],
          undefined,
          false,
          compactionSignal,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          onGoalUsage,
        );
        if (waitForAgentCompletion) {
          this.resolveAgentRunPromises();
        }

        const summary = agentMessages.findLast((message) => message.role === 'assistant' && extractTextContent(message.content).trim());
        if (summary?.role === 'assistant') {
          const content = extractUsableSummary(extractTextContent(summary.content));
          if (content) {
            summaries.push({ ...summary, content });
          }
        }
      } else {
        const compactPrompt = await this.promptsManager.getCompactConversationPrompt(this, customInstructions);
        compactionSignal?.throwIfAborted();
        const responses = await this.sendPromptToAider(compactPrompt, undefined, 'ask', undefined, [], undefined);

        for (const response of responses) {
          const content = extractUsableSummary(response.content);
          if (content) {
            summaries.push({
              id: response.messageId,
              role: MessageRole.Assistant,
              content,
              promptContext,
            });
          }
        }
      }

      if (compactionSignal?.aborted) {
        return false;
      }
      if (!summaries.length) {
        this.addLogMessage('info', 'No summary was generated. Original conversation preserved.', false, promptContext);
        return false;
      }

      const retainedUser =
        retainInitialUserMessage || AIDER_MODES.includes(mode)
          ? userMessage
          : { ...userMessage, content: 'Continue the task described in the conversation summary.' };
      const finalMessages: ContextMessage[] = [retainedUser, ...skillMessages, ...summaries];
      await this.contextManager.applyCompaction(finalMessages, compactionSignal);
      applied = true;

      this.sendContextInfoUpdated();
      await this.updateContextInfo();
      this.addLogMessage('info', 'Conversation compacted.', false, undefined, ['undoContextChange']);
    } catch (error) {
      if (applied || !compactionSignal?.aborted) {
        logger.error('Failed to compact conversation', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
          mode,
          error: error instanceof Error ? error.message : String(error),
        });
        this.addLogMessage('error', applied ? 'Conversation compacted, but the context could not be refreshed.' : 'Failed to compact conversation.');
      }
      // Prevent memory leaks by cleaning up pending prompt resources
      if (!AIDER_MODES.includes(mode) && waitForAgentCompletion) {
        this.resolveAgentRunPromises();
      } else if (AIDER_MODES.includes(mode)) {
        this.promptFinished();
      }
    } finally {
      this.isCompacting = false;
      if (manualController) {
        this.manualCompactionControllers.delete(manualController);
      }
      await this.saveTask({
        state: currentTaskState,
      });

      if (waitForAgentCompletion) {
        await this.runNextQueuedPrompt();
      }
    }
    return applied;
  }

  public async handoffConversation(
    mode: Mode,
    focus: string = '',
    execute = false,
    contextMessages?: ContextMessage[],
    waitForAgentCompletion = true,
    loadingMessage = 'Preparing handoff...',
  ): Promise<void> {
    if (!contextMessages) {
      // Get context messages
      contextMessages = await this.contextManager.getContextMessages();
      const userMessage = contextMessages[0];

      if (!userMessage) {
        throw new Error('No conversation to handoff. Please send at least one message before using /handoff.');
      }
    }

    this.addLogMessage('loading', loadingMessage, false, undefined, ['interrupt']);

    // Get context files to transfer
    const contextFiles = await this.getContextFiles();

    let generatedPrompt: string | undefined;

    try {
      const handoffPrompt = await this.promptsManager.getHandoffPrompt(this, focus.trim().length ? focus.trim() : undefined);

      if (!AIDER_MODES.includes(mode)) {
        // Agent mode logic
        const profile = await this.getTaskAgentProfile();
        if (!profile) {
          throw new Error('No active Agent profile found');
        }

        const handoffAgentProfile: AgentProfile = {
          ...HANDOFF_AGENT_PROFILE,
          provider: profile.provider,
          model: profile.model,
        };

        if (waitForAgentCompletion) {
          await this.waitForCurrentAgentToFinish();
        }
        generatedPrompt = await this.agent.generateText(
          `${handoffAgentProfile.provider}/${handoffAgentProfile.model}`,
          '',
          handoffPrompt,
          this.getProjectDir(),
          await this.contextManager.getContextMessages(),
          true,
          undefined,
          this.task.id,
        );
      } else {
        const responses = await this.sendPromptToAider(handoffPrompt, undefined, 'ask');

        if (responses.length > 0 && responses[0].content) {
          generatedPrompt = extractTextContent(responses[0].content);
        }
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.addLogMessage('loading', '', true);
      this.addLogMessage('error', `Handoff failed: ${errorMsg}`);
      logger.error('Handoff prompt generation failed:', errorMsg);
      return;
    }

    this.addLogMessage('loading', '', true);

    if (!generatedPrompt) {
      logger.warn('Handoff prompt generation cancelled or failed.');
      return;
    }

    // Create new task without sending event (sendEvent flag defaults to true)
    const newTaskData = await this.project.createNewTask({
      parentId: this.task.parentId || this.taskId,
      sendEvent: false,
      autonomyMode: execute ? this.task.autonomyMode : undefined,
      activate: true,
    });

    // Get the newly created Task instance
    const newTask = this.project.getTask(newTaskData.id);
    if (!newTask) {
      throw new Error('Failed to get newly created task');
    }

    await newTask.init();

    // Add prompt to new task
    await newTask.savePromptOnly(generatedPrompt, false);

    // Transfer context files
    await newTask.addFiles(...contextFiles);

    if (execute) {
      await newTask.resumeTask();
    }

    // Send task-created event to trigger activation and handoff
    this.eventManager.sendTaskCreated(newTask.task, true);
  }

  public async generateContextMarkdown(): Promise<string | null> {
    logger.info('Exporting context to Markdown:', {
      baseDir: this.project.baseDir,
    });
    return await this.contextManager.generateContextMarkdown();
  }

  updateTokensInfo(data: Partial<TokensInfoData>) {
    this.tokensInfo = {
      ...this.tokensInfo,
      ...data,
    };

    this.eventManager.sendUpdateTokensInfo(this.tokensInfo);
  }

  async updateContextInfo(checkContextFilesIncluded = false, checkRepoMapIncluded = false) {
    void this.debouncedUpdateContextInfo(checkContextFilesIncluded, checkRepoMapIncluded);
    void this.sendSkillsUpdated();
  }

  private debouncedUpdateContextInfo = debounce(async (checkContextFilesIncluded = false, checkRepoMapIncluded = false) => {
    void this.sendRequestContextInfo();
    await this.updateAgentEstimatedTokens(checkContextFilesIncluded, checkRepoMapIncluded);
  }, 500);

  private async sendRequestContextInfo() {
    const contextFiles = await this.getContextFiles();
    this.findMessageConnectors('request-context-info').forEach((connector) =>
      connector.sendRequestTokensInfoMessage(this.contextManager.toConnectorMessages(), contextFiles),
    );
  }

  public async updateAutocompletionData(words?: string[], force = false, useGit = true) {
    logger.debug('Updating autocompletion data', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      words: words?.length,
    });
    if (words) {
      this.eventManager.sendUpdateAutocompletion(this.project.baseDir, this.taskId, words);
    }

    const allFiles = await getAllFiles(this.getTaskDir(), useGit);
    if (force || !this.autocompletionAllFiles || !isEqual(this.autocompletionAllFiles, allFiles)) {
      this.eventManager.sendUpdateAutocompletion(this.project.baseDir, this.taskId, words, allFiles);
    }
    this.autocompletionAllFiles = allFiles;
  }

  async updateAgentEstimatedTokens(checkContextFilesIncluded = false, checkRepoMapIncluded = false) {
    logger.debug('Updating agent estimated tokens', {
      baseDir: this.project.baseDir,
      checkContextFilesIncluded,
      checkRepoMapIncluded,
    });
    const agentProfile = await this.getTaskAgentProfile();
    if (!agentProfile || (checkContextFilesIncluded && !agentProfile.includeContextFiles && checkRepoMapIncluded && !agentProfile.includeRepoMap)) {
      return;
    }

    void this.debouncedEstimateTokens(agentProfile);
  }

  private debouncedEstimateTokens = debounce(async (agentProfile: AgentProfile) => {
    const tokens = await this.agent.estimateTokens(this, agentProfile);

    this.updateTokensInfo({
      agent: {
        cost: this.task.agentTotalCost,
        tokens,
        tokensEstimated: true,
      },
    });
  }, 500);

  public async getEstimatedTokens(): Promise<number> {
    const agentProfile = await this.getTaskAgentProfile();
    if (!agentProfile) {
      return 0;
    }
    return this.agent.estimateTokens(this, agentProfile);
  }

  async settingsChanged(oldSettings: SettingsData, newSettings: SettingsData) {
    // For old profile, we can't easily get it from old settings since they're now file-based
    // We'll just use null for old profile comparison
    // Note: agent profile changes are now handled differently since profiles are file-based

    // Check for changes in agent config properties that affect token count
    const modelChanged = false; // oldAgentProfile is null, so no change
    const disabledServersChanged = false; // oldAgentProfile is null, so no change
    const toolApprovalsChanged = false; // oldAgentProfile is null, so no change
    const includeContextFilesChanged = false; // oldAgentProfile is null, so no change
    const includeRepoMapChanged = false; // oldAgentProfile is null, so no change
    const useAiderToolsChanged = false; // oldAgentProfile is null, so no change
    const usePowerToolsChanged = false; // oldAgentProfile is null, so no change
    const customInstructionsChanged = false; // oldAgentProfile is null, so no change

    const agentSettingsAffectingTokensChanged =
      modelChanged ||
      disabledServersChanged ||
      toolApprovalsChanged ||
      includeContextFilesChanged ||
      includeRepoMapChanged ||
      useAiderToolsChanged ||
      usePowerToolsChanged ||
      customInstructionsChanged;

    if (agentSettingsAffectingTokensChanged) {
      logger.debug('Agent settings affecting token count changed, updating estimated tokens.');
      void this.updateContextInfo();
    }

    if (!this.initialized) {
      return;
    }

    // Check for changes in Aider
    const aiderEnvVarsChanged = oldSettings.aider.environmentVariables !== newSettings.aider.environmentVariables;
    const aiderOptionsChanged = oldSettings.aider.options !== newSettings?.aider.options;
    const aiderAutoCommitsChanged = oldSettings.aider.autoCommits !== newSettings?.aider.autoCommits;
    const aiderWatchFilesChanged = oldSettings.aider.watchFiles !== newSettings?.aider.watchFiles;
    const aiderCachingEnabledChanged = oldSettings.aider.cachingEnabled !== newSettings?.aider.cachingEnabled;
    const aiderConfirmBeforeEditChanged = oldSettings.aider.confirmBeforeEdit !== newSettings?.aider.confirmBeforeEdit;
    const proxyChanged = oldSettings.proxy?.enabled !== newSettings.proxy?.enabled || oldSettings.proxy?.url !== newSettings.proxy?.url;

    if (
      (aiderOptionsChanged || aiderAutoCommitsChanged || aiderWatchFilesChanged || aiderCachingEnabledChanged || aiderConfirmBeforeEditChanged) &&
      (await this.shouldStartAider())
    ) {
      logger.debug('Aider options changed, restarting Aider.');
      void this.aiderManager.start(true);
    } else if (aiderEnvVarsChanged || proxyChanged) {
      logger.debug('Aider environment variables changed, updating connectors.');
      const updatedEnvironmentVariables = {
        ...getEnvironmentVariablesForAider(newSettings, this.project.baseDir),
        ...getNetworkEnvVars(newSettings, this.store.getProviders()),
      };
      this.sendUpdateEnvVars(updatedEnvironmentVariables);
    }
  }

  async modelsUpdated() {
    await this.sendUpdateModelsInfo();
  }

  async projectSettingsChanged(oldSettings: ProjectSettings, newSettings: ProjectSettings) {
    const modeChanged = oldSettings.currentMode !== newSettings.currentMode;
    const agentProfileIdChanged = oldSettings.agentProfileId !== newSettings.agentProfileId;
    const disabledRulesChanged = JSON.stringify(oldSettings.disabledRuleFiles) !== JSON.stringify(newSettings.disabledRuleFiles);
    const disabledSkillsChanged = JSON.stringify(oldSettings.disabledSkills) !== JSON.stringify(newSettings.disabledSkills);

    if (agentProfileIdChanged || modeChanged || disabledRulesChanged) {
      void this.sendContextFilesUpdated();
    }
    if (disabledRulesChanged) {
      void this.updateAgentEstimatedTokens();
    }
    if (disabledSkillsChanged) {
      void this.sendSkillsUpdated();
    }
  }

  private sendUpdateEnvVars(environmentVariables: Record<string, unknown>) {
    this.aiderManager.sendUpdateEnvVars(environmentVariables);
  }

  private getTodoFilePath(): string {
    return path.join(this.project.baseDir, AIDER_DESK_TASKS_DIR, this.taskId, AIDER_DESK_TODOS_FILE);
  }

  public async readTodoFile(): Promise<{
    initialUserPrompt: string;
    items: TodoItem[];
  } | null> {
    const todoFilePath = this.getTodoFilePath();
    try {
      const content = await fs.readFile(todoFilePath, 'utf8');
      return JSON.parse(content);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  public async writeTodoFile(data: { initialUserPrompt: string; items: TodoItem[] }): Promise<void> {
    await atomicWriteJsonFile(this.getTodoFilePath(), data);
  }

  public async saveWorkerHistory(workerId: string, record: WorkerRecord): Promise<void> {
    await atomicWriteJsonFile(this.workerHistoryPath(workerId), record);
  }

  private async readRootTurn(): Promise<RootTurnRecord | undefined> {
    try {
      const record = JSON.parse(await fs.readFile(path.join(path.dirname(this.taskDataPath), 'root-turn.json'), 'utf8')) as RootTurnRecord;
      return record && Array.isArray(record.messages) ? record : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return undefined;
    }
  }

  private async savedRootCardUpdate(duringClose = false): Promise<Partial<TaskData> | undefined> {
    const id = this.task.metadata?.recoverableRootTurn;
    const { state, startedAt, agentProfileId, provider, model, currentMode } = this.task;
    const available = () =>
      !this.task.archived &&
      this.task.state === state &&
      this.task.startedAt === startedAt &&
      this.task.agentProfileId === agentProfileId &&
      this.task.provider === provider &&
      this.task.model === model &&
      this.task.currentMode === currentMode &&
      this.task.metadata?.recoverableRootTurn === id &&
      !this.hasQueuedPrompts() &&
      (duringClose ? !this.currentPromptContext : !this.closing && !this.isPromptRunning() && this.finalizingRootTurn !== id);
    if (
      typeof id !== 'string' ||
      (state !== DefaultTaskState.InProgress && state !== DefaultTaskState.Interrupted) ||
      !available() ||
      isGovernedWorkflow(this.getProjectDir())
    ) {
      return undefined;
    }
    try {
      const record = await this.readRootTurn();
      const profile = await this.getTaskAgentProfile();
      const matches = () =>
        available() &&
        record?.directory === this.getTaskDir() &&
        record.epoch === this.workerEpoch() &&
        record.profileId === profile?.id &&
        record.provider === profile?.provider &&
        record.model === profile?.model;
      if (!record || record.turnId !== id || !profile || !matches()) {
        return undefined;
      }
      if (record.state !== 'success') {
        return state === DefaultTaskState.InProgress ? { state: DefaultTaskState.Interrupted } : undefined;
      }
      if (
        !startedAt ||
        this.task.completedAt ||
        this.task.metadata?.settledRootTurn === id ||
        record.noProgress ||
        record.pendingSteering?.length ||
        record.pendingTools?.length ||
        record.unmergedReceipts?.length ||
        record.designReview?.receipt?.verdict === 'fail'
      ) {
        return undefined;
      }
      if (record.goalId) {
        const goal = await this.agentGoalStore.read();
        if (goal?.id !== record.goalId || goal.status !== 'complete') {
          return undefined;
        }
      }
      const mode = record.mode ?? 'agent';
      const pendingPlan = this.pendingPlan();
      if (mode !== this.getCurrentMode() || (pendingPlan && pendingPlan.turnId !== id)) {
        return undefined;
      }
      const lastUser = record.messages.findLast((message) => message.role === 'user');
      if (!lastUser || (await this.contextManager.lastUserIdForRecovery()) !== lastUser.id || !matches()) {
        return undefined;
      }
      let completion = record.cardCompletion;
      if (!completion) {
        // Older clients wrote the final assistant timestamp but no card disposition.
        const final = record.messages.at(-1);
        if (
          !record.messages.some((message) => message.role === 'user' && message.id === id) ||
          final?.role !== 'assistant' ||
          (final.promptContext && final.promptContext.id !== id) ||
          !extractTextContent(final.content).trim() ||
          typeof final.timestamp !== 'number' ||
          !Number.isFinite(final.timestamp) ||
          typeof lastUser.timestamp !== 'number' ||
          !(final.timestamp >= lastUser.timestamp)
        ) {
          return undefined;
        }
        completion = { startedAt, completedAt: new Date(final.timestamp).toISOString(), state: this.completedCardState(mode, record.messages) };
      }
      const end = Date.parse(completion.completedAt);
      if (
        completion.startedAt !== startedAt ||
        !(end >= Date.parse(startedAt)) ||
        (completion.state !== DefaultTaskState.ReadyForReview && completion.state !== DefaultTaskState.ReadyForImplementation)
      ) {
        return undefined;
      }
      return {
        state: completion.state,
        completedAt: completion.completedAt,
        interruptedAt: undefined,
        metadata: { ...this.task.metadata, settledRootTurn: id },
      };
    } catch (error) {
      logger.warn('Could not inspect the saved task completion.', { taskId: this.taskId, error });
      return undefined;
    }
  }

  private async reconcileInterruptedRootTurn() {
    const turnId = this.task.metadata?.recoverableRootTurn;
    const initialState = this.task.state;
    const update = await this.savedRootCardUpdate();
    if (update && this.task.state === initialState && this.task.metadata?.recoverableRootTurn === turnId && !this.closing && !this.isPromptRunning()) {
      this.rootTurnInUse = true;
      try {
        if (update.state === DefaultTaskState.Interrupted) {
          await this.saveTask({ ...update, interruptedAt: new Date().toISOString(), completedAt: undefined });
        } else {
          await this.saveTask(update, false);
        }
      } finally {
        this.rootTurnInUse = false;
      }
    }
    return this.task.state;
  }

  private async settleCardOnStop() {
    const recovered = await this.savedRootCardUpdate(true);
    if (this.task.state !== DefaultTaskState.InProgress) {
      return;
    }
    if (recovered && recovered.state !== DefaultTaskState.Interrupted) {
      await this.saveTask(recovered);
    } else {
      await this.saveTask({ state: DefaultTaskState.Interrupted, interruptedAt: new Date().toISOString(), completedAt: undefined });
    }
  }

  private async saveRootTurn(record: RootTurnRecord): Promise<void> {
    await atomicWriteJsonFile(path.join(path.dirname(this.taskDataPath), 'root-turn.json'), record);
  }

  public workerEpoch(): string | undefined {
    const epoch = this.task.metadata?.workerEpoch;
    return typeof epoch === 'string' ? epoch : undefined;
  }

  public trackWorkerRun(run: Promise<unknown>): void {
    this.workerRuns.add(run);
    const release = () => this.workerRuns.delete(run);
    void run.then(release, release);
  }

  public get hasPendingWorkerRuns(): boolean {
    return this.workerRuns.size > 0;
  }

  public claimWorkerTurn(workerId: string): boolean {
    if (this.closing || this.activeWorkerIds.has(workerId)) {
      return false;
    }
    this.activeWorkerIds.add(workerId);
    return true;
  }

  public releaseWorkerTurn(workerId: string): void {
    this.activeWorkerIds.delete(workerId);
  }

  public async readWorkerHistory(workerId: string): Promise<WorkerRecord | undefined> {
    try {
      const history = JSON.parse(await fs.readFile(this.workerHistoryPath(workerId), 'utf8'));
      if (typeof history?.profileId === 'string' && Array.isArray(history.messages)) {
        return history.epoch === this.workerEpoch() ? history : undefined;
      }
      throw new Error('Invalid subagent history.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return undefined;
    }
  }

  public async listWorkerHistory(): Promise<{ workerId: string; record: WorkerRecord }[]> {
    const directory = path.join(path.dirname(this.taskDataPath), 'workers');
    let files: string[];
    try {
      files = await fs.readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const records = await Promise.all(
      files
        .filter((name) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.json$/.test(name))
        .map(async (name) => {
          const workerId = name.slice(0, -5);
          const record = await this.readWorkerHistory(workerId).catch((error) => {
            logger.warn('Ignoring an unreadable worker checkpoint.', {
              workerId,
              error,
            });
            return undefined;
          });
          return record && { workerId, record };
        }),
    );
    return records.filter((record) => record !== undefined);
  }

  private workerHistoryPath(workerId: string): string {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(workerId)) {
      throw new Error('Invalid subagent ID.');
    }
    return path.join(path.dirname(this.taskDataPath), 'workers', `${workerId}.json`);
  }

  public async getTodos(): Promise<TodoItem[]> {
    const data = await this.readTodoFile();
    return data?.items || [];
  }

  public async setTodos(items: TodoItem[], initialUserPrompt = ''): Promise<void> {
    await this.writeTodoFile({ initialUserPrompt, items });
  }

  public async addTodo(name: string): Promise<TodoItem[]> {
    const data = await this.readTodoFile();
    const currentItems = data?.items || [];
    const newItem: TodoItem = { name, completed: false };
    const updatedItems = [...currentItems, newItem];
    await this.writeTodoFile({
      initialUserPrompt: data?.initialUserPrompt || '',
      items: updatedItems,
    });
    return updatedItems;
  }

  public async updateTodo(name: string, updates: Partial<TodoItem>): Promise<TodoItem[]> {
    const data = await this.readTodoFile();
    if (!data) {
      throw new Error('No todo items found to update');
    }

    const itemIndex = data.items.findIndex((item) => item.name === name);
    if (itemIndex === -1) {
      throw new Error(`Todo item with name "${name}" not found`);
    }

    data.items[itemIndex] = { ...data.items[itemIndex], ...updates };
    await this.writeTodoFile(data);
    return data.items;
  }

  public async deleteTodo(name: string): Promise<TodoItem[]> {
    const data = await this.readTodoFile();
    if (!data) {
      throw new Error('No todo items found to delete');
    }

    const updatedItems = data.items.filter((item) => item.name !== name);
    await this.writeTodoFile({
      initialUserPrompt: data.initialUserPrompt,
      items: updatedItems,
    });
    return updatedItems;
  }

  public async clearAllTodos(): Promise<TodoItem[]> {
    const data = await this.readTodoFile();
    if (!data) {
      throw new Error('No todo items found to clear');
    }

    await this.writeTodoFile({
      initialUserPrompt: data.initialUserPrompt,
      items: [],
    });
    return [];
  }

  async initProjectAgentsFile(args?: string): Promise<void> {
    logger.info('Initializing AGENTS.md file', {
      baseDir: this.project.baseDir,
    });

    this.addLogMessage('loading', 'Analyzing project to create AGENTS.md...');

    const messages = await this.contextManager.getContextMessages();
    const files = this.contextManager.getContextFiles();
    // clear context before execution
    this.contextManager.clearMessages(false);
    this.contextManager.setContextFiles([], false);

    try {
      // Get the active agent profile
      const activeProfile = await this.getTaskAgentProfile();
      if (!activeProfile) {
        throw new Error('No active agent profile found');
      }

      const initProjectRulesAgentProfile: AgentProfile = {
        ...INIT_PROJECT_AGENTS_PROFILE,
        provider: activeProfile.provider,
        model: activeProfile.model,
      };

      const systemPrompt = await this.promptsManager.getInitProjectSystemPrompt(this);
      const userPrompt = args ? `/init ${args}` : '/init';

      // Run the agent with the modified profile, using init-project template as system prompt
      await this.runPromptInAgent(initProjectRulesAgentProfile, 'init-project-agents-file', userPrompt, { id: uuidv4() }, undefined, undefined, systemPrompt);

      // Check if the AGENTS.md file was created
      const projectAgentsPath = path.join(this.project.baseDir, 'AGENTS.md');
      const projectAgentsFileExists = await fileExists(projectAgentsPath);

      if (projectAgentsFileExists) {
        logger.info('AGENTS.md file created successfully', {
          path: projectAgentsPath,
        });
      } else {
        logger.warn('AGENTS.md file was not created');
        this.addLogMessage('warning', 'AGENTS.md file was not created.');
      }
    } catch (error) {
      logger.error('Error initializing AGENTS.md file:', error);
      this.addLogMessage('error', `Failed to initialize AGENTS.md file: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      this.contextManager.setContextFiles(files, false);
      this.contextManager.setContextMessages(messages, false);
    }
  }

  private async runExtensionCommand(extensionCommand: RegisteredCommand, args: string[], mode: Mode, images?: string[]): Promise<void> {
    const { command } = extensionCommand;

    logger.info('Running extension command:', {
      commandName: command.name,
      args,
    });
    this.telemetryManager.captureCustomCommand(command.name, args.length, mode);

    // Images attached to the prompt are automatically included in the first prompt submitted
    // by the extension (via runPrompt/runPromptInAgent), unless it passes images explicitly
    this.pendingCommandImages = images;

    try {
      // Execute the command - extension is fully responsible for its logic
      await this.extensionManager.executeCommand(command.name, args, this.project, this, images);
    } catch (error) {
      logger.error('Extension command execution failed:', error);
      this.addLogMessage('error', `Extension command failed: ${error instanceof Error ? error.message : String(error)}`);
      this.eventManager.sendCustomCommandError(this.project.baseDir, this.taskId, `Extension command execution failed: ${command.name}`);
    } finally {
      this.pendingCommandImages = undefined;
    }

    await this.project.addToInputHistory(`/${command.name}${args.length > 0 ? ' ' + args.join(' ') : ''}`);
  }

  takePendingCommandImages(): string[] | undefined {
    const images = this.pendingCommandImages;
    this.pendingCommandImages = undefined;
    return images;
  }

  public async runCustomCommand(commandName: string, args: string[], mode: Mode = 'agent', images?: string[]): Promise<void> {
    if (this.desktopCloseState === 'closing' || checkoutIsClosing(this.getTaskDir())) {
      return;
    }
    this.reopenDesktopSession();
    if (isGovernedWorkflow(this.getProjectDir())) {
      throw new Error('Usa il flusso governato per i comandi di questo progetto.');
    }
    if (this.isPromptRunning()) {
      // Queue the custom command for later execution
      const queuedPrompt: QueuedPromptData = {
        id: uuidv4(),
        text: `/${commandName}${args.length > 0 ? ' ' + args.join(' ') : ''}`,
        mode,
        timestamp: Date.now(),
        customCommand: { name: commandName, args, images },
      };
      this.queuedPrompts.push(queuedPrompt);
      this.eventManager.sendQueuedPromptsUpdated(this.project.baseDir, this.taskId, this.queuedPrompts);
      return;
    }

    // First, check if this is an extension command
    const extensionCommand = this.extensionManager.getCommands(this.project).find((c) => c.command.name === commandName);

    if (extensionCommand) {
      // Handle extension command execution
      await this.runExtensionCommand(extensionCommand, args, mode, images);
      return;
    }

    // Fall back to file-based custom command
    let command = this.customCommandManager.getCommand(commandName);
    if (!command) {
      this.addLogMessage('error', `Custom command '${commandName}' not found.`);
      this.eventManager.sendCustomCommandError(this.project.baseDir, this.taskId, `Invalid command: ${commandName}`);
      return;
    }

    if (args.length < command.arguments.filter((arg) => arg.required !== false).length) {
      this.addLogMessage(
        'error',
        `Not enough arguments for command '${commandName}'. Expected arguments:\n${command.arguments
          .map((arg, idx) => `${idx + 1}: ${arg.description}${arg.required === false ? ' (optional)' : ''}`)
          .join('\n')}`,
      );
      this.eventManager.sendCustomCommandError(this.project.baseDir, this.taskId, `Argument mismatch for command: ${commandName}`);
      return;
    }

    this.addLogMessage('loading', 'Executing custom command...');

    const extensionResult = await this.extensionManager.dispatchEvent('onCustomCommandExecuted', { command, mode }, this.project, this);
    if (extensionResult.blocked) {
      logger.debug('Custom command execution blocked by extension');
      this.addLogMessage('loading', '', true);
      return;
    }

    let prompt = extensionResult.prompt;
    command = extensionResult.command;
    mode = extensionResult.mode;

    logger.info('Running custom command:', { commandName, args, mode });
    this.telemetryManager.captureCustomCommand(commandName, args.length, mode);

    if (!prompt) {
      try {
        prompt = await this.customCommandManager.processCommandTemplate(command, args, this.getTaskDir());
      } catch (error) {
        // Handle shell command execution errors
        if (error instanceof ShellCommandError) {
          this.addLogMessage(
            'error',
            `Shell command failed: ${error.command}
${error.stderr}`,
            true,
          );
          return;
        }
        // Re-throw other errors
        throw error;
      }
    }

    await this.project.addToInputHistory(`/${commandName}${args.length > 0 ? ' ' + args.join(' ') : ''}`);

    const promptContext: PromptContext = {
      id: uuidv4(),
    };

    this.addUserMessage(promptContext.id, prompt, undefined, images);

    try {
      if (!AIDER_MODES.includes(mode)) {
        // Agent mode logic
        const profile = await this.getTaskAgentProfile();
        if (!profile) {
          this.addLogMessage('error', 'No active Agent profile found');
          return;
        }

        const systemPrompt = await this.promptsManager.getSystemPrompt(
          this.store.getSettings(),
          this,
          profile,
          command.autonomyMode ?? this.task.autonomyMode ?? DEFAULT_AUTONOMY_MODE,
        );

        const messages = command.includeContext === false ? [] : undefined;
        const contextFiles = command.includeContext === false ? [] : undefined;
        this.addLogMessage('loading', 'Executing custom command...');
        await this.runPromptInAgent(profile, mode, prompt, promptContext, messages, contextFiles, systemPrompt, true, true, images, command.skills);
      } else {
        // All other modes (code, ask, architect)
        this.addLogMessage('loading', 'Executing custom command...');
        await this.runPromptInAider(mode, prompt, promptContext);
      }
    } finally {
      // Clear loading message after execution completes (success or failure)
      this.addLogMessage('loading', '', true);
    }
  }

  async reset() {
    if (!this.initialized) {
      return;
    }

    await this.interruptResponse();
    await this.close(false, false);
    await this.init();
    if (this.task.createdAt) {
      await this.saveTask({
        aiderTotalCost: 0,
        agentTotalCost: 0,
        state: DefaultTaskState.Todo,
      });
    }
    await this.updateContextInfo();
  }

  async restartAiderConnector() {
    await this.aiderManager.start(true);
  }

  public async updateTask(updates: Partial<TaskData>, updateTimestamps = true): Promise<TaskData> {
    if (isGovernedWorkflow(this.getProjectDir()) && updates.state === DefaultTaskState.Done) {
      await this.assertGovernedTaskDone();
    }
    const previousTaskString = JSON.stringify(this.task);
    updates = this.cardTransition(updates);

    // Handle worktree configuration changes
    if (updates.workingMode !== undefined && updates.workingMode !== this.task.workingMode) {
      if (!(await this.applyWorkingMode(updates.workingMode))) {
        return this.task;
      }
    }

    // Check if currentMode changed and start aider if new mode requires it
    const oldMode = this.getCurrentMode();
    if (updates.currentMode !== undefined && updates.currentMode !== oldMode && AIDER_MODES.includes(updates.currentMode)) {
      logger.debug('Task currentMode changed to aider-requiring mode, starting Aider.', {
        oldMode,
        newMode: updates.currentMode,
        baseDir: this.project.baseDir,
        taskId: this.taskId,
      });
      void this.aiderManager.start();
    }

    for (const key of Object.keys(updates)) {
      this.task[key] = updates[key];
    }

    if (updates.agentProfileId !== undefined) {
      void this.updateAgentEstimatedTokens();
      if (await this.shouldStartAider()) {
        void this.aiderManager.start();
      }
    }

    // setting a name will also save the task
    if (!this.task.createdAt && 'name' in updates) {
      this.task.createdAt = new Date().toISOString();
    }

    // no need to save if nothing changed
    if (previousTaskString === JSON.stringify(this.task)) {
      logger.debug('Task update prevented because no changes were detected', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
        updates,
      });
      return this.task;
    }

    if (updateTimestamps) {
      this.task.updatedAt = new Date().toISOString();
    }

    const saved = await this.saveTask(updates, updateTimestamps && !!this.task.createdAt);
    if (updates.currentMode === 'agent') {
      this.restoreAgentGoal();
    }
    return saved;
  }

  private async sendTaskGitStatusUpdated() {
    // These methods are often invoked fire-and-forget (void); never let them produce unhandled rejections
    try {
      this.eventManager.sendTaskGitStatusUpdated(this.project.baseDir, this.taskId, await this.getTaskGitStatus());
    } catch (error) {
      logger.error('Failed to send task git status update:', error);
    }
  }

  public async sendUpdatedFilesUpdated() {
    try {
      const updatedFiles = await this.getUpdatedFiles();
      const taskDir = this.getTaskDir();
      logger.debug('Sending updated files', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
        taskDir,
        updatedFiles: updatedFiles.map((f) => f.path),
      });
      this.eventManager.sendUpdatedFilesUpdated(this.project.baseDir, this.taskId, taskDir, updatedFiles);
    } catch (error) {
      logger.error('Failed to send updated files update:', error);
    }
  }

  public async sendSkillsUpdated(): Promise<void> {
    const skills = await this.getSkills();
    this.eventManager.sendSkillsUpdated(this.project.baseDir, this.taskId, skills);
  }

  private async initWorktree(baseBranch?: string): Promise<void> {
    const branchName = this.generateBranchName();
    this.task.worktree = await this.gitManager.createWorktree(this.project.baseDir, this.taskId, branchName, baseBranch);

    const settings = this.store.getSettings();
    if (settings.taskSettings.worktreeSymlinkFolders && settings.taskSettings.worktreeSymlinkFolders.length > 0) {
      await this.gitManager.createSymlinks(this.project.baseDir, this.task.worktree.path, settings.taskSettings.worktreeSymlinkFolders);
    }

    const postCreateCommand = settings.taskSettings.worktreePostCreateCommand?.trim();
    if (postCreateCommand) {
      await this.runWorktreePostCreateCommand(postCreateCommand);
    }
  }

  private async runWorktreePostCreateCommand(command: string): Promise<void> {
    const worktree = this.task.worktree;
    if (!worktree) {
      return;
    }

    logger.info('Running worktree post-create command:', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      command,
    });
    this.addLogMessage('loading', 'Running worktree post-create command...');
    try {
      const result = await execWithShellPath(command, {
        cwd: worktree.path,
        env: {
          AIDERDESK_PROJECT_PATH: this.project.baseDir,
          AIDERDESK_WORKTREE_PATH: worktree.path,
          AIDERDESK_TASK_ID: this.taskId,
          AIDERDESK_BRANCH: worktree.branch,
        },
      });
      const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      if (output) {
        this.addLogMessage('info', `Worktree post-create command output:\n${output}`);
      }
      this.addLogMessage('loading', 'Worktree post-create command completed.', true);
    } catch (error) {
      const err = error as Error & { stdout?: string; stderr?: string };
      const output = [err.stdout, err.stderr].filter(Boolean).join('\n').trim();
      logger.error('Worktree post-create command failed:', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
        command,
        error: err.message,
        output,
      });
      if (output) {
        this.addLogMessage('warning', `Worktree post-create command output:\n${output}`);
      }
      this.addLogMessage('error', `Worktree post-create command failed: ${err.message}`);
    }
  }

  private async applyWorkingMode(mode: WorkingMode) {
    logger.info('Applying workingMode configuration', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      mode,
    });

    await this.waitForCurrentPromptToFinish();

    const currentWorktree = await this.gitManager.getTaskWorktree(this.project.baseDir, this.taskId);
    if (mode === 'worktree') {
      if (!currentWorktree) {
        await this.initWorktree();
      }
      this.task.workingMode = mode;
    } else if (mode === 'local') {
      if (currentWorktree) {
        // Only remove the worktree if no other tasks share it
        const isShared = this.project.isWorktreeSharedWithOtherTasks(currentWorktree.path, this.taskId);
        if (!isShared) {
          await this.gitManager.removeWorktree(this.project.baseDir, currentWorktree);
        }
      }
      this.task.worktree = undefined;
      this.task.lastMergeState = undefined;
      this.task.workingMode = mode;
    }

    if (await this.shouldStartAider()) {
      await this.aiderManager.start(true);
    }

    void this.sendUpdatedFilesUpdated();
    void this.sendTaskGitStatusUpdated();
    await this.updateAutocompletionData(undefined, true);

    return true;
  }

  public async mergeWorktreeToMain(squash: boolean, targetBranch?: string, commitMessage?: string): Promise<void> {
    if (!this.task.worktree) {
      throw new Error('No worktree exists for this task');
    }

    logger.info('Merging worktree', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      squash,
    });

    await this.waitForCurrentPromptToFinish();

    try {
      const effectiveTargetBranch = targetBranch || this.task.worktree.baseBranch || (await this.gitManager.getProjectMainBranch(this.project.baseDir));

      this.addLogMessage(
        'loading',
        squash ? `Squashing and merging worktree to ${effectiveTargetBranch} branch...` : `Merging worktree to ${effectiveTargetBranch} branch...`,
      );

      // For squash merge, we need a commit message
      let effectiveCommitMessage = commitMessage;
      if (squash && !effectiveCommitMessage) {
        // Get changes information for AI generation
        const changesDiff = await this.gitManager.getChangesDiff(this.project.baseDir, this.task.worktree.path, effectiveTargetBranch);

        if (changesDiff) {
          // Try to generate commit message using AI
          const agentProfile = await this.getTaskAgentProfile();
          if (agentProfile) {
            const settings = this.store.getSettings();
            const modelId = this.getAuxiliaryModelId(agentProfile, settings.taskSettings.commitMessageModel);
            try {
              effectiveCommitMessage = await this.agent.generateText(
                modelId,
                await this.promptsManager.getGenerateCommitMessageSystemPrompt(this),
                `Generate a concise conventional commit message for these changes:\n\n${changesDiff}\n\nOnly answer with the commit message, nothing else.`,
                this.getProjectDir(),
                undefined,
                false,
                undefined,
                this.task.id,
              );
              logger.info('Generated commit message:', {
                commitMessage: effectiveCommitMessage,
              });
            } catch (error) {
              logger.warn('Failed to generate AI commit message, falling back to task name:', error);
              // Fallback to task name if AI generation fails
              effectiveCommitMessage = this.task.name || `Task ${this.taskId} changes`;
            }
          } else {
            logger.warn('No active agent profile found, using task name for commit message');
          }
        }
      }

      const settings = this.store.getSettings();
      const symlinkFolders = settings.taskSettings.worktreeSymlinkFolders || [];

      const mergeState = await this.gitManager.mergeWorktreeToMainWithUncommitted(
        this.project.baseDir,
        this.task.id,
        this.task.worktree.path,
        squash,
        effectiveCommitMessage || this.task.name || `Task ${this.taskId} changes`,
        effectiveTargetBranch,
        symlinkFolders,
        this.task.worktree.baseCommit,
      );

      // Store merge state for potential revert
      await this.saveTask({ lastMergeState: mergeState });

      this.addLogMessage(
        'info',
        squash
          ? `Successfully squashed and merged worktree to ${effectiveTargetBranch} branch`
          : `Successfully merged worktree to ${effectiveTargetBranch} branch`,
        true,
      );
    } catch (error) {
      logger.error('Failed to merge worktree:', { error });

      const isConflict = this.isConflictError(error);

      this.addLogMessage(
        'error',
        isConflict
          ? 'worktree.mergeConflicts'
          : error instanceof GitError
            ? error.getErrorDetails()
            : `Failed to merge worktree: ${error instanceof Error ? error.message : String(error)}`,
        true,
        undefined,
        isConflict ? ['rebase-worktree'] : undefined,
      );
    }

    await this.sendUpdatedFilesUpdated();
    await this.sendTaskGitStatusUpdated();
  }

  public async switchToLocalWorkingMode(options?: SwitchToLocalOptions): Promise<void> {
    if (options?.mergeBeforeSwitch && !this.task.worktree) {
      throw new Error('No worktree exists for this task');
    }

    logger.info('Switching to local working mode', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      mergeBeforeSwitch: options?.mergeBeforeSwitch ?? false,
    });

    await this.waitForCurrentPromptToFinish();

    if (this.task.worktree) {
      const rebaseState = await this.gitManager.getRebaseState(this.task.worktree.path);
      if (rebaseState.inProgress) {
        this.addLogMessage('error', 'worktree.switchToLocalRebaseInProgress', true);
        throw new Error('Cannot switch to local mode while a rebase is in progress. Continue or abort the rebase first.');
      }

      if (!options?.mergeBeforeSwitch && !options?.discardWorktreeChanges) {
        const uncommittedFiles = await this.gitManager.getUncommittedFiles(this.task.worktree.path);
        if (uncommittedFiles.count > 0) {
          logger.warn('Refusing to switch to local mode because the worktree has uncommitted changes', {
            baseDir: this.project.baseDir,
            taskId: this.taskId,
            uncommittedFiles: uncommittedFiles.files,
          });

          this.addLogMessage('error', 'worktree.switchToLocalUncommittedChanges', true);
          throw new Error(
            `Cannot switch to local mode: worktree has ${uncommittedFiles.count} uncommitted file(s). Merge first or explicitly discard the changes.`,
          );
        }
      }
    }

    if (options?.mergeBeforeSwitch && this.task.worktree) {
      let mergeState: MergeState | undefined;

      try {
        const effectiveTargetBranch =
          options.targetBranch || this.task.worktree.baseBranch || (await this.gitManager.getProjectMainBranch(this.project.baseDir));

        this.addLogMessage('loading', `Merging worktree to ${effectiveTargetBranch} branch and switching to local mode...`);

        const settings = this.store.getSettings();
        const symlinkFolders = settings.taskSettings.worktreeSymlinkFolders || [];

        mergeState = await this.gitManager.mergeWorktreeToMainWithUncommitted(
          this.project.baseDir,
          this.task.id,
          this.task.worktree.path,
          false,
          this.task.name || `Task ${this.taskId} changes`,
          effectiveTargetBranch,
          symlinkFolders,
        );

        await this.saveTask({ lastMergeState: mergeState });

        this.addLogMessage('info', `Successfully merged worktree to ${effectiveTargetBranch} branch`, true);
      } catch (error) {
        logger.error('Failed to merge worktree and switch to local:', {
          error,
        });

        const isConflict = this.isConflictError(error);

        this.addLogMessage(
          'error',
          isConflict
            ? 'worktree.mergeConflicts'
            : error instanceof GitError
              ? error.getErrorDetails()
              : `Failed to merge worktree: ${error instanceof Error ? error.message : String(error)}`,
          true,
          undefined,
          isConflict ? ['rebase-worktree'] : undefined,
        );

        await this.sendUpdatedFilesUpdated();
        await this.sendTaskGitStatusUpdated();

        throw error;
      }

      // When the merge was checkoutless (project directory is on a different branch than the merge
      // target), the uncommitted changes were left in the worktree. Carry them over to the project
      // directory before the worktree is removed below, otherwise they would be destroyed with it.
      if (mergeState?.checkoutless) {
        try {
          this.addLogMessage('loading', 'Applying worktree uncommitted changes to the project directory...');

          const settings = this.store.getSettings();
          const symlinkFolders = settings.taskSettings.worktreeSymlinkFolders || [];

          await this.gitManager.applyUncommittedChangesToMain(this.project.baseDir, this.task.id, this.task.worktree.path, symlinkFolders);

          this.addLogMessage('info', 'Successfully applied worktree uncommitted changes to the project directory', true);
        } catch (error) {
          logger.error('Failed to carry worktree uncommitted changes to project directory, aborting switch to local:', { error });

          const isConflict = this.isConflictError(error);

          this.addLogMessage(
            'error',
            isConflict
              ? 'worktree.switchToLocalApplyUncommittedConflicts'
              : error instanceof GitError
                ? error.getErrorDetails()
                : `Failed to apply worktree uncommitted changes: ${error instanceof Error ? error.message : String(error)}`,
            true,
            undefined,
            isConflict ? ['rebase-worktree'] : undefined,
          );

          // Abort the switch so the worktree is preserved together with its uncommitted changes
          throw error;
        }
      }
    }

    if (options?.switchAllInWorktree && this.task.worktree) {
      const allTasks = await this.project.getTasks();
      const sharedTasks = allTasks.filter((t) => t.workingMode === 'worktree' && t.worktree?.path === this.task.worktree!.path && t.id !== this.taskId);
      for (const sharedTaskData of sharedTasks) {
        const sharedTask = this.project.getTask(sharedTaskData.id);
        if (sharedTask) {
          await sharedTask.updateTask({ workingMode: 'local' });
        }
      }
    }

    await this.updateTask({ workingMode: 'local' });

    await this.updateAutocompletionData(undefined, true);
  }

  public async switchToWorktreeWorkingMode(options?: SwitchToWorktreeOptions): Promise<void> {
    logger.info('Switching to worktree working mode', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      carryOverUncommittedChanges: options?.carryOverUncommittedChanges ?? false,
      dropSourceChanges: options?.dropSourceChanges ?? true,
    });

    await this.waitForCurrentPromptToFinish();

    let stashId: string | null = null;
    const settings = this.store.getSettings();
    const symlinkFolders = settings.taskSettings.worktreeSymlinkFolders || [];

    if (options?.carryOverUncommittedChanges) {
      const timestamp = Date.now();
      const shortId = this.taskId.length > 24 ? this.taskId.substring(24) : this.taskId;
      stashId = `local-${shortId}-to-worktree-${timestamp}`;

      try {
        const stashResult = await this.gitManager.stashUncommittedChanges(
          stashId,
          this.project.baseDir,
          'Uncommitted changes to carry over to worktree',
          symlinkFolders,
        );
        if (!stashResult) {
          stashId = null;
        }
      } catch (error) {
        logger.error('Failed to stash uncommitted changes before worktree switch:', { error });
        throw new Error(`Failed to stash uncommitted changes: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const existingWorktree = await this.gitManager.getTaskWorktree(this.project.baseDir, this.taskId);
    if (!existingWorktree && !this.task.worktree) {
      try {
        await this.initWorktree(options?.baseBranch);
      } catch (error) {
        if (stashId) {
          try {
            await this.gitManager.applyStash(this.project.baseDir, stashId);
            await this.gitManager.dropStash(this.project.baseDir, stashId);
          } catch (restoreError) {
            logger.error('Failed to restore stash after worktree creation failure:', { error: restoreError, stashId });
            throw new Error(
              `Failed to create worktree and could not restore stashed changes. Stash ID "${stashId}" still exists. Manual recovery required. Error: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        throw error;
      }
    } else if (existingWorktree && !this.task.worktree) {
      this.task.worktree = existingWorktree;
    }

    if (stashId && this.task.worktree) {
      try {
        await this.gitManager.applyStash(this.task.worktree.path, stashId);

        if (!options?.dropSourceChanges) {
          await this.gitManager.applyStash(this.project.baseDir, stashId);
        }

        await this.gitManager.dropStash(this.project.baseDir, stashId);
      } catch (error) {
        logger.error('Failed to apply stashed changes to worktree:', { error });

        const originalMessage = error instanceof Error ? error.message : String(error);

        try {
          await this.gitManager.applyStash(this.project.baseDir, stashId);
          await this.gitManager.dropStash(this.project.baseDir, stashId);
          logger.info('Stashed changes restored to project root after failed apply to worktree');
          throw new Error(`Failed to apply stashed changes to worktree. Changes have been restored to project root. Error: ${originalMessage}`);
        } catch (restoreError) {
          if (restoreError instanceof Error && restoreError.message.includes('restored to project root')) {
            throw restoreError;
          }
          logger.error('Failed to restore stash to project root:', {
            error: restoreError,
            stashId,
          });
          throw new Error(
            `Failed to apply stashed changes to worktree and could not restore them. Stash ID "${stashId}" still exists. Manual recovery required. Original error: ${originalMessage}`,
          );
        }
      }
    }

    await this.updateTask({ workingMode: 'worktree' });

    void this.sendUpdatedFilesUpdated();
    await this.updateAutocompletionData(undefined, true);
  }

  public async getLocalUncommittedFiles(): Promise<UncommittedFiles> {
    return await this.gitManager.getUncommittedFiles(this.project.baseDir);
  }

  public async applyUncommittedChanges(): Promise<void> {
    if (!this.task.worktree) {
      throw new Error('No worktree exists for this task');
    }

    logger.info('Applying uncommitted changes to main', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
    });

    await this.waitForCurrentPromptToFinish();

    try {
      const targetBranch = this.task.worktree.baseBranch || (await this.gitManager.getProjectMainBranch(this.project.baseDir));

      this.addLogMessage('loading', `Applying uncommitted changes to ${targetBranch} branch...`);

      const settings = this.store.getSettings();
      const symlinkFolders = settings.taskSettings.worktreeSymlinkFolders || [];

      await this.gitManager.applyUncommittedChangesToMain(this.project.baseDir, this.task.id, this.task.worktree.path, symlinkFolders);

      this.addLogMessage('info', `Successfully applied uncommitted changes to ${targetBranch} branch`, true);
    } catch (error) {
      logger.error('Failed to apply uncommitted changes:', error);

      const isConflict = this.isConflictError(error);

      this.addLogMessage(
        'error',
        isConflict
          ? 'worktree.applyUncommittedConflicts'
          : error instanceof GitError
            ? error.getErrorDetails()
            : `Failed to apply uncommitted changes: ${error instanceof Error ? error.message : String(error)}`,
        true,
        undefined,
        isConflict ? ['rebase-worktree'] : undefined,
      );
    }

    await this.sendUpdatedFilesUpdated();
    await this.sendTaskGitStatusUpdated();
  }

  public async mergeWorktreeToWorktree(targetWorktreeDir: string, includeUncommitted = false): Promise<void> {
    if (!this.task.worktree) {
      throw new Error('No worktree exists for this task');
    }

    logger.info('Merging worktree to worktree', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      targetWorktreeDir,
      includeUncommitted,
    });

    await this.waitForCurrentPromptToFinish();

    await this.gitManager.mergeWorktreeToWorktree(this.task.worktree.path, targetWorktreeDir, includeUncommitted);

    await this.sendUpdatedFilesUpdated();
  }

  public async revertLastMerge(): Promise<void> {
    if (!this.task.lastMergeState) {
      throw new Error('No merge state found to revert');
    }

    if (!this.task.worktree) {
      throw new Error('No worktree exists for this task');
    }

    logger.info('Reverting last merge', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
    });

    await this.waitForCurrentPromptToFinish();

    try {
      this.addLogMessage('loading', 'Reverting last merge...');

      const settings = this.store.getSettings();
      const symlinkFolders = settings.taskSettings.worktreeSymlinkFolders || [];

      await this.gitManager.revertMerge(this.project.baseDir, this.task.id, this.task.worktree.path, this.task.lastMergeState, symlinkFolders);

      // Clear merge state after successful revert
      await this.saveTask({ lastMergeState: undefined });

      this.addLogMessage('info', 'Successfully reverted last merge', true);
    } catch (error) {
      logger.error('Failed to revert merge:', error);
      this.addLogMessage(
        'error',
        error instanceof GitError ? error.getErrorDetails() : `Failed to revert merge: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }

    await this.sendUpdatedFilesUpdated();
    await this.sendTaskGitStatusUpdated();
  }

  public async addFileToGit(filePath: string): Promise<void> {
    logger.info('Adding file to Git', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      filePath,
    });

    await this.gitManager.addFileToGit(this.getTaskDir(), filePath);
    await this.sendUpdatedFilesUpdated();
    await this.sendTaskGitStatusUpdated();
  }

  public async restoreFile(filePath: string, previousPath?: string): Promise<void> {
    logger.info('Restoring file', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      filePath,
    });

    await this.gitManager.restoreFile(this.getTaskDir(), filePath, previousPath);
    await this.sendUpdatedFilesUpdated();
    await this.sendTaskGitStatusUpdated();
  }

  public async generateCommitMessage(filePaths?: string[]): Promise<string> {
    logger.info('Generating commit message', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
    });

    const taskDir = this.getTaskDir();
    const diff = await this.gitManager.getUncommittedDiff(taskDir, filePaths);

    if (!diff) {
      throw new Error('No uncommitted changes to commit');
    }

    const agentProfile = await this.getTaskAgentProfile();
    if (!agentProfile) {
      throw new Error('No agent profile configured');
    }

    const settings = this.store.getSettings();
    const modelId = this.getAuxiliaryModelId(agentProfile, settings.taskSettings.commitMessageModel);

    // Get last 10 commit messages for context
    let commitHistoryText = '';
    try {
      const commits = await this.gitManager.getLastCommits(taskDir, 10, false);
      if (commits.length > 0) {
        const commitMessages = commits.map((commit) => commit.message);
        commitHistoryText = `\n\nHere are the last ${commits.length} commit messages for reference:\n\n${commitMessages.map((msg, i) => `${i + 1}. ${msg}`).join('\n')}`;
      }
    } catch (error) {
      logger.warn('Failed to get commit history:', error);
      // Continue without commit history
    }

    const commitMessage = await this.agent.generateText(
      modelId,
      await this.promptsManager.getGenerateCommitMessageSystemPrompt(this),
      `Here is the git diff of uncommitted changes:\n\n\`\`\`diff\n${diff}\n\`\`\`${commitHistoryText}`,
      this.getProjectDir(),
      undefined,
      false,
      undefined,
      this.task.id,
    );

    if (!commitMessage) {
      throw new Error('Failed to generate commit message');
    }

    return commitMessage.trim();
  }

  public async commitChanges(message: string, amend: boolean, skipGitHooks: boolean, filePaths?: string[]): Promise<void> {
    logger.info('Committing changes', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      amend,
    });

    const beforeResult = await this.extensionManager.dispatchEvent('onBeforeCommit', { message, amend, skipGitHooks }, this.project, this);
    if (beforeResult.blocked) {
      logger.debug('Commit blocked by extension');
      return;
    }
    message = beforeResult.message;
    amend = beforeResult.amend;
    skipGitHooks = beforeResult.skipGitHooks ?? skipGitHooks;

    const taskDir = this.getTaskDir();
    const committed = await this.gitManager.commitChanges(taskDir, message, amend, skipGitHooks, filePaths);
    await this.sendUpdatedFilesUpdated();
    await this.sendTaskGitStatusUpdated();

    if (committed) {
      await this.extensionManager.dispatchEvent('onAfterCommit', { message, amend }, this.project, this);
    } else {
      logger.info('Commit cancelled by user', {
        baseDir: this.project.baseDir,
        taskId: this.taskId,
      });
    }
  }

  public cancelCommitChanges(): void {
    const taskDir = this.getTaskDir();
    this.gitManager.cancelCommitChanges(taskDir);
  }

  public async getTaskGitStatus(targetBranch?: string): Promise<TaskGitStatus | null> {
    const taskDir = this.getTaskDir();
    const worktree = this.task.worktree;

    let worktreeStatus: TaskGitWorktreeStatus | undefined;
    if (worktree) {
      const effectiveTargetBranch =
        targetBranch || worktree.baseBranch || (await this.gitManager.getProjectMainBranch(this.project.baseDir).catch(() => undefined));
      if (!effectiveTargetBranch) {
        logger.warn('Unable to determine target branch for worktree integration status, skipping check', {
          baseDir: this.project.baseDir,
          taskId: this.taskId,
        });
        return null;
      }
      const worktreePath = worktree.path;
      if (!(await isDirectory(worktreePath))) {
        logger.debug(`Worktree ${worktreePath} no longer exists, skipping integration status check`);
        return null;
      }
      const settings = this.store.getSettings();
      const symlinkFolders = settings.taskSettings.worktreeSymlinkFolders || [];

      const [unmergedWork, predictedConflicts] = await Promise.all([
        this.gitManager.checkWorktreeForUnmergedWork(this.project.baseDir, worktreePath, effectiveTargetBranch, symlinkFolders),
        this.gitManager.checkForRebaseConflicts(worktreePath, effectiveTargetBranch),
      ]);

      worktreeStatus = {
        baseBranch: worktree.baseBranch || '',
        targetBranch: effectiveTargetBranch,
        aheadCommits: {
          count: unmergedWork.unmergedCommitCount,
          commits: unmergedWork.unmergedCommits,
        },
        predictedConflicts,
      };
    }

    const rebaseState = await this.gitManager.getRebaseState(taskDir);
    const uncommittedFiles = await this.gitManager.getUncommittedFiles(taskDir);

    return {
      currentBranch: worktree?.branch || (await this.gitManager.getProjectMainBranch(taskDir).catch(() => '')),
      uncommittedFiles,
      rebaseState,
      worktree: worktreeStatus,
    };
  }

  public async rebaseWorktreeFromBranch(fromBranch?: string): Promise<void> {
    if (!this.task.worktree) {
      throw new Error('No worktree exists for this task');
    }

    const effectiveFromBranch = fromBranch || this.task.worktree.baseBranch || (await this.gitManager.getProjectMainBranch(this.project.baseDir));

    if (effectiveFromBranch === this.task.worktree.branch) {
      throw new Error(`Cannot rebase worktree onto its own branch '${effectiveFromBranch}'`);
    }

    logger.info('Rebasing worktree from branch', {
      baseDir: this.project.baseDir,
      taskId: this.taskId,
      fromBranch: effectiveFromBranch,
    });

    await this.waitForCurrentPromptToFinish();

    // Remember the intended source branch before starting so the conflict-resolution
    // flow (continue/abort rebase) can rely on it instead of guessing it from git state
    await this.saveTask({
      worktree: {
        ...this.task.worktree,
        pendingRebaseFromBranch: effectiveFromBranch,
      },
    });

    try {
      this.addLogMessage('loading', `Rebasing worktree from ${effectiveFromBranch}...`);
      const settings = this.store.getSettings();
      const symlinkFolders = settings.taskSettings.worktreeSymlinkFolders || [];
      const { success, error, ontoCommit } = await this.gitManager.rebaseMainIntoWorktree(
        this.task.worktree.path,
        effectiveFromBranch,
        this.task.worktree.baseCommit,
        symlinkFolders,
      );

      if (success) {
        if (ontoCommit) {
          await this.saveTask({
            worktree: {
              ...this.task.worktree,
              baseCommit: ontoCommit,
              baseBranch: effectiveFromBranch,
              pendingRebaseFromBranch: undefined,
            },
          });
        } else {
          await this.saveTask({
            worktree: {
              ...this.task.worktree,
              pendingRebaseFromBranch: undefined,
            },
          });
        }

        this.addLogMessage('info', 'Worktree rebased successfully', true);
        return;
      }

      if (error) {
        this.addLogMessage('loading', undefined, true);
        const isConflict = error.gitOutput?.includes('Resolve all conflicts');
        if (isConflict) {
          this.addLogMessage('error', 'worktree.rebasePausedDueToConflicts', true);
        } else {
          this.addLogMessage('error', error.getErrorDetails(), true);
          // The rebase never started, so the pending marker is no longer needed
          const { inProgress } = await this.gitManager.getRebaseState(this.task.worktree.path);
          if (!inProgress) {
            await this.saveTask({
              worktree: {
                ...this.task.worktree,
                pendingRebaseFromBranch: undefined,
              },
            });
          }
        }
      }
    } catch (error) {
      this.addLogMessage('loading', undefined, true);
      logger.error('Failed to rebase worktree:', {
        error: error instanceof Error ? error.message : String(error),
      });
      // The rebase never started, so the pending marker is no longer needed
      try {
        const { inProgress } = await this.gitManager.getRebaseState(this.task.worktree.path);
        if (!inProgress) {
          await this.saveTask({
            worktree: {
              ...this.task.worktree,
              pendingRebaseFromBranch: undefined,
            },
          });
        }
      } catch {
        // keep the marker if we cannot determine the rebase state
      }
    } finally {
      await this.sendTaskGitStatusUpdated();
      await this.sendUpdatedFilesUpdated();
    }
  }

  public async abortRebase(): Promise<void> {
    await this.waitForCurrentPromptToFinish();

    try {
      this.addLogMessage('loading', 'Aborting rebase...');
      await this.gitManager.abortRebase(this.getTaskDir());
      if (this.task.worktree?.pendingRebaseFromBranch) {
        await this.saveTask({
          worktree: {
            ...this.task.worktree,
            pendingRebaseFromBranch: undefined,
          },
        });
      }
      this.addLogMessage('info', 'Rebase aborted', true);
    } catch (error) {
      logger.error('Failed to abort rebase:', error);
      this.addLogMessage(
        'error',
        error instanceof GitError ? error.getErrorDetails() : `Failed to abort rebase: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }

    await this.sendUpdatedFilesUpdated();
    await this.sendTaskGitStatusUpdated();
  }

  public async renameBranch(newBranchName: string): Promise<void> {
    if (this.task.workingMode === 'worktree') {
      if (!this.task.worktree) {
        throw new Error('No worktree exists for this task');
      }

      const oldBranchName = this.task.worktree.branch;
      if (!oldBranchName) {
        throw new Error('Cannot determine current branch name');
      }

      if (oldBranchName === newBranchName) {
        return;
      }

      const actualBranchName = await this.gitManager.renameBranch(this.project.baseDir, oldBranchName, newBranchName);
      this.task.worktree.branch = actualBranchName;
      await this.saveTask({ worktree: this.task.worktree });
      void this.sendTaskGitStatusUpdated();
    } else {
      const branches = await this.gitManager.listBranches(this.project.baseDir);
      const currentBranch = branches.find((b) => b.isCurrent)?.name;
      if (!currentBranch) {
        throw new Error('Cannot determine current branch name');
      }

      if (currentBranch === newBranchName) {
        return;
      }

      await this.gitManager.renameBranch(this.project.baseDir, currentBranch, newBranchName);
      void this.sendUpdatedFilesUpdated();
    }
  }

  public async listGitBranches(includeRemote?: boolean): Promise<BranchInfo[]> {
    return this.gitManager.listBranches(this.getTaskDir(), includeRemote);
  }

  public async isGitRepository(): Promise<boolean> {
    return this.gitManager.isGitRepository(this.project.baseDir);
  }

  public async initializeGitRepository(): Promise<void> {
    await this.gitManager.initRepository(this.project.baseDir);
    void this.sendUpdatedFilesUpdated();
    void this.sendTaskGitStatusUpdated();
  }

  public async getSyncCommits(targetBranch?: string): Promise<GitSyncCommits> {
    return this.gitManager.getSyncCommits(this.getTaskDir(), targetBranch);
  }

  public async createGitBranch(name: string, startPoint?: string, checkout?: boolean): Promise<void> {
    await this.runGitAction('create branch', () => this.gitManager.createBranch(this.getTaskDir(), name, startPoint, checkout));
  }

  public async checkoutGitBranch(branch: string, createTracking?: boolean, takeOver?: boolean): Promise<void> {
    if (takeOver && this.task.workingMode === 'worktree') {
      throw new Error('Taking over a branch is not available in worktree mode');
    }
    await this.runGitAction('checkout', () => this.gitManager.checkoutBranch(this.getTaskDir(), branch, createTracking, takeOver));
  }

  public async deleteGitBranch(branch: string, force?: boolean): Promise<void> {
    await this.runGitAction(
      'delete branch',
      () => this.gitManager.deleteBranch(this.getTaskDir(), branch, force),
      (error) => !force && error instanceof Error && error.message.includes('not fully merged'),
    );
  }

  public async mergeIntoCurrentBranch(branch: string): Promise<{ conflictedFiles?: string[] }> {
    return await this.runGitAction('merge', () => this.gitManager.mergeIntoCurrent(this.getTaskDir(), branch));
  }

  public async rebaseOntoBranch(branch: string): Promise<{ conflictedFiles?: string[] }> {
    return await this.runGitAction('rebase', () => this.gitManager.rebaseOnto(this.getTaskDir(), branch));
  }

  public async updateGitBranch(branchName: string): Promise<{ output: string }> {
    return await this.runGitAction('update branch', () => this.gitManager.updateBranch(this.getTaskDir(), branchName));
  }

  public async gitPull(rebase?: boolean): Promise<{ output: string }> {
    return await this.runGitAction('pull', () => this.gitManager.gitPull(this.getTaskDir(), rebase));
  }

  public async gitPush(force?: boolean, setUpstream?: boolean): Promise<{ output: string }> {
    return await this.runGitAction(
      'push',
      () => this.gitManager.gitPush(this.getTaskDir(), force, setUpstream),
      (error) => error instanceof Error && /fetch first|non-fast-forward|rejected because the tip|remote contains work/i.test(error.message),
    );
  }

  public async renameGitBranch(newBranchName: string): Promise<void> {
    await this.runGitAction('rename branch', () => this.renameBranch(newBranchName));
  }

  public async renameWorktreeBranch(newBranchName: string): Promise<void> {
    await this.renameBranch(newBranchName);
  }

  private async runGitAction<T>(action: string, gitAction: () => Promise<T>, shouldSkipLogging?: (error: unknown) => boolean): Promise<T> {
    try {
      return await gitAction();
    } catch (error) {
      if (!shouldSkipLogging?.(error)) {
        this.reportGitActionError(action, error);
      }
      throw error;
    } finally {
      void this.sendTaskGitStatusUpdated();
    }
  }

  private async executeConflictResolution(directoryPath: string, directoryName: string): Promise<void> {
    const activeProfile = await this.getTaskAgentProfile();
    if (!activeProfile) {
      throw new Error('No active agent profile found');
    }

    const previousTaskState = this.task.state;
    await this.saveTask({ state: DefaultTaskState.InProgress });

    try {
      this.addLogMessage('loading', `Resolving conflicts in ${directoryName}...`);

      const files = await this.gitManager.listConflictedFiles(directoryPath);
      if (files.length === 0) {
        this.addLogMessage('info', 'No conflicted files found', true);
        return;
      }

      const conflictProfile: AgentProfile = {
        ...CONFLICT_RESOLUTION_PROFILE,
        provider: activeProfile.provider,
        model: activeProfile.model,
      };

      let interruptedCount = 0;

      const resolutionPromises = files.map(async (filePath) => {
        const interruptId = uuidv4();
        const abortController = new AbortController();
        this.resolutionAbortControllers[interruptId] = abortController;

        const promptContext: PromptContext = {
          id: uuidv4(),
          group: {
            id: uuidv4(),
            color: 'var(--color-agent-conflict-resolution)',
            name: `Resolving ${filePath}...`,
            finished: false,
            interruptId,
            ephemeral: true,
          },
        };

        this.addLogMessage('loading', `Resolving ${filePath}...`, false, promptContext);

        const ctx = await this.gitManager.collectConflictContext(directoryPath, filePath);

        // Create temp directory structure for conflict files
        const conflictsDir = path.join(this.project.baseDir, AIDER_DESK_TMP_DIR, 'conflicts');
        const conflictFileDir = path.join(conflictsDir, filePath);
        await fs.mkdir(path.dirname(conflictFileDir), { recursive: true });

        // Create version files using the relative path structure
        const basePath = `${conflictFileDir}.base`;
        const oursPath = `${conflictFileDir}.ours`;
        const theirsPath = `${conflictFileDir}.theirs`;

        // Write version files
        await Promise.all([
          ctx.base ? fs.writeFile(basePath, ctx.base, 'utf8') : Promise.resolve(),
          ctx.ours ? fs.writeFile(oursPath, ctx.ours, 'utf8') : Promise.resolve(),
          ctx.theirs ? fs.writeFile(theirsPath, ctx.theirs, 'utf8') : Promise.resolve(),
        ]);

        try {
          const prompt = await this.promptsManager.getConflictResolutionPrompt(this, filePath, {
            ...ctx,
            basePath: ctx.base ? basePath : undefined,
            oursPath: ctx.ours ? oursPath : undefined,
            theirsPath: ctx.theirs ? theirsPath : undefined,
          });
          const systemPrompt = await this.promptsManager.getConflictResolutionSystemPrompt(this);

          await this.runScopedAgent(
            this,
            conflictProfile,
            prompt,
            'conflict-resolution',
            promptContext,
            [],
            [{ path: filePath }],
            systemPrompt,
            false,
            abortController.signal,
          );

          // Update context based on whether it was interrupted or resolved
          if (promptContext.group) {
            if (abortController.signal.aborted) {
              promptContext.group.name = `Resolution of ${filePath} interrupted`;
              promptContext.group.finished = true;
              this.addLogMessage('warning', `Resolution of ${filePath} interrupted`, true, promptContext);
              interruptedCount++;
            } else {
              promptContext.group.name = `Resolved ${filePath}`;
              promptContext.group.finished = true;
              this.addLogMessage('info', `Resolved ${filePath}`, true, promptContext);

              // Stage the file
              await execWithShellPath(`git add -- "${filePath}"`, {
                cwd: directoryPath,
              });
            }
          }
        } finally {
          // Clean up temp files
          await Promise.allSettled([fs.unlink(basePath).catch(() => {}), fs.unlink(oursPath).catch(() => {}), fs.unlink(theirsPath).catch(() => {})]);
          // Clean up abort controller
          delete this.resolutionAbortControllers[interruptId];
        }
      });

      await Promise.all(resolutionPromises);

      if (interruptedCount > 0 && interruptedCount < files.length) {
        this.addLogMessage('warning', 'Some conflicts were resolved, but some were interrupted. You can continue the rebase.', true, undefined, []);
      }
    } catch (error) {
      logger.error('Failed to resolve conflicts with agent:', error);
      this.addLogMessage(
        'error',
        error instanceof GitError
          ? error.getErrorDetails()
          : `Failed to resolve conflicts with agent: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    } finally {
      await this.saveTask({ state: previousTaskState });
    }

    await this.sendTaskGitStatusUpdated();
  }

  private isConflictError(error: unknown): boolean {
    if (error instanceof GitError) {
      const output = (error.gitOutput || '').toLowerCase();
      const message = (error.message || '').toLowerCase();
      return output.includes('conflict') || message.includes('conflict');
    }
    return false;
  }

  public async resolveConflictsWithAgent(): Promise<void> {
    await this.waitForCurrentPromptToFinish();

    // Check worktree first
    if (this.task.worktree) {
      const worktreePath = this.task.worktree.path;
      const worktreeRebaseState = await this.gitManager.getRebaseState(worktreePath);

      if (worktreeRebaseState.hasUnmergedPaths) {
        logger.info('Conflicts found in worktree, resolving...', {
          worktreePath,
        });
        await this.executeConflictResolution(worktreePath, 'worktree');
        return;
      }
    }

    // Check main repository
    const baseDir = this.project.baseDir;
    const baseRebaseState = await this.gitManager.getRebaseState(baseDir);

    if (baseRebaseState.hasUnmergedPaths) {
      logger.info('Conflicts found in main repository, resolving...', {
        baseDir,
      });
      await this.executeConflictResolution(baseDir, 'main repository');
      return;
    }

    // No conflicts found
    this.addLogMessage('info', 'No merge conflicts found in either worktree or main repository.', true);
  }

  public reportGitActionError(action: string, error: unknown): void {
    const message = error instanceof GitError ? error.getErrorDetails() : error instanceof Error ? error.message : String(error);
    this.lastGitError = { action, message };
    this.addLogMessage('error', message, true, undefined, ['resolve-git-error-with-agent']);
  }

  public async resolveGitErrorWithAgent(): Promise<void> {
    if (!this.lastGitError) {
      this.addLogMessage('info', 'No Git error to resolve.', true);
      return;
    }

    const { action, message } = this.lastGitError;
    this.lastGitError = null;

    const activeProfile = await this.getTaskAgentProfile();
    if (!activeProfile) {
      throw new Error('No active agent profile found');
    }

    const previousTaskState = this.task.state;
    await this.saveTask({ state: DefaultTaskState.InProgress });

    const interruptId = uuidv4();
    const abortController = new AbortController();
    this.resolutionAbortControllers[interruptId] = abortController;

    const promptContext: PromptContext = {
      id: uuidv4(),
      group: {
        id: uuidv4(),
        color: 'var(--color-agent-conflict-resolution)',
        name: 'Resolving Git error...',
        finished: false,
        interruptId,
      },
    };

    this.addLogMessage('loading', 'Resolving Git error...', false, promptContext);

    const systemPrompt = await this.promptsManager.getGitErrorResolutionSystemPrompt(this);
    const prompt = await this.promptsManager.getGitErrorResolutionPrompt(this, action, message);

    try {
      await this.runScopedAgent(
        this,
        {
          ...CONFLICT_RESOLUTION_PROFILE,
          provider: activeProfile.provider,
          model: activeProfile.model,
          toolApprovals: {
            ...CONFLICT_RESOLUTION_PROFILE.toolApprovals,
            [`${POWER_TOOL_GROUP_NAME}${TOOL_GROUP_NAME_SEPARATOR}${POWER_TOOL_BASH}`]: ToolApprovalState.Ask,
          },
        },
        prompt,
        'conflict-resolution',
        promptContext,
        [],
        [],
        systemPrompt,
        false,
        abortController.signal,
      );

      if (promptContext.group) {
        if (abortController.signal.aborted) {
          promptContext.group.name = 'Git error resolution interrupted';
          promptContext.group.finished = true;
          this.addLogMessage('warning', 'Git error resolution interrupted', true, promptContext);
        } else {
          promptContext.group.name = 'Git error resolved';
          promptContext.group.finished = true;
          this.addLogMessage('info', 'Git error resolved', true, promptContext);
        }
      }
    } catch (error) {
      logger.error('Failed to resolve Git error with agent:', error);
      if (promptContext.group) {
        promptContext.group.name = 'Git error resolution failed';
        promptContext.group.finished = true;
      }
      this.addLogMessage('error', `Failed to resolve Git error: ${error instanceof Error ? error.message : String(error)}`, true, promptContext);
    } finally {
      delete this.resolutionAbortControllers[interruptId];
      await this.saveTask({ state: previousTaskState });
    }
  }

  public async continueRebase(): Promise<void> {
    const pendingFromBranch = this.task.worktree?.pendingRebaseFromBranch;

    await this.waitForCurrentPromptToFinish();

    try {
      this.addLogMessage('loading', 'Continuing rebase...');
      const { ontoCommit, ontoBranch } = await this.gitManager.continueRebase(this.getTaskDir());

      if (this.task.worktree) {
        if (ontoCommit) {
          await this.saveTask({
            lastMergeState: undefined,
            worktree: {
              ...this.task.worktree,
              baseCommit: ontoCommit,
              baseBranch: pendingFromBranch || ontoBranch || this.task.worktree.baseBranch,
              pendingRebaseFromBranch: undefined,
            },
          });
        } else {
          // Clear any remaining merge state after successful rebase continuation
          await this.saveTask({
            lastMergeState: undefined,
            worktree: {
              ...this.task.worktree,
              pendingRebaseFromBranch: undefined,
            },
          });
        }
      }

      this.addLogMessage('info', 'Rebase completed', true);
    } catch (error) {
      logger.error('Failed to continue rebase:', error);

      const isConflict = error instanceof GitError && error.gitOutput?.includes('Resolve all conflicts manually');

      // The 'Continuing rebase...' loading message must be closed explicitly,
      // otherwise it stays visible forever when the rebase pauses on conflicts
      this.addLogMessage('loading', undefined, true);

      if (isConflict) {
        this.addLogMessage('info', 'worktree.rebasePausedDueToConflicts', true);
      } else {
        this.addLogMessage(
          'error',
          error instanceof GitError ? error.getErrorDetails() : `Failed to continue rebase: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
    }

    await this.sendUpdatedFilesUpdated();
    await this.sendTaskGitStatusUpdated();
  }

  public async duplicateFrom(sourceTask: Task): Promise<void> {
    // Copy basic task data
    const sourceData = sourceTask.task;
    await this.saveTask({
      name: `${sourceData.name} (Copy)`,
    });

    // Copy context files
    const contextFiles = await sourceTask.getContextFiles();
    await this.addFiles(...contextFiles);

    // Copy messages
    const messages = await sourceTask.getContextMessages();
    this.contextManager.setContextMessages(messages);

    await this.updateContextInfo();

    // Copy todos
    const todos = await sourceTask.getTodos();
    if (todos.length > 0) {
      await this.setTodos(todos, 'Duplicated from original task');
    }

    // Copy worktree if exists
    if (sourceData.worktree && sourceData.workingMode === 'worktree') {
      await this.updateTask({
        workingMode: 'worktree',
      });
    }
  }

  public async forkFrom(sourceTask: Task, messageId: string): Promise<void> {
    // Copy basic task data
    const sourceData = sourceTask.task;
    await this.saveTask({
      name: `${sourceData.name} (Fork)`,
    });

    // Copy ALL context files from source task (not just up to fork point)
    const contextFiles = await sourceTask.getContextFiles();
    await this.addFiles(...contextFiles);

    // Get messages up to and including the specified message
    const forkedMessages = sourceTask.contextManager.getMessagesUpTo(messageId);

    // Save forked messages into new task
    this.contextManager.setContextMessages(forkedMessages);

    await this.updateContextInfo();

    // Copy worktree if exists
    if (sourceData.worktree && sourceData.workingMode === 'worktree') {
      await this.updateTask({
        workingMode: 'worktree',
      });
    }
  }

  async agentProfileUpdated(oldProfile: AgentProfile, newProfile: AgentProfile) {
    if (!this.initialized) {
      return;
    }

    const taskAgentProfile = await this.getTaskAgentProfile();

    if (taskAgentProfile?.id === newProfile.id) {
      if (oldProfile.includeContextFiles !== newProfile.includeContextFiles || oldProfile.includeRepoMap !== newProfile.includeRepoMap) {
        void this.updateContextInfo();
      }
      if (await this.shouldStartAider()) {
        void this.aiderManager.start();
      }
    }
  }

  public getProject(): Project {
    return this.project;
  }

  public isInitialized() {
    return this.initialized;
  }

  public async generateText(modelId: string, systemPrompt: string, prompt: string): Promise<string | undefined> {
    return this.agent.generateText(modelId, systemPrompt, prompt, this.getProjectDir(), [], true, undefined, this.task.id);
  }

  public async generateObject<T>(modelId: string, systemPrompt: string, prompt: string, schema: z.ZodType<T>): Promise<T | undefined> {
    return this.agent.generateObject(modelId, systemPrompt, prompt, schema, this.getProjectDir(), [], true, undefined, this.task.id);
  }

  async runCodeChangeRequests(requests: ChangeRequestItem[], contextSize: number = 5, createNewTask?: boolean): Promise<void> {
    const mode = this.getCurrentMode();

    const promptRequests = await Promise.all(
      requests.map(async (request) => {
        const filePath = path.isAbsolute(request.filename) ? request.filename : path.join(this.getTaskDir(), request.filename);
        const fileExtension = path.extname(request.filename).slice(1) || '';

        let contextLines: { lineNumber: number; content: string }[] = [];
        try {
          const fileContent = await fs.readFile(filePath, 'utf-8');
          const lines = fileContent.split('\n');
          const startLine = Math.max(0, request.lineNumber - contextSize - 1);
          const endLine = Math.min(lines.length, request.lineNumber + contextSize);

          contextLines = lines.slice(startLine, endLine).map((content, index) => ({
            lineNumber: startLine + index + 1,
            content,
          }));
        } catch (error) {
          logger.warn('Failed to read file for context extraction', {
            filePath,
            error,
          });
        }

        return {
          filename: request.filename,
          lineNumber: request.lineNumber,
          fileExtension,
          contextLines,
          userComment: request.userComment,
        };
      }),
    );

    const prompt = await this.promptsManager.getCodeChangeRequestsPrompt(this, {
      requests: promptRequests,
    });

    if (!createNewTask) {
      const uniqueFiles = [...new Set(requests.map((r) => r.filename))];
      if (AIDER_MODES.includes(mode)) {
        for (const filename of uniqueFiles) {
          await this.addFiles({ path: filename });
        }
      }

      void this.runPrompt(prompt, mode, false);
      return;
    }

    const taskName = requests.length === 1 ? `${requests[0].filename}:${requests[0].lineNumber}` : `${requests.length} change requests`;

    const newTaskData = await this.project.createNewTask({
      name: taskName,
      sendEvent: false,
      autonomyMode: AutonomyMode.Autonomous,
      activate: true,
      mode,
      parentId: this.task.parentId || this.taskId,
      addInitialContextFiles: false,
    });

    const newTask = this.project.getTask(newTaskData.id);
    if (!newTask) {
      throw new Error('Failed to get newly created task');
    }

    await newTask.init();
    if (AIDER_MODES.includes(mode)) {
      const uniqueFiles = [...new Set(requests.map((r) => r.filename))];
      for (const filename of uniqueFiles) {
        await newTask.addFiles({ path: filename });
      }
    }

    this.eventManager.sendTaskCreated(newTask.task, true);

    void newTask.runPrompt(prompt, mode, false);
  }
}
