import { readdir, readFile, realpath } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostBridge } from './bridge.ts';
import { runChecks, listActiveCapabilityChanges } from './core/checks.ts';
import type { ArchiveData, CommandResult, ListData, StatusData, ValidateData, InstructionsApplyData, TemplatesData, VersionInfo } from './core/contracts.ts';
import { canDismissFinding, convergence, currentFindings, isCleanRound } from './core/findings.ts';
import type { CurrentFindingsResult } from './core/findings.ts';
import { inspectGuards } from './core/guards.ts';
import type { GuardFailure } from './core/guards.ts';
import {
  getVersion,
  instructionsApply,
  list,
  status,
  templates,
  validate,
  findExecutable,
} from './core/openspec.ts';
import { computePlan, diffHashes } from './core/plan.ts';
import type { PlanDiff, PlanSnapshot } from './core/plan.ts';
import { resolveProfile } from './core/profiles.ts';
import type { StoredProfile } from './core/profiles.ts';
import { computeStage, countsInStatusBar } from './core/stage.ts';
import type { StageAction } from './core/stage.ts';
import { Store } from './core/store.ts';
import type {
  ApprovalRecord,
  DecisionsRecord,
  DriftRecord,
  FindingRecord,
  RoundRecord,
  SessionRecord,
} from './core/store.ts';
import {
  notifyEvent,
  resolveLocale,
  statusBarPresentation,
} from './format.ts';
import type { NotificationEvent } from './format.ts';
import type {
  ActionAvailability,
  CapabilitySummary,
  ChangeDriftView,
  ChangeFileView,
  ChangeGetInput,
  ChangeGetResponse,
  ChangeSummaryView,
  CheckInfo,
  FileOpenInput,
  FindingView,
  GuardInfo,
  Locale,
  LocaleSetInput,
  LocaleSetResponse,
  OpenSpecInfo,
  ProjectChangedNotice,
  ProjectCompatibility,
  ProjectGetInput,
  ProjectGetResponse,
  ProjectInitInput,
  ProjectInitResponse,
  ProcOk,
  ProfilesState,
  RequestFailure,
  Response,
  ReviewerCli,
  ReviewerCliState,
  RoundSummaryView,
  TerminalFocusInput,
  WorkspaceInfo,
  WorkspaceKind,
  WorkspaceUnavailableReason,
} from './protocol.ts';
import { SessionsService, BusyTracker } from './sessions.ts';
import type { AgentEntry, ChangeJobContext } from './sessions.ts';
import { createDriftOutdatedProbe } from './comparisons.ts';
import { OpenSpecWatcher } from './watcher.ts';
import type { WatchBatch } from './watcher.ts';

const STATUS_BAR_ID = 'pending-decisions';
const SETTING_KEYS = ['openspecPath', 'claudePath', 'codexPath'] as const;
const STORAGE_LOCALE = 'locale';
const STORAGE_REVIEWERS = 'reviewerChecks';
const REVIEWER_CLIS: readonly ReviewerCli[] = ['claude', 'codex'];
const SAFE_CHANGE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BUSY_STATES = new Set(['working', 'blocked', 'waiting']);
const SERVER_ERROR_BY_REASON = new Set([
  'no_workspace',
  'unsupported_platform',
  'remote_workspace',
  'wsl_workspace',
  'not_git_repository',
  'no_openspec',
  'openspec_not_found',
  'openspec_not_absolute',
  'openspec_not_executable',
  'openspec_inside_repo',
  'openspec_too_old',
  'openspec_incompatible',
  'openspec_command_failed',
  'template_not_package',
  'unsupported_root_source',
]);

interface WorkspaceRow {
  id: string;
  kind: 'worktree' | 'folder';
  name: string;
  path: string;
  branch: string | null;
  hostId: string | null;
}

interface SettingsValues {
  openspecPath: string;
  claudePath: string;
  codexPath: string;
}

interface CachedChange {
  name: string;
  plan: PlanSnapshot;
  files: ChangeFileView[];
  artifacts: Record<string, string>;
  tasks: { completed: number; total: number };
  rounds: RoundRecord[];
  lastRound: RoundRecord | null;
  decisions: DecisionsRecord | null;
  findings: CurrentFindingsResult;
  convergence: { cleanRounds: number; roundsWithoutConvergence: number };
  approval: ApprovalRecord | null;
  changedFiles: { sinceApproval: PlanDiff | null; sinceLastRound: PlanDiff | null };
  drift: ChangeDriftView | null;
  session: SessionRecord | null;
  jobs: SessionRecord['jobs'];
  registryDamaged: boolean;
}

interface RefreshTarget {
  full: boolean;
  changes: Set<string>;
  capabilities: Set<string>;
}

interface ComputeFailure {
  reason: string;
  command: string;
  field?: string;
  detail?: string;
}

interface ComputeResult {
  change: CachedChange;
  validateFailure: CheckInfo | null;
  applyFailure: CheckInfo | null;
  fatal: ComputeFailure | null;
}

class AbortedRefresh extends Error {
  constructor() {
    super('aborted');
  }
}

class GuardStop extends Error {
  readonly guard: GuardFailure;

  constructor(guard: GuardFailure) {
    super(guard.reason);
    this.guard = guard;
  }
}

class FatalStop extends Error {
  constructor() {
    super('fatal');
  }
}

class Semaphore {
  private active = 0;
  private readonly queue: Array<{
    resolve: (release: () => void) => void;
    reject: (error: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  private readonly max: number;

  constructor(max: number) {
    this.max = Math.max(1, max);
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new AbortedRefresh());
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise((resolve, reject) => {
      const waiter: {
        resolve: (release: () => void) => void;
        reject: (error: unknown) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject };
      if (signal) {
        waiter.signal = signal;
        const onAbort = () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(new AbortedRefresh());
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      while (this.active < this.max && this.queue.length > 0) {
        const next = this.queue.shift();
        if (!next) break;
        if (next.signal && next.onAbort) {
          next.signal.removeEventListener('abort', next.onAbort);
        }
        if (next.signal?.aborted) {
          next.reject(new AbortedRefresh());
          continue;
        }
        this.active += 1;
        next.resolve(this.makeRelease());
      }
    };
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function allActionsFalse(): ActionAvailability {
  return {
    createChange: false,
    draft: false,
    fix: false,
    review: false,
    decide: false,
    approve: false,
    implement: false,
    archive: false,
    drift: false,
  };
}

function emptyCompatibility(
  platform: string,
  workspace: WorkspaceInfo | null,
  workspaceReason: WorkspaceUnavailableReason | null,
): ProjectCompatibility {
  const reason = workspaceReason ?? (workspace === null ? 'no_workspace' : undefined);
  const blocker = workspaceReason ?? (workspace === null ? 'no_workspace' : null);
  return {
    platform,
    workspace,
    workspaceReason,
    git: { ok: false },
    hasOpenSpecDir: false,
    blocker,
    openspec: reason === undefined ? { status: 'missing' } : { status: 'unavailable', reason },
    templates: reason === undefined ? { ok: false } : { ok: false, reason },
    guards: reason === undefined ? { ok: true } : { ok: false },
    rootSource: reason === undefined ? { ok: false } : { ok: false, reason },
    validate: reason === undefined ? { ok: false } : { ok: false, reason },
    apply: reason === undefined ? { ok: false } : { ok: false, reason },
    actions: allActionsFalse(),
  };
}

function guardInfo(guard: GuardFailure): GuardInfo {
  return {
    ok: false,
    reason: guard.reason,
    file: guard.file,
    line: guard.line,
  };
}

function externalDetail(message: string): string | undefined {
  if (message === '') return undefined;
  if (/^OpenSpec /.test(message)) return undefined;
  if (/^Could not start OpenSpec/.test(message)) return undefined;
  return message;
}

function failure(
  code: RequestFailure['error']['code'],
  reason: string,
  extra: { detail?: string; terminalId?: string } = {},
): RequestFailure {
  const result: RequestFailure = { error: { code, reason } };
  if (extra.terminalId !== undefined) result.error.terminalId = extra.terminalId;
  if (extra.detail !== undefined) result.detail = extra.detail;
  return result;
}

function failureForReason(reason: string): RequestFailure {
  const code = SERVER_ERROR_BY_REASON.has(reason) ? 'unavailable' : 'conflict';
  return failure(code, reason);
}

function isWslPath(target: string): boolean {
  const lower = target.toLowerCase();
  return (
    lower.startsWith('\\\\wsl.localhost\\') ||
    lower.startsWith('\\\\wsl$\\') ||
    lower.startsWith('//wsl.localhost/')
  );
}

function parseTime(value: string | null | undefined): number {
  if (typeof value !== 'string' || value.length === 0) return 0;
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

function sameProfile(left: StoredProfile, right: StoredProfile): boolean {
  return (
    left.agent === right.agent &&
    left.model === right.model &&
    left.effort === right.effort
  );
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function reviewFailureDetail(error: { field?: string; message: string }): string | undefined {
  if (error.field !== undefined) return undefined;
  return externalDetail(error.message);
}

function checkFailure(
  command: string,
  error: { field?: string; message: string },
): CheckInfo {
  const result: CheckInfo = {
    ok: false,
    reason: error.field !== undefined ? 'openspec_incompatible' : 'openspec_command_failed',
    command,
  };
  if (error.field !== undefined) result.field = error.field;
  const detail = reviewFailureDetail(error);
  if (detail !== undefined) result.detail = detail;
  return result;
}

export interface ProjectServiceOptions {
  bridge: HostBridge;
  sessions: SessionsService;
  onProjectChanged?: (notice: ProjectChangedNotice) => void;
  onWorkspaceOpened?: (context: {
    workspaceId: string;
    root: string;
    store: Store;
  }) => Promise<void> | void;
  now?: () => number;
  platform?: string;
  debounceMs?: number;
  homeDir?: string;
  pathEnv?: string;
  pluginRoot?: string;
  maxOpenSpecProcesses?: number;
}

export class ProjectService {
  private readonly bridge: HostBridge;
  private readonly sessions: SessionsService;
  private readonly onProjectChanged: (notice: ProjectChangedNotice) => void;
  private readonly onWorkspaceOpened:
    | ((context: { workspaceId: string; root: string; store: Store }) => Promise<void> | void)
    | undefined;
  private readonly now: () => number;
  private readonly platform: string;
  private readonly debounceMs: number | undefined;
  private readonly homeDir: string | undefined;
  private readonly pathEnv: string | undefined;
  private readonly pluginRoot: string;
  private readonly semaphore: Semaphore;
  private readonly busy: BusyTracker;

  private settings: SettingsValues = { openspecPath: '', claudePath: '', codexPath: '' };
  private locale: Locale = 'en';
  private reviewerStates: Record<ReviewerCli, ReviewerCliState>;
  private disposers: Array<() => void> = [];
  private started = false;
  private startPromise: Promise<void> | null = null;
  private disposed = false;

  private contextInitialized = false;
  private contextPromise: Promise<void> | null = null;
  private focusedId: string | null = null;
  private row: WorkspaceRow | null = null;
  private kind: WorkspaceKind | null = null;
  private root: string | null = null;
  private store: Store | null = null;
  private compatibility: ProjectCompatibility;
  private changes = new Map<string, CachedChange>();
  private capabilities: CapabilitySummary[] = [];
  private agents = new Map<string, AgentEntry>();
  private failures = new Map<string, ChangeGetResponse['failures']>();
  private workspaceReady = false;
  private readyFor: string | null | undefined = undefined;
  private generation = 0;
  private watcher: OpenSpecWatcher | null = null;
  private abortController: AbortController | null = null;
  private workspaceQueue: Promise<void> = Promise.resolve();

  private pending: RefreshTarget | null = null;
  private runningLoop: Promise<void> | null = null;
  private progressChain: Promise<void> = Promise.resolve();
  private lastStatusBar: { count: number; locale: Locale } | null = null;

  constructor(options: ProjectServiceOptions) {
    this.bridge = options.bridge;
    this.sessions = options.sessions;
    this.onProjectChanged = options.onProjectChanged ?? (() => undefined);
    this.onWorkspaceOpened = options.onWorkspaceOpened;
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
    this.debounceMs = options.debounceMs;
    this.homeDir = options.homeDir;
    this.pathEnv = options.pathEnv;
    this.pluginRoot =
      options.pluginRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    this.semaphore = new Semaphore(options.maxOpenSpecProcesses ?? 4);
    this.busy = options.sessions.getBusy();
    this.compatibility = emptyCompatibility(this.platform, null, 'no_workspace');
    this.reviewerStates = {
      claude: { cli: 'claude', status: 'not_checked', failedCheck: null, version: null, admitted: false },
      codex: { cli: 'codex', status: 'not_checked', failedCheck: null, version: null, admitted: false },
    };
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      await this.sessions.load();
      await this.loadSettings();
      try {
        this.locale = resolveLocale(await this.bridge.storageGet(STORAGE_LOCALE));
      } catch (error) {
        this.bridge.log(`locale storage read failed: ${String(error)}`);
        this.locale = 'en';
      }
      await this.loadReviewerStates();
      const disposeStorage = this.bridge.onStorageChange((key) => {
        if (key === STORAGE_LOCALE) void this.reloadLocale();
        if (key === STORAGE_REVIEWERS) void this.reloadReviewerStates();
      });
      const disposeSettings = this.bridge.onSettingsChange((key) => {
        if ((SETTING_KEYS as readonly string[]).includes(key)) void this.reloadSettings();
      });
      this.disposers.push(disposeStorage, disposeSettings);
      await this.ensureContext();
      this.started = true;
      await this.updateStatusBar();
      if (this.focusedId !== null) {
        void this.enqueueWorkspace(this.focusedId).catch((error) => {
          this.bridge.log(`workspace load failed: ${String(error)}`);
        });
      }
    })();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.generation += 1;
    this.abortController?.abort();
    this.watcher?.stop();
    this.watcher = null;
    this.pending = null;
    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch {
        // Ignore cleanup failures.
      }
    }
    this.disposers = [];
    if (this.runningLoop) {
      await this.runningLoop.catch(() => undefined);
    }
  }

  private async loadSettings(): Promise<void> {
    let raw: Record<string, unknown> = {};
    try {
      raw = await this.bridge.settingsGet();
    } catch (error) {
      this.bridge.log(`settings.get failed: ${String(error)}`);
    }
    const read = (key: string): string => {
      const value = raw[key];
      return typeof value === 'string' ? value.trim() : '';
    };
    this.settings = {
      openspecPath: read('openspecPath'),
      claudePath: read('claudePath'),
      codexPath: read('codexPath'),
    };
  }

  private async reloadSettings(): Promise<void> {
    await this.loadSettings();
    if (this.focusedId !== null) {
      this.enqueueRefresh({ full: true, changes: new Set(), capabilities: new Set() });
    }
  }

  private async reloadLocale(): Promise<void> {
    const next = resolveLocale(await this.bridge.storageGet(STORAGE_LOCALE));
    if (next === this.locale) return;
    this.locale = next;
    await this.updateStatusBar();
  }

  private async loadReviewerStates(): Promise<void> {
    let raw: unknown = null;
    try {
      raw = await this.bridge.storageGet(STORAGE_REVIEWERS);
    } catch (error) {
      this.bridge.log(`reviewerChecks read failed: ${String(error)}`);
      raw = null;
    }
    const states: Record<ReviewerCli, ReviewerCliState> = {
      claude: { cli: 'claude', status: 'not_checked', failedCheck: null, version: null, admitted: false },
      codex: { cli: 'codex', status: 'not_checked', failedCheck: null, version: null, admitted: false },
    };
    if (isObject(raw)) {
      for (const cli of REVIEWER_CLIS) {
        const entry = raw[cli];
        if (!isObject(entry)) continue;
        const status =
          entry.status === 'passed' ||
          entry.status === 'failed' ||
          entry.status === 'inconclusive' ||
          entry.status === 'unavailable' ||
          entry.status === 'not_checked'
            ? entry.status
            : 'not_checked';
        const effectiveStatus =
          cli === 'codex' && status === 'passed' ? 'not_checked' : status;
        states[cli] = {
          cli,
          status: effectiveStatus,
          failedCheck: typeof entry.failedCheck === 'string' ? entry.failedCheck : null,
          version: typeof entry.version === 'string' ? entry.version : null,
          admitted: cli === 'claude' && effectiveStatus === 'passed',
        };
      }
    }
    this.reviewerStates = states;
  }

  private async reloadReviewerStates(): Promise<void> {
    const before = JSON.stringify(this.reviewerStates);
    await this.loadReviewerStates();
    if (JSON.stringify(this.reviewerStates) === before) return;
    this.emitNotice({ project: true, changes: [], capabilities: [] });
  }

  async refreshReviewerState(): Promise<void> {
    await this.reloadReviewerStates();
  }

  getReviewers(): Record<ReviewerCli, ReviewerCliState> {
    return {
      claude: { ...this.reviewerStates.claude },
      codex: { ...this.reviewerStates.codex },
    };
  }

  getAdmittedReviewers(): ReviewerCli[] {
    return REVIEWER_CLIS.filter(
      (cli) => cli === 'claude' && this.reviewerStates[cli].admitted,
    );
  }

  logInternal(error: unknown): void {
    this.bridge.log(`internal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }

  async notify(event: NotificationEvent): Promise<boolean> {
    return await notifyEvent(
      {
        notify: async (title, body) => {
          const result = await this.bridge.call('notifications.show', { title, body });
          return isObject(result) && result.delivered === true;
        },
      },
      this.locale,
      event,
    );
  }

  private emitNotice(notice: ProjectChangedNotice): void {
    try {
      this.onProjectChanged(notice);
    } catch (error) {
      this.bridge.log(`panels.post failed: ${String(error)}`);
    }
  }

  async ensureContext(): Promise<void> {
    if (this.contextInitialized) return;
    if (this.contextPromise) {
      await this.contextPromise;
      return;
    }
    this.contextPromise = (async () => {
      try {
        const context = await this.bridge.call('workspace.readContext', {});
        this.focusedId =
          isObject(context) && typeof context.workspaceId === 'string' && context.workspaceId.length > 0
            ? context.workspaceId
            : null;
      } catch (error) {
        this.bridge.log(`workspace.readContext failed: ${String(error)}`);
        this.focusedId = null;
      } finally {
        this.contextInitialized = true;
      }
    })().finally(() => {
      this.contextPromise = null;
    });
    await this.contextPromise;
  }

  focusedWorkspaceId(): string | null {
    return this.focusedId;
  }

  private enqueueWorkspace(id: string | null): Promise<void> {
    const run = this.workspaceQueue
      .then(async () => {
        if (this.disposed) return;
        await this.applyWorkspace(id);
      })
      .catch((error) => {
        this.bridge.log(`applyWorkspace failed: ${String(error)}`);
      });
    this.workspaceQueue = run;
    return run;
  }

  async handleWorkspaceChanged(payload: unknown): Promise<void> {
    const context = isObject(payload) && isObject(payload.context) ? payload.context : null;
    const id =
      context && typeof context.workspaceId === 'string' && context.workspaceId.length > 0
        ? context.workspaceId
        : null;
    await this.ensureContext();
    if (this.started && id === this.focusedId && this.workspaceReady && this.readyFor === id) return;
    this.contextInitialized = true;
    this.focusedId = id;
    await this.enqueueWorkspace(id);
  }

  private async applyWorkspace(id: string | null): Promise<void> {
    if (this.workspaceReady && this.readyFor === id && this.focusedId === id) {
      return;
    }
    if (this.disposed) return;
    this.generation += 1;
    const generation = this.generation;
    this.abortController?.abort();
    this.abortController = new AbortController();
    this.watcher?.stop();
    this.watcher = null;
    this.pending = null;
    if (this.runningLoop) {
      await this.runningLoop.catch(() => undefined);
    }
    this.changes.clear();
    this.capabilities = [];
    this.failures.clear();
    this.agents = new Map();
    this.row = null;
    this.kind = null;
    this.root = null;
    this.store = null;
    this.workspaceReady = false;
    this.readyFor = undefined;
    this.focusedId = id;
    this.compatibility = emptyCompatibility(this.platform, null, 'no_workspace');
    if (id === null) {
      this.workspaceReady = true;
      this.readyFor = id;
      await this.updateStatusBar();
      this.emitNotice({ project: true, changes: [], capabilities: [] });
      return;
    }

    let row: WorkspaceRow | null = null;
    try {
      const result = await this.bridge.call('workspace.list', { includeStatus: false });
      if (isObject(result) && Array.isArray(result.workspaces)) {
        for (const item of result.workspaces) {
          if (!isObject(item) || typeof item.id !== 'string' || item.id !== id) continue;
          if (typeof item.path !== 'string' || item.path.length === 0) continue;
          row = {
            id: item.id,
            kind: item.kind === 'folder' ? 'folder' : 'worktree',
            name: typeof item.name === 'string' ? item.name : item.id,
            path: item.path,
            branch: typeof item.branch === 'string' ? item.branch : null,
            hostId: typeof item.hostId === 'string' ? item.hostId : null,
          };
          break;
        }
      }
    } catch (error) {
      this.bridge.log(`workspace.list failed: ${String(error)}`);
    }
    if (row === null) {
      this.compatibility = emptyCompatibility(this.platform, null, 'no_workspace');
      this.workspaceReady = true;
      this.readyFor = id;
      await this.updateStatusBar();
      this.emitNotice({ project: true, changes: [], capabilities: [] });
      return;
    }
    this.row = row;
    const resolvedPath = path.resolve(row.path);
    const kind: WorkspaceKind =
      row.hostId !== null && row.hostId !== 'local'
        ? 'remote'
        : isWslPath(row.path)
          ? 'wsl'
          : 'local';
    this.kind = kind;
    const workspaceInfo: WorkspaceInfo = { id: row.id, path: resolvedPath, kind, hostId: row.hostId };

    if (this.platform === 'win32') {
      this.compatibility = emptyCompatibility(this.platform, workspaceInfo, 'unsupported_platform');
      this.workspaceReady = true;
      this.readyFor = id;
      await this.updateStatusBar();
      this.emitNotice({ project: true, changes: [], capabilities: [] });
      return;
    }
    if (kind === 'remote') {
      this.compatibility = emptyCompatibility(this.platform, workspaceInfo, 'remote_workspace');
      this.workspaceReady = true;
      this.readyFor = id;
      await this.updateStatusBar();
      this.emitNotice({ project: true, changes: [], capabilities: [] });
      return;
    }
    if (kind === 'wsl') {
      this.compatibility = emptyCompatibility(this.platform, workspaceInfo, 'wsl_workspace');
      this.workspaceReady = true;
      this.readyFor = id;
      await this.updateStatusBar();
      this.emitNotice({ project: true, changes: [], capabilities: [] });
      return;
    }

    let store: Store;
    try {
      store = await Store.open(resolvedPath);
    } catch (error) {
      this.bridge.log(`git directory lookup failed: ${String(error)}`);
      const compat = emptyCompatibility(this.platform, workspaceInfo, null);
      compat.blocker = 'not_git_repository';
      compat.openspec = { status: 'unavailable', reason: 'not_git_repository' };
      this.compatibility = compat;
      this.workspaceReady = true;
      this.readyFor = id;
      await this.updateStatusBar();
      this.emitNotice({ project: true, changes: [], capabilities: [] });
      return;
    }
    this.root = resolvedPath;
    this.store = store;
    if (this.onWorkspaceOpened) {
      try {
        await this.onWorkspaceOpened({ workspaceId: row.id, root: resolvedPath, store });
      } catch (error) {
        this.bridge.log(`workspace open hook failed: ${String(error)}`);
      }
    }
    if (generation !== this.generation) return;
    const baseCompat = emptyCompatibility(this.platform, workspaceInfo, null);
    baseCompat.git = { ok: true };
    this.compatibility = baseCompat;

    this.watcher = new OpenSpecWatcher({
      root: resolvedPath,
      debounceMs: this.debounceMs,
      onBatch: (batch) => this.handleWatchBatch(batch),
      onError: (error) => this.bridge.log(`watcher error: ${String(error)}`),
    });
    this.watcher.start();

    await this.enqueueRefresh({ full: true, changes: new Set(), capabilities: new Set() });
    await this.waitIdle();
    if (generation !== this.generation) return;
    this.workspaceReady = true;
    this.readyFor = id;
    await this.updateStatusBar();
    this.emitNotice({
      project: true,
      changes: [...this.changes.keys()],
      capabilities: this.capabilities.map((item) => item.name),
    });
  }

  private handleWatchBatch(batch: WatchBatch): void {
    if (this.root === null || this.store === null) return;
    const target: RefreshTarget = { full: false, changes: new Set(), capabilities: new Set() };
    if (batch.openspecCreated) {
      target.full = true;
    } else {
      this.classifyWatchPaths(batch.paths, target);
    }
    if (target.full) {
      this.enqueueRefresh({ full: true, changes: new Set(), capabilities: new Set() });
      return;
    }
    if (target.changes.size === 0 && target.capabilities.size === 0) return;
    for (const name of target.changes) {
      if (!this.changes.has(name)) {
        target.full = true;
        break;
      }
    }
    if (target.full) {
      this.enqueueRefresh({ full: true, changes: new Set(), capabilities: new Set() });
      return;
    }
    this.enqueueRefresh(target);
  }

  private classifyWatchPaths(paths: readonly string[], target: RefreshTarget): void {
    if (paths.length === 0) {
      target.full = true;
      return;
    }
    const touchedCaps = new Set<string>();
    for (const raw of paths) {
      const p = raw.replace(/\\/g, '/').replace(/\/+$/, '');
      if (p === '') {
        target.full = true;
        continue;
      }
      if (p === 'config.yaml' || p === 'config.yml' || p === 'schemas' || p.startsWith('schemas/')) {
        target.full = true;
        continue;
      }
      if (p === 'changes' || p === 'changes/archive' || p.startsWith('changes/archive/')) {
        if (p === 'changes') target.full = true;
        continue;
      }
      if (p.startsWith('changes/')) {
        const parts = p.split('/');
        const name = parts[1] ?? '';
        const rest = parts.slice(2);
        if (name === '') {
          target.full = true;
          continue;
        }
        if (name === 'archive') continue;
        if (rest.length === 0) {
          target.full = true;
          continue;
        }
        target.changes.add(name);
        if (rest[0] === 'specs') {
          if (rest.length < 2 || (rest[1] ?? '') === '') {
            target.full = true;
          } else {
            touchedCaps.add(rest[1] as string);
          }
        }
        continue;
      }
      if (p === 'specs') {
        target.full = true;
        continue;
      }
      if (p.startsWith('specs/')) {
        const parts = p.split('/');
        const cap = parts[1] ?? '';
        if (cap === '') target.full = true;
        else touchedCaps.add(cap);
        continue;
      }
      target.full = true;
    }
    if (touchedCaps.size > 0 && this.root !== null) {
      const shared = listActiveCapabilityChanges(this.root);
      for (const cap of touchedCaps) {
        target.capabilities.add(cap);
        const entry = shared.find((item) => item.capability === cap);
        if (entry) {
          for (const name of entry.changes) {
            if (this.changes.has(name)) target.changes.add(name);
            else target.full = true;
          }
        }
      }
    }
  }

  private enqueueRefresh(target: RefreshTarget): void {
    if (this.pending === null) {
      this.pending = {
        full: target.full,
        changes: new Set(target.changes),
        capabilities: new Set(target.capabilities),
      };
    } else {
      if (target.full) this.pending.full = true;
      for (const name of target.changes) this.pending.changes.add(name);
      for (const cap of target.capabilities) this.pending.capabilities.add(cap);
    }
    if (this.runningLoop === null) {
      this.runningLoop = this.refreshLoop();
    }
  }

  private async refreshLoop(): Promise<void> {
    try {
      while (this.pending !== null && !this.disposed) {
        const batch = this.pending;
        this.pending = null;
        const generation = this.generation;
        const signal = this.abortController?.signal ?? new AbortController().signal;
        let emitted = false;
        try {
          if (batch.full) {
            await this.executeFullRefresh(generation, signal);
            emitted = true;
          } else {
            await this.executeTargetedRefresh(batch, generation, signal);
            emitted = true;
          }
        } catch (error) {
          if (!(error instanceof AbortedRefresh) && !(error instanceof FatalStop)) {
            if (error instanceof GuardStop) {
              // Guard failures are handled inside the refresh methods.
            } else {
              this.bridge.log(`refresh failed: ${String(error)}`);
            }
          }
        }
        if (emitted && generation === this.generation) {
          await this.updateStatusBar();
          this.emitNotice({
            project: true,
            changes: batch.full ? [...this.changes.keys()] : [...batch.changes],
            capabilities: batch.full
              ? this.capabilities.map((item) => item.name)
              : [...batch.capabilities],
          });
        }
      }
    } finally {
      this.runningLoop = null;
      if (this.pending !== null && !this.disposed) {
        this.runningLoop = this.refreshLoop();
      }
    }
  }

  private async waitIdle(): Promise<void> {
    while (this.runningLoop !== null) {
      await this.runningLoop;
    }
  }

  private baseCompatibility(): ProjectCompatibility {
    const row = this.row;
    const kind = this.kind;
    const workspace: WorkspaceInfo | null =
      row !== null && kind !== null
        ? { id: row.id, path: path.resolve(row.path), kind, hostId: row.hostId }
        : null;
    const compat = emptyCompatibility(this.platform, workspace, null);
    compat.git = { ok: this.store !== null };
    return compat;
  }

  private recomputeActions(compat: ProjectCompatibility): void {
    const base =
      compat.blocker === null &&
      compat.guards.ok &&
      compat.git.ok &&
      compat.hasOpenSpecDir &&
      compat.templates.ok &&
      compat.rootSource.ok &&
      compat.workspace !== null &&
      compat.workspaceReason === null &&
      (compat.openspec.status === 'ok' || compat.openspec.status === 'untested');
    compat.actions = {
      createChange: base,
      draft: base,
      fix: base,
      decide: base,
      drift: base,
      review: base && compat.validate.ok,
      approve: base && compat.validate.ok,
      archive: base && compat.validate.ok,
      implement: base && compat.apply.ok,
    };
  }

  private commandOptions(root: string, signal: AbortSignal, version?: string) {
    return {
      cwd: root,
      repoRoot: root,
      version,
      homeDir: this.homeDir,
      pathEnv: this.pathEnv,
      signal,
    };
  }

  private async runGuarded<T>(
    root: string,
    changeName: string | undefined,
    signal: AbortSignal,
    fn: (signal: AbortSignal) => Promise<CommandResult<T>>,
  ): Promise<CommandResult<T>> {
    const release = await this.semaphore.acquire(signal);
    try {
      if (signal.aborted) throw new AbortedRefresh();
      const guard = inspectGuards(root, changeName, this.platform);
      if (!guard.ok) throw new GuardStop(guard);
      const result = await fn(signal);
      if (signal.aborted) throw new AbortedRefresh();
      return result;
    } finally {
      release();
    }
  }

  private async fetchAgents(workspaceId: string): Promise<Map<string, AgentEntry>> {
    let result: unknown;
    try {
      result = await this.bridge.call('agents.list', { workspaceId });
    } catch (error) {
      this.bridge.log(`agents.list failed: ${String(error)}`);
      return new Map();
    }
    const map = new Map<string, AgentEntry>();
    if (!isObject(result) || !Array.isArray(result.agents)) return map;
    for (const item of result.agents) {
      if (!isObject(item)) continue;
      if (typeof item.terminalId !== 'string' || item.terminalId.length === 0) continue;
      if (
        item.state !== 'working' &&
        item.state !== 'blocked' &&
        item.state !== 'waiting' &&
        item.state !== 'done'
      ) {
        continue;
      }
      map.set(item.terminalId, {
        terminalId: item.terminalId,
        state: item.state,
        stateStartedAt: typeof item.stateStartedAt === 'number' ? item.stateStartedAt : undefined,
      });
    }
    return map;
  }

  private observeSessions(agents: Map<string, AgentEntry>, now: number): void {
    for (const [name, change] of this.changes) {
      this.failures.get(name);
      const session = change.session;
      if (!session) continue;
      for (const record of [session.drafter ?? null, session.implementer ?? null]) {
        if (!record) continue;
        this.busy.seed(record.terminalId, parseTime(record.sentAt ?? record.startedAt));
        const entry = agents.get(record.terminalId);
        if (entry) this.busy.observe(record.terminalId, entry.state, now);
      }
    }
  }

  private async computeChange(
    root: string,
    store: Store,
    name: string,
    options: {
      workspaceId: string;
      signal: AbortSignal;
      listProgress?: { completed: number; total: number };
      version?: string;
      executable: string;
    },
  ): Promise<ComputeResult> {
    const changeDir = path.join(root, 'openspec', 'changes', name);
    const opts = this.commandOptions(root, options.signal, options.version);
    const runStatus = this.runGuarded(root, name, options.signal, (signal) =>
      status(options.executable, name, { ...opts, signal }),
    );
    const runValidate = this.runGuarded(root, name, options.signal, (signal) =>
      validate(options.executable, name, { ...opts, signal }),
    );
    const runApply = this.runGuarded(root, name, options.signal, (signal) =>
      instructionsApply(options.executable, name, { ...opts, signal }),
    );
    const [statusResult, validateResult, applyResult] = await Promise.all([
      runStatus,
      runValidate,
      runApply,
    ]);

    if (!statusResult.ok) {
      const error = statusResult.error;
      return {
        change: this.emptyCachedChange(name, store),
        validateFailure: null,
        applyFailure: null,
        fatal: {
          reason:
            error.field !== undefined ? 'openspec_incompatible' : 'openspec_command_failed',
          command: 'status',
          field: error.field,
          detail: reviewFailureDetail(error),
        },
      };
    }
    const statusData: StatusData = statusResult.value;

    let validateFailure: CheckInfo | null = null;
    let validationIssues: unknown[] | undefined;
    if (validateResult.ok) {
      const data: ValidateData = validateResult.value;
      validationIssues = data.items.flatMap((item) => item.issues);
    } else {
      validateFailure = checkFailure('validate', validateResult.error);
    }

    let applyFailure: CheckInfo | null = null;
    let applyState: { state: string; progress?: { total: number; complete?: number } | null } | null = null;
    if (applyResult.ok) {
      const data: InstructionsApplyData = applyResult.value;
      applyState = { state: data.state, progress: data.progress };
    } else {
      applyFailure = checkFailure('instructions apply', applyResult.error);
    }

    const checks = runChecks({
      rootDir: root,
      changeName: name,
      validationIssues: validationIssues ?? [],
      applyState,
    });

    const artifacts: Record<string, string> = {};
    for (const [id, artifact] of Object.entries(statusData.artifacts)) {
      artifacts[id] = artifact.status;
    }

    let tasks = options.listProgress
      ? { completed: options.listProgress.completed, total: options.listProgress.total }
      : { completed: 0, total: 0 };
    if (applyResult.ok) {
      tasks = {
        completed: applyResult.value.progress.complete,
        total: applyResult.value.progress.total,
      };
    }

    const roundsResult = await store.listRounds(name);
    const decisionsResult = await store.readDecisions(name);
    const approvalResult = await store.readApproval(name);
    const sessionResult = await store.readSession(name);
    let registryDamaged =
      roundsResult.warnings.length > 0 ||
      decisionsResult.warning !== null ||
      approvalResult.warning !== null ||
      sessionResult.warning !== null;
    for (const warning of roundsResult.warnings) this.bridge.log(warning);
    if (decisionsResult.warning !== null) this.bridge.log(decisionsResult.warning);
    if (approvalResult.warning !== null) this.bridge.log(approvalResult.warning);
    if (sessionResult.warning !== null) this.bridge.log(sessionResult.warning);
    const plan = computePlan(changeDir);
    const planParts: string[] = [];
    for (const relativePath of plan.files) {
      try {
        planParts.push(
          await readFile(path.join(changeDir, ...relativePath.split('/')), 'utf8'),
        );
      } catch {
        planParts.push('');
      }
    }
    const planText = planParts.join('\n');
    const findings = currentFindings({
      planHash: plan.planHash,
      planText,
      rounds: roundsResult.values,
      decisions: decisionsResult.value,
      checks,
    });
    const conv = convergence(roundsResult.values, decisionsResult.value);
    const lastRound = roundsResult.values[0] ?? null;
    const approval = approvalResult.value;
    const changedFiles = {
      sinceApproval: approval ? diffHashes(approval.fileHashes, plan.fileHashes) : null,
      sinceLastRound: lastRound ? diffHashes(lastRound.fileHashes, plan.fileHashes) : null,
    };
    const driftResult = await store.readChangeDrift(name);
    if (driftResult.warning !== null) {
      this.bridge.log(driftResult.warning);
      registryDamaged = true;
    }
    const drift = await this.buildChangeDrift(driftResult.value, store, name);
    const files: ChangeFileView[] = plan.files.map((relativePath) => ({
      relativePath,
      path: `openspec/changes/${name}/${relativePath}`,
      hash: plan.fileHashes[relativePath] ?? '',
    }));
    const session = sessionResult.value;
    const change: CachedChange = {
      name,
      plan,
      files,
      artifacts,
      tasks,
      rounds: roundsResult.values,
      lastRound,
      decisions: decisionsResult.value,
      findings,
      convergence: conv,
      approval,
      changedFiles,
      drift,
      session,
      jobs: session?.jobs ?? [],
      registryDamaged,
    };
    if (session) {
      for (const record of [session.drafter ?? null, session.implementer ?? null]) {
        if (!record) continue;
        this.busy.seed(record.terminalId, parseTime(record.sentAt ?? record.startedAt));
      }
    }
    return { change, validateFailure, applyFailure, fatal: null };
  }

  private emptyCachedChange(name: string, store: Store): CachedChange {
    void store;
    return {
      name,
      plan: { files: [], fileHashes: {}, planHash: '' },
      files: [],
      artifacts: {},
      tasks: { completed: 0, total: 0 },
      rounds: [],
      lastRound: null,
      decisions: null,
      findings: {
        findings: [],
        pending: 0,
        accepted: 0,
        autoBlockers: 0,
        hasAutoBlockers: false,
      },
      convergence: { cleanRounds: 0, roundsWithoutConvergence: 0 },
      approval: null,
      changedFiles: { sinceApproval: null, sinceLastRound: null },
      drift: null,
      session: null,
      jobs: [],
      registryDamaged: false,
    };
  }

  private async buildChangeDrift(
    record: { version: 1; capabilities: Record<string, DriftRecord> } | null,
    store: Store,
    change: string,
  ): Promise<ChangeDriftView | null> {
    if (record === null) return null;
    const probe = await createDriftOutdatedProbe(store);
    const capabilities: Record<string, DriftViewLocal> = {};
    let latest: string | null = null;
    let anyOutdated = false;
    for (const [cap, item] of Object.entries(record.capabilities)) {
      const outdated = await probe.isCapabilityOutdated(item, cap, change);
      if (outdated) anyOutdated = true;
      capabilities[cap] = { ...item, outdated };
      if (latest === null || item.at > latest) latest = item.at;
    }
    const wholeOutdated = await probe.isChangeOutdated(change, record);
    return { capabilities, outdated: anyOutdated || wholeOutdated, at: latest };
  }

  private async buildCapabilities(root: string, store: Store): Promise<CapabilitySummary[]> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(path.join(root, 'openspec', 'specs'), { withFileTypes: true });
    } catch {
      return [];
    }
    const names = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const result: CapabilitySummary[] = [];
    const records: Array<{ name: string; value: DriftRecord }> = [];
    for (const name of names) {
      let comparison: CapabilitySummary['comparison'] = null;
      try {
        const drift = await store.readCapabilityDrift(name);
        if (drift.warning !== null) this.bridge.log(drift.warning);
        if (drift.value !== null) {
          records.push({ name, value: drift.value });
          comparison = {
            status: drift.value.status,
            at: drift.value.at,
            cli: drift.value.cli,
            model: drift.value.model,
            effort: drift.value.effort,
            differenceCount: drift.value.differences.length,
            outdated: false,
          };
        }
      } catch (error) {
        this.bridge.log(`capability drift read failed: ${String(error)}`);
      }
      result.push({ name, comparison });
    }
    if (records.length > 0) {
      const probe = await createDriftOutdatedProbe(store);
      for (const item of records) {
        const outdated = await probe.isCapabilityOutdated(item.value, item.name);
        const entry = result.find((candidate) => candidate.name === item.name);
        if (entry?.comparison) entry.comparison.outdated = outdated;
      }
    }
    return result;
  }

  private fatalCompatibility(
    compat: ProjectCompatibility,
    failureInfo: ComputeFailure,
    version?: string,
    executable?: string,
  ): ProjectCompatibility {
    const openspec: OpenSpecInfo = {
      status: 'incompatible',
      reason: failureInfo.reason,
      command: failureInfo.command,
      executablePath: executable,
      version,
    };
    if (failureInfo.field !== undefined) openspec.field = failureInfo.field;
    if (failureInfo.detail !== undefined) openspec.detail = failureInfo.detail;
    compat.openspec = openspec;
    compat.blocker = failureInfo.reason;
    compat.actions = allActionsFalse();
    return compat;
  }

  private guardCompatibility(compat: ProjectCompatibility, guard: GuardFailure): ProjectCompatibility {
    compat.guards = guardInfo(guard);
    compat.blocker = guard.reason;
    if (compat.openspec.status === 'ok' || compat.openspec.status === 'untested') {
      compat.openspec.status = 'unavailable';
      compat.openspec.reason = guard.reason;
    }
    compat.actions = allActionsFalse();
    return compat;
  }

  private async locateOpenSpec(root: string): Promise<
    | { ok: true; executable: string; realPath: string }
    | { ok: false; reason: string; path?: string }
  > {
    const found = await findExecutable('openspec', {
      configuredPath: this.settings.openspecPath === '' ? undefined : this.settings.openspecPath,
      repoRoot: root,
      homeDir: this.homeDir,
      pathEnv: this.pathEnv,
    });
    if (found.ok) return { ok: true, executable: found.value.path, realPath: found.value.realPath };
    const mapping: Record<string, string> = {
      not_found: 'openspec_not_found',
      not_absolute: 'openspec_not_absolute',
      not_executable: 'openspec_not_executable',
      inside_repo: 'openspec_inside_repo',
    };
    const result: { ok: false; reason: string; path?: string } = {
      ok: false,
      reason: mapping[found.error.kind] ?? 'openspec_not_found',
    };
    if (found.error.path !== undefined) result.path = found.error.path;
    return result;
  }

  private async executeFullRefresh(generation: number, signal: AbortSignal): Promise<void> {
    const root = this.root;
    const store = this.store;
    if (root === null || store === null) return;
    let compat = this.baseCompatibility();
    const changes = new Map<string, CachedChange>();
    let capabilities: CapabilitySummary[] = [];
    try {
      compat.hasOpenSpecDir = this.isDirectory(path.join(root, 'openspec'));
      if (compat.hasOpenSpecDir) {
        const guard = inspectGuards(root, undefined, this.platform);
        if (!guard.ok) throw new GuardStop(guard);
      }
      const located = await this.locateOpenSpec(root);
      if (!located.ok) {
        compat.openspec = {
          status: located.reason === 'openspec_not_found' ? 'missing' : 'invalid',
          reason: located.reason,
        };
        if (located.path !== undefined) compat.openspec.executablePath = located.path;
        compat.blocker = located.reason;
        compat.actions = allActionsFalse();
        throw new FatalStop();
      }
      compat.openspec = { status: 'ok', executablePath: located.executable };

      const versionResult = await this.runGuarded(root, undefined, signal, (s) =>
        getVersion(located.executable, {
          cwd: root,
          repoRoot: root,
          homeDir: this.homeDir,
          pathEnv: this.pathEnv,
          signal: s,
        }),
      );
      if (!versionResult.ok) {
        const error = versionResult.error;
        const reason =
          error.field === 'version' &&
          error.version !== undefined &&
          Number.parseInt(error.version.split('.')[0] ?? '0', 10) < 2
            ? 'openspec_too_old'
            : 'openspec_incompatible';
        compat.openspec = {
          status: 'invalid',
          reason,
          executablePath: located.executable,
          version: error.version,
          command: error.command,
          field: error.field,
        };
        compat.blocker = reason;
        compat.actions = allActionsFalse();
        throw new FatalStop();
      }
      const versionInfo: VersionInfo = versionResult.value;
      compat.openspec.status = versionInfo.major >= 3 ? 'untested' : 'ok';
      compat.openspec.version = versionInfo.version;

      if (!compat.hasOpenSpecDir) {
        compat.blocker = 'no_openspec';
        compat.openspec.reason = 'no_openspec';
        compat.templates = { ok: false, reason: 'no_openspec' };
        compat.rootSource = { ok: false, reason: 'no_openspec' };
        compat.validate = { ok: false, reason: 'no_openspec' };
        compat.apply = { ok: false, reason: 'no_openspec' };
        compat.actions = allActionsFalse();
        throw new FatalStop();
      }

      const templatesResult = await this.runGuarded(root, undefined, signal, (s) =>
        templates(located.executable, this.commandOptions(root, s, versionInfo.version)),
      );
      if (!templatesResult.ok) {
        const error = templatesResult.error;
        const reason = error.field?.endsWith('.source')
          ? 'template_not_package'
          : 'openspec_incompatible';
        compat.templates = {
          ok: false,
          reason,
          command: 'templates',
          field: error.field,
          detail: reviewFailureDetail(error),
        };
        compat.blocker = reason;
        compat.actions = allActionsFalse();
        throw new FatalStop();
      }
      compat.templates = { ok: true };

      const listResult = await this.runGuarded(root, undefined, signal, (s) =>
        list(located.executable, this.commandOptions(root, s, versionInfo.version)),
      );
      if (!listResult.ok) {
        const error = listResult.error;
        if (error.field === 'root.source') {
          compat.rootSource = { ok: false, reason: 'unsupported_root_source', field: error.field };
          compat.blocker = 'unsupported_root_source';
        } else if (error.field !== undefined) {
          this.fatalCompatibility(
            compat,
            {
              reason: 'openspec_incompatible',
              command: 'list',
              field: error.field,
              detail: reviewFailureDetail(error),
            },
            versionInfo.version,
            located.executable,
          );
        } else {
          this.fatalCompatibility(
            compat,
            {
              reason: 'openspec_command_failed',
              command: 'list',
              detail: reviewFailureDetail(error),
            },
            versionInfo.version,
            located.executable,
          );
        }
        compat.actions = allActionsFalse();
        throw new FatalStop();
      }
      const listData: ListData = listResult.value;
      compat.rootSource = { ok: true };
      compat.validate = { ok: true };
      compat.apply = { ok: true };

      const agents = this.focusedId !== null
        ? await this.fetchAgents(this.focusedId)
        : new Map<string, AgentEntry>();
      const now = this.now();
      for (const item of listData.changes) {
        const result = await this.computeChange(root, store, item.name, {
          workspaceId: this.focusedId ?? '',
          signal,
          listProgress: { completed: item.completedTasks, total: item.totalTasks },
          version: versionInfo.version,
          executable: located.executable,
        });
        if (generation !== this.generation || signal.aborted) throw new AbortedRefresh();
        if (
          result.fatal !== null &&
          !this.isDirectory(path.join(root, 'openspec', 'changes', item.name))
        ) {
          continue;
        }
        if (result.fatal !== null) {
          this.fatalCompatibility(compat, result.fatal, versionInfo.version, located.executable);
          throw new FatalStop();
        }
        if (result.validateFailure !== null && compat.validate.ok) {
          compat.validate = result.validateFailure;
        }
        if (result.applyFailure !== null && compat.apply.ok) {
          compat.apply = result.applyFailure;
        }
        changes.set(item.name, result.change);
      }
      this.observeSessionsWith(agents, changes, now);
      capabilities = await this.buildCapabilities(root, store);
      compat.blocker = null;
      this.recomputeActions(compat);
      if (generation !== this.generation) return;
      this.compatibility = compat;
      this.changes = changes;
      this.capabilities = capabilities;
      this.agents = agents;
      this.workspaceReady = true;
    } catch (error) {
      if (error instanceof AbortedRefresh) throw error;
      if (generation !== this.generation) return;
      if (error instanceof GuardStop) {
        this.guardCompatibility(compat, error.guard);
        this.compatibility = compat;
        this.changes = new Map();
        this.capabilities = [];
        return;
      }
      if (error instanceof FatalStop) {
        this.recomputeActions(compat);
        this.compatibility = compat;
        this.changes = new Map();
        this.capabilities = [];
        return;
      }
      throw error;
    }
  }

  private observeSessionsWith(
    agents: Map<string, AgentEntry>,
    changes: Map<string, CachedChange>,
    now: number,
  ): void {
    for (const change of changes.values()) {
      const session = change.session;
      if (!session) continue;
      for (const record of [session.drafter ?? null, session.implementer ?? null]) {
        if (!record) continue;
        this.busy.seed(record.terminalId, parseTime(record.sentAt ?? record.startedAt));
        const entry = agents.get(record.terminalId);
        if (entry) this.busy.observe(record.terminalId, entry.state, now);
      }
    }
  }

  private async executeTargetedRefresh(
    target: RefreshTarget,
    generation: number,
    signal: AbortSignal,
  ): Promise<void> {
    const root = this.root;
    const store = this.store;
    if (root === null || store === null) return;
    const compat = this.compatibility;
    if (
      compat.blocker !== null ||
      // A failed check may be fixed now, and only a full refresh can tell.
      !compat.validate.ok ||
      !compat.apply.ok ||
      // A deleted or archived change is not an OpenSpec failure.
      [...target.changes].some(
        (name) => !this.isDirectory(path.join(root, 'openspec', 'changes', name)),
      ) ||
      compat.openspec.executablePath === undefined ||
      compat.openspec.version === undefined
    ) {
      await this.executeFullRefresh(generation, signal);
      return;
    }
    const executable = compat.openspec.executablePath;
    const version = compat.openspec.version;
    const agents =
      this.focusedId !== null
        ? await this.fetchAgents(this.focusedId)
        : new Map<string, AgentEntry>();
    const now = this.now();
    const changed: string[] = [];
    try {
      for (const name of target.changes) {
        const existing = this.changes.get(name);
        if (!existing) {
          await this.executeFullRefresh(generation, signal);
          return;
        }
        const result = await this.computeChange(root, store, name, {
          workspaceId: this.focusedId ?? '',
          signal,
          version,
          executable,
        });
        if (generation !== this.generation || signal.aborted) throw new AbortedRefresh();
        if (result.fatal !== null) {
          this.fatalCompatibility(compat, result.fatal, version, executable);
          this.recomputeActions(compat);
          this.changes = new Map();
          this.capabilities = [];
          return;
        }
        if (result.validateFailure !== null) {
          compat.validate = result.validateFailure;
        }
        if (result.applyFailure !== null) {
          compat.apply = result.applyFailure;
        }
        this.changes.set(name, result.change);
        changed.push(name);
      }
      this.observeSessionsWith(agents, this.changes, now);
      this.agents = agents;
      if (
        target.capabilities.size > 0 ||
        target.changes.size > 0 ||
        compat.blocker === null
      ) {
        this.capabilities = await this.buildCapabilities(root, store);
      }
      this.recomputeActions(compat);
    } catch (error) {
      if (error instanceof AbortedRefresh) throw error;
      if (error instanceof GuardStop) {
        this.guardCompatibility(compat, error.guard);
        this.changes = new Map();
        this.capabilities = [];
        return;
      }
      throw error;
    }
  }

  private computeSummary(
    change: CachedChange,
    agents: Map<string, AgentEntry>,
    now: number,
  ): ChangeSummaryView {
    const session = change.session;
    const drafter = session?.drafter ?? null;
    const implementer = session?.implementer ?? null;
    const stateOf = (record: SessionRecord['drafter']): string | null => {
      if (!record) return null;
      const entry = agents.get(record.terminalId);
      if (this.busy.isBusy(record.terminalId, entry?.state, now)) {
        return BUSY_STATES.has(entry?.state ?? '') ? entry!.state : 'working';
      }
      return entry?.state ?? null;
    };
    const drafterState = stateOf(drafter);
    const implementerState = stateOf(implementer);
    const planHash = change.plan.planHash;
    const roundRunning = change.rounds.some((round) => round.status === 'running');
    const hasFinishedRound = change.rounds.some(
      (round) => round.planHash === planHash && round.status === 'finished',
    );
    let resumableRoundId: string | null = null;
    for (const round of change.rounds) {
      if (
        round.planHash === planHash &&
        (round.status === 'incomplete' || round.status === 'interrupted')
      ) {
        resumableRoundId = round.id;
        break;
      }
    }
    const approvalCurrent =
      change.approval !== null && change.approval.planHash === planHash;
    const result = computeStage({
      artifacts: change.artifacts,
      roundRunning,
      hasFinishedRound,
      resumableRoundId,
      pendingFindings: change.findings.pending,
      acceptedFindings: change.findings.accepted,
      approvalCurrent,
      automaticBlockers: change.findings.autoBlockers,
      tasks: change.tasks,
      agents: { drafter: drafterState, implementer: implementerState },
    });
    const drafterBusy = BUSY_STATES.has(drafterState ?? '');
    const implementerBusy = BUSY_STATES.has(implementerState ?? '');
    let terminalId: string | null = null;
    if (result.action === 'focus_terminal') {
      if (drafterBusy && drafter) terminalId = drafter.terminalId;
      else if (implementerBusy && implementer) terminalId = implementer.terminalId;
    }
    return {
      name: change.name,
      stage: result.stage,
      progress: { completed: change.tasks.completed, total: change.tasks.total },
      pending: change.findings.pending,
      action: result.action,
      warnings: result.warnings,
      terminalId,
      registryDamaged: change.registryDamaged,
    };
  }

  private currentSummaries(): ChangeSummaryView[] {
    const now = this.now();
    const summaries: ChangeSummaryView[] = [];
    for (const change of this.changes.values()) {
      // A refresh already under way can bring back a change that was just archived or deleted.
      if (
        this.root !== null &&
        !this.isDirectory(path.join(this.root, 'openspec', 'changes', change.name))
      ) {
        continue;
      }
      summaries.push(this.computeSummary(change, this.agents, now));
    }
    summaries.sort((left, right) => left.name.localeCompare(right.name));
    return summaries;
  }

  private statusBarCount(): number {
    let count = 0;
    for (const summary of this.currentSummaries()) {
      if (countsInStatusBar(summary.stage)) count += 1;
    }
    return count;
  }

  private async updateStatusBar(): Promise<void> {
    const count = this.focusedId === null ? 0 : this.statusBarCount();
    if (
      this.lastStatusBar !== null &&
      this.lastStatusBar.count === count &&
      this.lastStatusBar.locale === this.locale
    ) {
      return;
    }
    this.lastStatusBar = { count, locale: this.locale };
    const presentation = statusBarPresentation(count, this.locale);
    try {
      await this.bridge.call('statusBar.update', {
        id: STATUS_BAR_ID,
        visible: presentation.visible,
        text: presentation.text,
        tooltip: presentation.tooltip,
        tone: count === 0 ? 'neutral' : 'warning',
      });
    } catch (error) {
      this.bridge.log(`statusBar.update failed: ${String(error)}`);
    }
  }

  async projectGet(input: ProjectGetInput): Promise<Response<ProjectGetResponse>> {
    void input;
    await this.start();
    await this.ensureContext();
    if (this.focusedId !== null) {
      await this.enqueueWorkspace(this.focusedId);
    }
    await this.refreshCapabilityOutdated();
    const profiles: ProfilesState = this.sessions.profilesState();
    return {
      workspaceId: this.focusedId,
      locale: this.locale,
      compatibility: { ...this.compatibility, workspace: this.compatibility.workspace ? { ...this.compatibility.workspace } : null },
      reviewers: this.getReviewers(),
      profiles,
      changes: this.currentSummaries(),
      capabilities: this.capabilities.map((item) => ({
        name: item.name,
        comparison: item.comparison ? { ...item.comparison } : null,
      })),
    };
  }

  private async refreshCapabilityOutdated(): Promise<void> {
    const store = this.store;
    if (store === null) return;
    if (!this.capabilities.some((item) => item.comparison !== null)) return;
    const records = new Map<string, DriftRecord>();
    for (const item of this.capabilities) {
      if (item.comparison === null) continue;
      try {
        const read = await store.readCapabilityDrift(item.name);
        if (read.warning !== null) this.bridge.log(read.warning);
        if (read.value !== null) records.set(item.name, read.value);
      } catch (error) {
        this.bridge.log(`capability drift read failed: ${String(error)}`);
      }
    }
    if (records.size === 0) return;
    const probe = await createDriftOutdatedProbe(store);
    for (const item of this.capabilities) {
      if (item.comparison === null) continue;
      const record = records.get(item.name);
      if (!record) {
        item.comparison.outdated = true;
        continue;
      }
      item.comparison.outdated = await probe.isCapabilityOutdated(record, item.name);
    }
  }

  async changeGet(input: ChangeGetInput): Promise<Response<ChangeGetResponse>> {
    await this.start();
    const name = input.change;
    if (typeof name !== 'string' || !SAFE_CHANGE.test(name)) {
      return failure('invalid_params', 'invalid_change_name');
    }
    if (this.focusedId === null) return failure('unavailable', 'no_workspace');
    await this.enqueueWorkspace(this.focusedId);
    const root = this.root;
    const store = this.store;
    if (root === null || store === null) {
      return failureForReason(this.compatibility.blocker ?? 'no_workspace');
    }
    if (this.compatibility.blocker !== null) {
      return failureForReason(this.compatibility.blocker);
    }
    const changeDir = path.join(root, 'openspec', 'changes', name);
    if (!this.isDirectory(changeDir)) {
      return failure('conflict', 'change_not_found');
    }
    const executable = this.compatibility.openspec.executablePath;
    const version = this.compatibility.openspec.version;
    if (executable === undefined) {
      return failure('unavailable', this.compatibility.blocker ?? 'openspec_not_found');
    }
    const agents = await this.fetchAgents(this.focusedId);
    const now = this.now();
    const signal = new AbortController().signal;
    let result: ComputeResult;
    try {
      result = await this.computeChange(root, store, name, {
        workspaceId: this.focusedId,
        signal,
        version,
        executable,
      });
    } catch (error) {
      if (error instanceof GuardStop) {
        this.guardCompatibility(this.compatibility, error.guard);
        this.changes = new Map();
        this.capabilities = [];
        await this.updateStatusBar();
        this.emitNotice({ project: true, changes: [], capabilities: [] });
        return failureForReason(error.guard.reason);
      }
      throw error;
    }
    if (result.fatal !== null) {
      this.fatalCompatibility(this.compatibility, result.fatal, version, executable);
      this.recomputeActions(this.compatibility);
      this.changes = new Map();
      this.capabilities = [];
      await this.updateStatusBar();
      this.emitNotice({ project: true, changes: [], capabilities: [] });
      return failureForReason(result.fatal.reason);
    }
    if (result.validateFailure !== null) {
      this.compatibility.validate = result.validateFailure;
      this.recomputeActions(this.compatibility);
    }
    if (result.applyFailure !== null) {
      this.compatibility.apply = result.applyFailure;
      this.recomputeActions(this.compatibility);
    }
    this.changes.set(name, result.change);
    this.agents = agents;
    this.observeSessionsWith(agents, this.changes, now);
    const change = result.change;
    const summary = this.computeSummary(change, agents, now);
    const pendingKeys = new Set(
      change.findings.findings
        .filter((item) => item.status === 'pending')
        .map((item) => item.finding.key),
    );
    const rounds: RoundSummaryView[] = change.rounds.map((round) => ({
      id: round.id,
      mode: round.mode,
      status: round.status,
      planHash: round.planHash,
      startedAt: round.startedAt,
      finishedAt: round.finishedAt,
      reviewerCount: round.reviewers.length,
      reviewersFinished: round.reviewers.filter((item) => item.status === 'finished').length,
      findingCount: round.findings.length,
      pending: round.findings.filter((item) => pendingKeys.has(item.key)).length,
      current: round.planHash === change.plan.planHash,
      clean: isCleanRound(round, change.decisions),
    }));
    const findings: FindingView[] = change.findings.findings.map((item) => ({
      ...item,
      dismissable: canDismissFinding(item.finding),
    }));
    const fixProfile = resolveProfile('fix', this.sessions.getSavedProfiles());
    const drafter = change.session?.drafter ?? null;
    const drafterEntry = drafter ? agents.get(drafter.terminalId) : undefined;
    const reusesDrafter =
      drafter !== null &&
      drafterEntry !== undefined &&
      drafterEntry.state === 'done' &&
      !this.busy.isBusy(drafter.terminalId, drafterEntry.state, now) &&
      sameProfile(drafter, fixProfile);
    return {
      change: name,
      planHash: change.plan.planHash,
      summary,
      files: change.files,
      rounds,
      lastRound: change.lastRound,
      findings,
      convergence: change.convergence,
      approval: change.approval,
      changedFiles: change.changedFiles,
      drift: change.drift,
      jobs: change.jobs,
      reusesDrafter,
      // A later job replaces an earlier failed one.
      failures: (this.failures.get(name) ?? []).filter(
        (item) => !change.jobs.some((job) => Date.parse(job.at) > item.at),
      ),
    };
  }

  async projectInit(input: ProjectInitInput): Promise<Response<ProjectInitResponse>> {
    void input;
    await this.start();
    await this.ensureContext();
    if (this.focusedId === null) return failure('unavailable', 'no_workspace');
    await this.enqueueWorkspace(this.focusedId);
    if (this.compatibility.workspaceReason !== null) {
      return failure('unavailable', this.compatibility.workspaceReason);
    }
    if (this.row === null) return failure('unavailable', 'no_workspace');
    if (!this.compatibility.git.ok) return failure('unavailable', 'not_git_repository');
    if (this.compatibility.hasOpenSpecDir) {
      return failure('conflict', 'already_initialized');
    }
    if (this.compatibility.blocker !== null && this.compatibility.blocker !== 'no_openspec') {
      return failureForReason(this.compatibility.blocker);
    }
    const executable = this.compatibility.openspec.executablePath;
    if (executable === undefined) {
      return failureForReason(this.compatibility.blocker ?? 'openspec_not_found');
    }
    const command = `${shellQuote(executable)} init`;
    let result: unknown;
    try {
      result = await this.bridge.call('terminal.create', {
        workspaceId: this.focusedId,
        title: 'openspec init',
        command,
      });
    } catch (error) {
      this.bridge.log(`terminal.create failed: ${String(error)}`);
      return failure('action_failed', 'terminal_create_failed');
    }
    if (!isObject(result) || typeof result.terminalId !== 'string' || result.terminalId === '') {
      return failure('action_failed', 'terminal_create_failed');
    }
    return { terminalId: result.terminalId };
  }

  async verifyPlanHash(change: string, planHash: string): Promise<RequestFailure | null> {
    await this.start();
    await this.ensureContext();
    if (this.focusedId === null) return failure('unavailable', 'no_workspace');
    await this.enqueueWorkspace(this.focusedId);
    if (this.root === null) return failure('unavailable', 'no_workspace');
    if (typeof change !== 'string' || !SAFE_CHANGE.test(change)) {
      return failure('invalid_params', 'invalid_change_name');
    }
    if (typeof planHash !== 'string' || planHash.length === 0) {
      return failure('invalid_params', 'invalid_params');
    }
    const changeDir = path.join(this.root, 'openspec', 'changes', change);
    if (!this.isDirectory(changeDir)) {
      return failure('conflict', 'change_not_found');
    }
    const current = computePlan(changeDir).planHash;
    if (current !== planHash) return failure('conflict', 'plan_changed');
    return null;
  }

  /** Schedules a refresh and notice after an action changed registry state or files. */
  refreshChange(change: string | null): void {
    if (this.disposed || this.focusedId === null || this.root === null) return;
    if (
      change === null ||
      !this.isDirectory(path.join(this.root, 'openspec', 'changes', change))
    ) {
      this.enqueueRefresh({ full: true, changes: new Set(), capabilities: new Set() });
      return;
    }
    this.enqueueRefresh({
      full: false,
      changes: new Set([change]),
      capabilities: new Set(),
    });
  }

  async ensureWorkspaceReady(): Promise<void> {
    await this.start();
    await this.ensureContext();
    if (this.focusedId !== null) {
      await this.enqueueWorkspace(this.focusedId);
    }
  }

  workspacePath(): string | null {
    if (this.root !== null) return this.root;
    if (this.row !== null) return path.resolve(this.row.path);
    return null;
  }

  workspaceState(): { workspaceId: string; root: string; store: Store } | null {
    if (this.focusedId === null || this.root === null || this.store === null) return null;
    return { workspaceId: this.focusedId, root: this.root, store: this.store };
  }

  compatibilityState(): ProjectCompatibility {
    return {
      ...this.compatibility,
      actions: { ...this.compatibility.actions },
      openspec: { ...this.compatibility.openspec },
      templates: { ...this.compatibility.templates },
      guards: { ...this.compatibility.guards },
      rootSource: { ...this.compatibility.rootSource },
      validate: { ...this.compatibility.validate },
      apply: { ...this.compatibility.apply },
      git: { ...this.compatibility.git },
    };
  }

  cachedChangeArtifacts(change: string): Record<string, string> | null {
    const entry = this.changes.get(change);
    if (!entry) return null;
    return { ...entry.artifacts };
  }

  async refreshProgress(
    workspaceId: string,
    target: { changes?: readonly string[]; capabilities?: readonly string[] },
    options: { announce?: boolean } = {},
  ): Promise<void> {
    const run = this.progressChain
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed) return;
        if (this.focusedId !== workspaceId) return;
        const root = this.root;
        const store = this.store;
        if (root === null || store === null) return;
        const compat = this.compatibility;
        if (compat.blocker !== null) return;
        const executable = compat.openspec.executablePath;
        const version = compat.openspec.version;
        if (executable === undefined || version === undefined) return;
        const generation = this.generation;
        const signal = this.abortController?.signal ?? new AbortController().signal;
        const changes = [...(target.changes ?? [])];
        const capabilities = [...(target.capabilities ?? [])];
        let changed = false;
        for (const name of changes) {
          if (!this.isDirectory(path.join(root, 'openspec', 'changes', name))) continue;
          try {
            const result = await this.computeChange(root, store, name, {
              workspaceId,
              signal,
              version,
              executable,
            });
            if (
              this.disposed ||
              this.focusedId !== workspaceId ||
              generation !== this.generation ||
              signal.aborted
            ) {
              return;
            }
            if (result.fatal !== null) continue;
            if (result.validateFailure !== null) compat.validate = result.validateFailure;
            if (result.applyFailure !== null) compat.apply = result.applyFailure;
            this.changes.set(name, result.change);
            changed = true;
          } catch (error) {
            if (
              error instanceof AbortedRefresh ||
              error instanceof GuardStop ||
              error instanceof FatalStop
            ) {
              continue;
            }
            this.bridge.log(`progress change refresh failed: ${String(error)}`);
          }
        }
        if (capabilities.length > 0) {
          try {
            const nextCapabilities = await this.buildCapabilities(root, store);
            if (
              this.disposed ||
              this.focusedId !== workspaceId ||
              generation !== this.generation ||
              signal.aborted
            ) {
              return;
            }
            this.capabilities = nextCapabilities;
            changed = true;
          } catch (error) {
            this.bridge.log(`progress capability refresh failed: ${String(error)}`);
          }
        }
        if (!changed) return;
        this.recomputeActions(compat);
        await this.updateStatusBar();
        if (options.announce !== false) {
          this.emitNotice({ project: true, changes, capabilities });
        }
      })
      .catch((error) => {
        this.bridge.log(`progress refresh failed: ${String(error)}`);
      });
    this.progressChain = run;
    await run;
  }

  async prepareChangeJob(
    workspaceId: string | undefined,
    change: string | undefined,
    requireTemplates: boolean,
  ): Promise<
    | { ok: true; context: ChangeJobContext }
    | { ok: false; response: RequestFailure }
  > {
    await this.start();
    await this.ensureContext();
    if (this.focusedId === null) {
      return { ok: false, response: failure('unavailable', 'no_workspace') };
    }
    if ((workspaceId ?? null) !== this.focusedId) {
      return { ok: false, response: failure('conflict', 'workspace_changed') };
    }
    await this.enqueueWorkspace(this.focusedId);
    if (this.compatibility.blocker !== null) {
      return {
        ok: false,
        response: failureForReason(this.compatibility.blocker),
      };
    }
    const root = this.root;
    const store = this.store;
    if (root === null || store === null) {
      return { ok: false, response: failure('unavailable', 'no_workspace') };
    }
    const executable = this.compatibility.openspec.executablePath;
    if (executable === undefined) {
      return { ok: false, response: failure('unavailable', 'openspec_not_found') };
    }
    const guard = inspectGuards(root, change, this.platform);
    if (!guard.ok) {
      this.guardCompatibility(this.compatibility, guard);
      await this.updateStatusBar();
      this.emitNotice({ project: true, changes: [], capabilities: [] });
      return { ok: false, response: failureForReason(guard.reason) };
    }
    if (requireTemplates) {
      try {
        const templatesResult = await this.runGuarded(
          root,
          undefined,
          new AbortController().signal,
          (signal) => templates(executable, this.commandOptions(root, signal, this.compatibility.openspec.version)),
        );
        if (!templatesResult.ok) {
          const error = templatesResult.error;
          const reason = error.field?.endsWith('.source')
            ? 'template_not_package'
            : 'openspec_incompatible';
          this.compatibility.templates = {
            ok: false,
            reason,
            command: 'templates',
            field: error.field,
            detail: reviewFailureDetail(error),
          };
          this.compatibility.blocker = reason;
          this.recomputeActions(this.compatibility);
          await this.updateStatusBar();
          this.emitNotice({ project: true, changes: [], capabilities: [] });
          return { ok: false, response: failureForReason(reason) };
        }
        this.compatibility.templates = { ok: true };
      } catch (error) {
        if (error instanceof GuardStop) {
          this.guardCompatibility(this.compatibility, error.guard);
          await this.updateStatusBar();
          this.emitNotice({ project: true, changes: [], capabilities: [] });
          return { ok: false, response: failureForReason(error.guard.reason) };
        }
        throw error;
      }
    }
    return {
      ok: true,
      context: {
        workspaceId: this.focusedId,
        root,
        store,
        openspecPath: executable,
        egmPath: path.join(this.pluginRoot, 'vendor', 'egm'),
      },
    };
  }

  async fileOpen(input: FileOpenInput): Promise<Response<ProcOk>> {
    await this.start();
    await this.ensureContext();
    if (this.focusedId === null) return failure('unavailable', 'no_workspace');
    await this.enqueueWorkspace(this.focusedId);
    if (this.compatibility.workspaceReason !== null) {
      return failure('unavailable', this.compatibility.workspaceReason);
    }
    const root = this.root ?? this.row?.path ?? null;
    if (root === null) return failure('unavailable', 'no_workspace');
    if (typeof input.path !== 'string' || input.path.trim() === '') {
      return failure('invalid_params', 'path_invalid');
    }
    const rootResolved = path.resolve(root);
    const candidate = path.isAbsolute(input.path)
      ? path.resolve(input.path)
      : path.resolve(rootResolved, input.path);
    const relative = path.relative(rootResolved, candidate);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return failure('invalid_params', 'path_outside_workspace');
    }
    try {
      if (existsSync(candidate)) {
        const [rootReal, candidateReal] = await Promise.all([
          realpath(rootResolved),
          realpath(candidate),
        ]);
        const realRelative = path.relative(rootReal, candidateReal);
        if (
          realRelative === '..' ||
          realRelative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(realRelative)
        ) {
          return failure('invalid_params', 'path_outside_workspace');
        }
      }
    } catch {
      // If the path cannot be resolved, the lexical check stands.
    }
    const relPosix = relative.split(path.sep).join('/');
    let result: unknown;
    try {
      result = await this.bridge.call('editor.open', {
        workspaceId: this.focusedId,
        path: relPosix,
      });
    } catch (error) {
      this.bridge.log(`editor.open failed: ${String(error)}`);
      return failure('action_failed', 'path_invalid');
    }
    if (!isObject(result) || result.opened !== true) {
      return failure('action_failed', 'file_open_failed');
    }
    return { ok: true };
  }

  async terminalFocus(input: TerminalFocusInput): Promise<Response<ProcOk>> {
    await this.start();
    if (typeof input.terminalId !== 'string' || input.terminalId.trim() === '') {
      return failure('invalid_params', 'invalid_params');
    }
    let result: unknown;
    try {
      result = await this.bridge.call('terminal.focus', { terminalId: input.terminalId });
    } catch (error) {
      this.bridge.log(`terminal.focus failed: ${String(error)}`);
      return failure('action_failed', 'focus_failed');
    }
    if (!isObject(result) || result.focused !== true) {
      return failure('action_failed', 'focus_failed');
    }
    return { ok: true };
  }

  async setLocale(input: LocaleSetInput): Promise<Response<LocaleSetResponse>> {
    await this.start();
    if (typeof input.locale !== 'string' || input.locale.trim() === '') {
      return failure('invalid_params', 'invalid_params');
    }
    const resolved = resolveLocale(input.locale);
    await this.bridge.storageSet(STORAGE_LOCALE, input.locale);
    if (resolved !== this.locale) {
      this.locale = resolved;
      await this.updateStatusBar();
    }
    return { ok: true, locale: resolved };
  }

  async handleAgentStatusChanged(payload: unknown): Promise<void> {
    if (!isObject(payload)) return;
    const terminalId = typeof payload.terminalId === 'string' ? payload.terminalId : null;
    const main = isObject(payload.mainAgent) ? payload.mainAgent : null;
    const state =
      main && typeof main.state === 'string'
        ? main.state
        : typeof payload.state === 'string'
          ? payload.state
          : '';
    const at = typeof payload.receivedAt === 'number' ? payload.receivedAt : this.now();
    if (terminalId && state !== '') {
      this.busy.observe(terminalId, state, at);
    }
    const workspaceListId =
      typeof payload.workspaceListId === 'string' ? payload.workspaceListId : null;
    const relevantWorkspace =
      workspaceListId !== null && workspaceListId === this.focusedId;
    const affected = new Set<string>();
    if (terminalId) {
      for (const [name, change] of this.changes) {
        const session = change.session;
        if (!session) continue;
        if (
          session.drafter?.terminalId === terminalId ||
          session.implementer?.terminalId === terminalId
        ) {
          affected.add(name);
        }
      }
    }
    if (!relevantWorkspace && affected.size === 0) return;

    if (terminalId && main && main.outcome === 'failure') {
      for (const name of affected) {
        const change = this.changes.get(name);
        const session = change?.session;
        if (!change || !session) continue;
        const phase: 'draft' | 'fix' | 'implement' =
          session.implementer?.terminalId === terminalId
            ? 'implement'
            : session.jobs.length > 0
              ? (session.jobs[session.jobs.length - 1]?.phase ?? 'draft')
              : 'draft';
        const list = this.failures.get(name) ?? [];
        if (
          !list.some(
            (item) =>
              item.terminalId === terminalId &&
              item.outcome === String(main.outcome) &&
              item.at === at,
          )
        ) {
          list.push({ phase, terminalId, outcome: String(main.outcome), at });
          if (list.length > 20) list.splice(0, list.length - 20);
          this.failures.set(name, list);
        }
      }
    }
    if (this.focusedId !== null) {
      const agents = await this.fetchAgents(this.focusedId);
      this.agents = agents;
      this.observeSessionsWith(agents, this.changes, at);
    }
    if (affected.size > 0) {
      await this.updateStatusBar();
      this.emitNotice({ project: true, changes: [...affected], capabilities: [] });
    }
  }

  private isDirectory(target: string): boolean {
    try {
      return statSync(target).isDirectory();
    } catch {
      return false;
    }
  }
}

type DriftViewLocal = ChangeDriftView['capabilities'][string];
