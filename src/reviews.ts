import { createHash } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostBridge } from './bridge.ts';
import { runChecks } from './core/checks.ts';
import { inspectGuards } from './core/guards.ts';
import { recoverDriftRecord } from './core/drift.ts';
import { runIsolationTest } from './core/reviewers/isolation.ts';
import type { IsolationKeyValueStorage } from './core/reviewers/isolation.ts';
import { buildClaudeEnv, claudeAdapter } from './core/reviewers/claude.ts';
import type { LiveProcessEntry, LiveProcessRegistry, LiveRecordRef } from './core/live-processes.ts';
import {
  findExecutable,
  instructionsApply,
  status as openspecStatus,
  validate as openspecValidate,
} from './core/openspec.ts';
import type { CommandResult } from './core/contracts.ts';
import { computePlan } from './core/plan.ts';
import { resolveProfile, validateProfile } from './core/profiles.ts';
import type { AgentModelsResult, Catalogue, Phase as ProfilePhase, StoredProfile } from './core/profiles.ts';
import { run } from './core/process.ts';
import { resumeRound, startRound } from './core/round.ts';
import type { ResumeRoundOptions, RoundHandle, StartRoundOptions } from './core/round.ts';
import { currentFindings } from './core/findings.ts';
import { Store } from './core/store.ts';
import type {
  ApprovalRecord,
  FindingRecord,
  ReviewerStatus,
  RoundRecord,
} from './core/store.ts';
import type {
  ProfileSelection,
  ProjectCompatibility,
  ProcOk,
  RequestFailure,
  Response,
  ReviewRoundInput,
  ReviewStartInput,
  ReviewStartResponse,
  ReviewerCheckStatus,
  ReviewerCli,
  ReviewerCliState,
} from './protocol.ts';
import type { ProjectService } from './project.ts';
import type { AgentEntry, ChangeJobContext, SessionsService } from './sessions.ts';

const SETTING_KEYS: Record<ReviewerCli, string> = {
  claude: 'claudePath',
  codex: 'codexPath',
};
const STORAGE_REVIEWERS = 'reviewerChecks';
const SAFE_CHANGE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_ROUND = /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/;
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
  'workspace_unavailable',
]);
const VERSION_RE = /(?:^|[^0-9])v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/;
const PROGRESS_GROUP_MS = 180;
const DEACTIVATE_WAIT_MS = 1600;

function changeLockKey(root: string, change: string): string {
  return `${path.resolve(root)}\0${change}`;
}

// Active comparisons are visible to repository repair (D5) without coupling modules.
const activeComparisons = new Set<string>();

export function comparisonKey(
  repoDir: string,
  change: string | null | undefined,
  capability: string,
): string {
  return `${path.resolve(repoDir)}\0${change ?? ''}\0${capability}`;
}

/** Marks a change comparison that is starting, before its capabilities are known. */
export const ALL_CAPABILITIES = '*';

export function markComparisonActive(key: string): void {
  activeComparisons.add(key);
}

export function unmarkComparisonActive(key: string): void {
  activeComparisons.delete(key);
}

export function isComparisonActive(key: string): boolean {
  return activeComparisons.has(key);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  return failure(SERVER_ERROR_BY_REASON.has(reason) ? 'unavailable' : 'conflict', reason);
}

function parseTime(value: string | null | undefined): number {
  if (typeof value !== 'string' || value.length === 0) return 0;
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

async function waitBounded(promises: readonly Promise<unknown>[], ms: number): Promise<void> {
  if (promises.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(promises).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function defaultPluginRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * Identifies the code that confines and tests reviewers. A stored pass only counts for the
 * code that earned it, so a plugin update that changes the arguments forces a new test.
 */
let confinementPromise: Promise<string> | null = null;
function confinementId(): Promise<string> {
  confinementPromise ??= (async () => {
    const hash = createHash('sha256');
    for (const name of ['claude.ts', 'isolation.ts', 'types.ts']) {
      hash.update(await readFile(new URL(`./core/reviewers/${name}`, import.meta.url)));
      hash.update('\0');
    }
    return hash.digest('hex').slice(0, 16);
  })();
  return confinementPromise;
}

interface StoredCheck {
  status: ReviewerCheckStatus;
  failedCheck: string | null;
  version: string | null;
  realPath: string | null;
  confinement?: string;
  detail?: string;
}

interface CheckSnapshot extends StoredCheck {
  executablePath: string | null;
}

type LocatedCli =
  | { ok: true; executable: string; realPath: string; version: string }
  | { ok: false; failedCheck: string; detail: string };

export type AdmissionResult =
  | { ok: true; path: string; version: string; realPath: string }
  | { ok: false; failure: RequestFailure };

function normalizeStoredCheck(value: unknown): StoredCheck {
  if (!isObject(value)) {
    return {
      status: 'not_checked',
      failedCheck: null,
      version: null,
      realPath: null,
    };
  }
  const status: ReviewerCheckStatus =
    value.status === 'passed' ||
    value.status === 'failed' ||
    value.status === 'inconclusive' ||
    value.status === 'unavailable' ||
    value.status === 'not_checked'
      ? value.status
      : 'not_checked';
  const check: StoredCheck = {
    status,
    failedCheck: typeof value.failedCheck === 'string' ? value.failedCheck : null,
    version: typeof value.version === 'string' ? value.version : null,
    realPath: typeof value.realPath === 'string' ? value.realPath : null,
  };
  if (typeof value.detail === 'string') check.detail = value.detail;
  if (typeof value.confinement === 'string') check.confinement = value.confinement;
  return check;
}

function reviewerStateFromCheck(cli: ReviewerCli, check: StoredCheck): ReviewerCliState {
  const status = cli === 'codex' && check.status === 'passed' ? 'not_checked' : check.status;
  return {
    cli,
    status,
    failedCheck: check.failedCheck,
    version: check.version,
    admitted: cli === 'claude' && status === 'passed',
  };
}

function resetRunningReviewer(record: RoundRecord['reviewers'][number]): void {
  record.status = 'pending' as ReviewerStatus;
  record.error = null;
  record.usage = null;
  record.summary = null;
  delete record.whatThisProposes;
  delete record.howTheSystemWorks;
}

export function markRoundInterrupted(round: RoundRecord, at: string): RoundRecord {
  const next = structuredClone(round);
  next.status = 'interrupted';
  next.finishedAt = at;
  for (const reviewer of next.reviewers) {
    if (reviewer.status === 'running') resetRunningReviewer(reviewer);
  }
  return next;
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right);
}

export class ProgressReporter {
  private readonly project: ProjectService;
  private readonly bridge: HostBridge;
  private readonly delayMs: number;
  private readonly pending = new Map<
    string,
    { changes: Set<string>; capabilities: Set<string> }
  >();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly chains = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(options: { project: ProjectService; bridge: HostBridge; delayMs?: number }) {
    this.project = options.project;
    this.bridge = options.bridge;
    this.delayMs = options.delayMs ?? PROGRESS_GROUP_MS;
  }

  schedule(
    workspaceId: string,
    target: { changes?: readonly string[]; capabilities?: readonly string[] },
  ): void {
    if (this.disposed) return;
    const entry =
      this.pending.get(workspaceId) ??
      { changes: new Set<string>(), capabilities: new Set<string>() };
    for (const name of target.changes ?? []) entry.changes.add(name);
    for (const name of target.capabilities ?? []) entry.capabilities.add(name);
    this.pending.set(workspaceId, entry);
    if (this.timers.has(workspaceId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(workspaceId);
      const current = this.pending.get(workspaceId);
      if (!current) return;
      this.pending.delete(workspaceId);
      this.enqueue(workspaceId, current);
    }, this.delayMs);
    timer.unref?.();
    this.timers.set(workspaceId, timer);
  }

  async flushNow(
    workspaceId: string,
    target: { changes?: readonly string[]; capabilities?: readonly string[] } = {},
  ): Promise<void> {
    if (this.disposed) return;
    const timer = this.timers.get(workspaceId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(workspaceId);
    }
    const entry =
      this.pending.get(workspaceId) ??
      { changes: new Set<string>(), capabilities: new Set<string>() };
    this.pending.delete(workspaceId);
    for (const name of target.changes ?? []) entry.changes.add(name);
    for (const name of target.capabilities ?? []) entry.capabilities.add(name);
    if (entry.changes.size === 0 && entry.capabilities.size === 0) return;
    await this.enqueue(workspaceId, entry);
  }

  private enqueue(
    workspaceId: string,
    entry: { changes: Set<string>; capabilities: Set<string> },
  ): Promise<void> {
    const previous = this.chains.get(workspaceId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed) return;
        try {
          await this.project.refreshProgress(
            workspaceId,
            {
              changes: [...entry.changes],
              capabilities: [...entry.capabilities],
            },
            { announce: true },
          );
        } catch (error) {
          this.bridge.log(`progress refresh failed: ${String(error)}`);
        }
      });
    this.chains.set(workspaceId, next);
    void next
      .finally(() => {
        if (this.chains.get(workspaceId) === next) this.chains.delete(workspaceId);
      })
      .catch(() => undefined);
    return next;
  }

  async drain(): Promise<void> {
    const chains = [...this.chains.values()];
    await waitBounded(chains, DEACTIVATE_WAIT_MS);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
  }
}

interface RoundJob {
  workspaceId: string;
  root: string;
  store: Store;
  change: string;
  roundId: string;
  handle: RoundHandle;
  finished: Promise<unknown>;
}

export interface ReviewServiceOptions {
  bridge: HostBridge;
  project: ProjectService;
  sessions: SessionsService;
  liveProcesses: LiveProcessRegistry;
  pluginRoot?: string;
  tempRoot?: string;
  now?: () => number;
  homeDir?: string;
  pathEnv?: string;
  progressDelayMs?: number;
  isolationTimeoutMs?: number;
}

export class ReviewService {
  private readonly bridge: HostBridge;
  private readonly project: ProjectService;
  private readonly sessions: SessionsService;
  private readonly liveProcesses: LiveProcessRegistry;
  private readonly pluginRoot: string;
  private readonly tempRoot: string | undefined;
  private readonly now: () => number;
  private readonly homeDir: string | undefined;
  private readonly pathEnv: string | undefined;
  private readonly isolationTimeoutMs: number | undefined;
  private readonly reporter: ProgressReporter;
  private readonly runningChecks = new Map<ReviewerCli, Promise<CheckSnapshot>>();
  private readonly rerunChecks = new Set<ReviewerCli>();
  private readonly isolationRuns = new Set<{ controller: AbortController; promise: Promise<unknown> }>();
  private readonly jobs = new Map<string, RoundJob>();
  private readonly startingChanges = new Set<string>();
  private disposed = false;
  private recovered: Promise<void> | null = null;

  constructor(options: ReviewServiceOptions) {
    this.bridge = options.bridge;
    this.project = options.project;
    this.sessions = options.sessions;
    this.liveProcesses = options.liveProcesses;
    this.pluginRoot = options.pluginRoot ?? defaultPluginRoot();
    this.tempRoot = options.tempRoot;
    this.now = options.now ?? (() => Date.now());
    this.homeDir = options.homeDir;
    this.pathEnv = options.pathEnv;
    this.isolationTimeoutMs = options.isolationTimeoutMs;
    this.reporter = new ProgressReporter({
      project: this.project,
      bridge: this.bridge,
      delayMs: options.progressDelayMs,
    });
  }

  private log(message: string): void {
    this.bridge.log(message);
  }

  private isolationStorage(): IsolationKeyValueStorage {
    return {
      get: async (key: string): Promise<string | null> => {
        try {
          const value = await this.bridge.storageGet(`${key}:${await confinementId()}`);
          if (typeof value === 'string') return value;
          if (value === null || value === undefined) return null;
          return JSON.stringify(value);
        } catch {
          return null;
        }
      },
      set: async (key: string, value: string): Promise<void> => {
        await this.bridge.storageSet(`${key}:${await confinementId()}`, value);
      },
    };
  }

  private async readStoredChecks(): Promise<Record<string, StoredCheck>> {
    let raw: unknown = null;
    try {
      raw = await this.bridge.storageGet(STORAGE_REVIEWERS);
    } catch (error) {
      this.log(`reviewerChecks read failed: ${String(error)}`);
      return {};
    }
    const result: Record<string, StoredCheck> = {};
    if (isObject(raw)) {
      for (const cli of ['claude', 'codex'] as const) {
        if (raw[cli] === undefined) continue;
        const check = normalizeStoredCheck(raw[cli]);
        if (check.status === 'passed' && check.confinement !== (await confinementId())) {
          check.status = 'not_checked';
        }
        result[cli] = check;
      }
    }
    return result;
  }

  private async writeCheckState(cli: ReviewerCli, check: StoredCheck): Promise<void> {
    let raw: unknown = null;
    try {
      raw = await this.bridge.storageGet(STORAGE_REVIEWERS);
    } catch {
      raw = null;
    }
    const next: Record<string, unknown> = isObject(raw) ? { ...raw } : {};
    const entry: Record<string, unknown> = {
      status: check.status,
      failedCheck: check.failedCheck,
      version: check.version,
      realPath: check.realPath,
      confinement: await confinementId(),
    };
    if (check.detail !== undefined) entry.detail = check.detail;
    next[cli] = entry;
    try {
      await this.bridge.storageSet(STORAGE_REVIEWERS, next);
    } catch (error) {
      this.log(`reviewerChecks write failed: ${String(error)}`);
    }
  }

  private async refreshReviewers(): Promise<void> {
    try {
      await this.project.refreshReviewerState();
    } catch (error) {
      this.log(`reviewer state refresh failed: ${String(error)}`);
    }
  }

  private async resolveCli(cli: ReviewerCli): Promise<LocatedCli> {
    let settings: Record<string, unknown> = {};
    try {
      settings = await this.bridge.settingsGet();
    } catch (error) {
      this.log(`settings.get failed: ${String(error)}`);
    }
    const rawPath = settings[SETTING_KEYS[cli]];
    const configuredPath =
      typeof rawPath === 'string' && rawPath.trim() !== '' ? rawPath.trim() : undefined;
    const repoRoot = this.project.workspacePath() ?? this.pluginRoot;
    const found = await findExecutable(cli, {
      configuredPath,
      repoRoot,
      homeDir: this.homeDir,
      pathEnv: this.pathEnv,
    });
    if (!found.ok) {
      return {
        ok: false,
        failedCheck: found.error.kind,
        detail: found.error.message,
      };
    }
    const realPath = found.value.realPath;
    let env: Record<string, string>;
    try {
      env = await buildClaudeEnv({ cliPath: realPath });
    } catch {
      env = { PATH: process.env.PATH ?? '', HOME: this.homeDir ?? os.homedir() };
    }
    const versionResult = await run(realPath, ['--version'], {
      cwd: repoRoot,
      env,
      inheritEnv: false,
      timeoutMs: 30_000,
      maxOutputBytes: 1_000_000,
    });
    if (versionResult.failure !== null || versionResult.code !== 0) {
      const detail =
        versionResult.error ??
        versionResult.stderr.trim() ??
        versionResult.stdout.trim() ??
        '';
      return {
        ok: false,
        failedCheck: 'version',
        detail: detail === '' ? `Could not read ${cli} version` : detail.slice(0, 500),
      };
    }
    const text = `${versionResult.stdout.trim()} ${versionResult.stderr.trim()}`.trim();
    const match = VERSION_RE.exec(text);
    if (!match || match[1] === undefined) {
      return {
        ok: false,
        failedCheck: 'version',
        detail: `Unexpected ${cli} version output: ${text.slice(0, 200)}`,
      };
    }
    return {
      ok: true,
      executable: realPath,
      realPath,
      version: match[1],
    };
  }

  private async executeCheck(cli: ReviewerCli): Promise<CheckSnapshot> {
    const located = await this.resolveCli(cli);
    if (!located.ok) {
      const check: StoredCheck = {
        status: 'unavailable',
        failedCheck: located.failedCheck,
        version: null,
        realPath: null,
        detail: located.detail,
      };
      await this.writeCheckState(cli, check);
      return { ...check, executablePath: null };
    }

    const stored = (await this.readStoredChecks())[cli];
    if (
      stored &&
      stored.status === 'passed' &&
      (stored.version !== located.version || stored.realPath !== located.realPath)
    ) {
      await this.writeCheckState(cli, {
        status: 'not_checked',
        failedCheck: null,
        version: located.version,
        realPath: located.realPath,
      });
      await this.refreshReviewers();
    }

    const controller = new AbortController();
    const runPromise = runIsolationTest({
      adapter: claudeAdapter,
      version: located.version,
      realPath: located.realPath,
      storage: this.isolationStorage(),
      signal: controller.signal,
      tempRoot: this.tempRoot,
      timeoutMs: this.isolationTimeoutMs,
    });
    const tracked = { controller, promise: runPromise };
    this.isolationRuns.add(tracked);
    let result: Awaited<typeof runPromise>;
    try {
      result = await runPromise;
    } catch (error) {
      result = {
        status: 'failed',
        cli: cli,
        version: located.version,
        realPath: located.realPath,
        attempts: 0,
        checks: [],
        failedCheck: 'adapter',
        detail: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.isolationRuns.delete(tracked);
    }

    const status = result.status;
    const failedCheck = status === 'passed' ? null : result.failedCheck;
    const detail = 'detail' in result && typeof result.detail === 'string' ? result.detail : undefined;
    const check: StoredCheck = {
      status,
      failedCheck,
      version: located.version,
      realPath: located.realPath,
    };
    if (detail !== undefined) check.detail = detail;
    await this.writeCheckState(cli, check);
    return { ...check, executablePath: located.realPath };
  }

  private startCheckLoop(cli: ReviewerCli): Promise<CheckSnapshot> {
    const existing = this.runningChecks.get(cli);
    if (existing) {
      this.rerunChecks.add(cli);
      return existing;
    }
    const promise = (async (): Promise<CheckSnapshot> => {
      let snapshot: CheckSnapshot = {
        status: 'unavailable',
        failedCheck: 'internal_error',
        version: null,
        realPath: null,
        executablePath: null,
      };
      do {
        this.rerunChecks.delete(cli);
        try {
          snapshot = await this.executeCheck(cli);
        } catch (error) {
          this.log(`reviewer check failed: ${String(error)}`);
        }
        await this.refreshReviewers();
      } while (this.rerunChecks.has(cli) && !this.disposed);
      this.runningChecks.delete(cli);
      return snapshot;
    })();
    this.runningChecks.set(cli, promise);
    void promise.catch(() => undefined);
    return promise;
  }

  reviewerCheck(cliInput: unknown): Response<ProcOk> {
    if (cliInput === 'codex') {
      return failure('invalid_params', 'cli_not_supported');
    }
    if (cliInput !== 'claude') {
      return failure('invalid_params', 'invalid_params');
    }
    if (!this.disposed) {
      void this.startCheckLoop('claude').catch(() => undefined);
    }
    return { ok: true };
  }

  async ensureAdmitted(cliInput: string): Promise<AdmissionResult> {
    if (cliInput === 'codex' || cliInput !== 'claude') {
      return {
        ok: false,
        failure: failure('invalid_params', 'cli_not_supported'),
      };
    }
    const cli: ReviewerCli = 'claude';
    if (this.disposed) {
      return {
        ok: false,
        failure: failure('unavailable', 'workspace_unavailable'),
      };
    }
    const running = this.runningChecks.get(cli);
    if (running) await running.catch(() => undefined);

    const located = await this.resolveCli(cli);
    if (!located.ok) {
      const check: StoredCheck = {
        status: 'unavailable',
        failedCheck: located.failedCheck,
        version: null,
        realPath: null,
        detail: located.detail,
      };
      await this.writeCheckState(cli, check);
      await this.refreshReviewers();
      return {
        ok: false,
        failure: failure('unavailable', 'reviewer_not_admitted', { detail: located.detail }),
      };
    }
    const stored = (await this.readStoredChecks())[cli];
    if (
      stored &&
      stored.status === 'passed' &&
      stored.version === located.version &&
      stored.realPath === located.realPath
    ) {
      return {
        ok: true,
        path: located.realPath,
        version: located.version,
        realPath: located.realPath,
      };
    }
    if (stored && stored.status === 'passed') {
      await this.writeCheckState(cli, {
        status: 'not_checked',
        failedCheck: null,
        version: located.version,
        realPath: located.realPath,
      });
      await this.refreshReviewers();
    }
    const snapshot = await this.startCheckLoop(cli);
    const finalStored = (await this.readStoredChecks())[cli];
    if (
      finalStored &&
      finalStored.status === 'passed' &&
      finalStored.version === located.version &&
      finalStored.realPath === located.realPath
    ) {
      return {
        ok: true,
        path: located.realPath,
        version: located.version,
        realPath: located.realPath,
      };
    }
    if (snapshot.status === 'failed') {
      const extra: { detail?: string } = {};
      if (snapshot.detail !== undefined) extra.detail = snapshot.detail;
      return { ok: false, failure: failure('conflict', 'isolation_failed', extra) };
    }
    if (snapshot.status === 'inconclusive') {
      const extra: { detail?: string } = {};
      if (snapshot.detail !== undefined) extra.detail = snapshot.detail;
      return { ok: false, failure: failure('conflict', 'isolation_inconclusive', extra) };
    }
    const extra: { detail?: string } = {};
    if (snapshot.detail !== undefined) extra.detail = snapshot.detail;
    return {
      ok: false,
      failure: failure('unavailable', 'reviewer_not_admitted', extra),
    };
  }

  async resolveRunProfile(
    phase: ProfilePhase,
    request?: ProfileSelection,
  ): Promise<
    | { ok: true; profile: StoredProfile }
    | { ok: false; failure: RequestFailure }
  > {
    const resolved = resolveProfile(phase, this.sessions.getSavedProfiles(), request);
    if (resolved.agent === 'codex') {
      return {
        ok: false,
        failure: failure('invalid_params', 'cli_not_supported'),
      };
    }
    let catalogue: Catalogue = {
      installed: null,
      models: {},
      admittedReviewers: ['claude'],
    };
    try {
      const models = await this.sessions.getModels();
      if (models.status === 'available') {
        const map: Record<string, AgentModelsResult | undefined> = {};
        for (const agent of models.agents) {
          map[agent.id] =
            agent.models.status === 'available'
              ? {
                  status: 'available',
                  agent: agent.id,
                  models: agent.models.models.map((item) => ({ ...item })),
                }
              : { status: 'unavailable' };
        }
        catalogue = {
          installed: models.agents.map((agent) => agent.id),
          models: map,
          admittedReviewers: ['claude'],
        };
      }
    } catch (error) {
      this.log(`models.get failed: ${String(error)}`);
    }
    const checked = validateProfile(phase, resolved, catalogue);
    if (!checked.ok) {
      return {
        ok: false,
        failure: failure('invalid_params', checked.reason),
      };
    }
    return { ok: true, profile: resolved };
  }

  private async readAgents(workspaceId: string): Promise<Map<string, AgentEntry> | null> {
    let result: unknown;
    try {
      result = await this.bridge.call('agents.list', { workspaceId });
    } catch (error) {
      this.log(`agents.list failed: ${String(error)}`);
      return null;
    }
    if (!isObject(result) || !Array.isArray(result.agents)) return null;
    const agents = new Map<string, AgentEntry>();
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
      agents.set(item.terminalId, {
        terminalId: item.terminalId,
        state: item.state,
        stateStartedAt:
          typeof item.stateStartedAt === 'number' ? item.stateStartedAt : undefined,
      });
    }
    return agents;
  }

  private async busyConflict(
    workspaceId: string,
    store: Store,
    change: string,
    now: number,
  ): Promise<RequestFailure | null> {
    const agents = await this.readAgents(workspaceId);
    if (agents === null) return failure('conflict', 'agent_busy');
    let session = null;
    try {
      const read = await store.readSession(change);
      if (read.warning !== null) this.log(read.warning);
      session = read.value;
    } catch (error) {
      this.log(`read session failed: ${String(error)}`);
      session = null;
    }
    if (session === null) return null;
    const busy = this.sessions.getBusy();
    const entries: Array<['drafter' | 'implementer', SessionRecordTerminal | null | undefined]> = [
      ['drafter', session.drafter],
      ['implementer', session.implementer],
    ];
    for (const [label, record] of entries) {
      if (!record) continue;
      busy.seed(record.terminalId, parseTime(record.sentAt ?? record.startedAt));
      const entry = agents.get(record.terminalId);
      if (entry) busy.observe(record.terminalId, entry.state, now);
      if (busy.isBusy(record.terminalId, entry?.state, now)) {
        return failure(
          'conflict',
          label === 'drafter' ? 'drafter_busy' : 'implementer_busy',
          { terminalId: record.terminalId },
        );
      }
    }
    return null;
  }

  private tryChangeLock(root: string, change: string): (() => void) | null {
    return this.sessions.acquireChangeLock(root, change);
  }

  private async statusContext(
    workspaceId: string,
    change: string,
  ): Promise<
    | {
        ok: true;
        ctx: ChangeJobContext;
        compatibility: ProjectCompatibility;
      }
    | { ok: false; failure: RequestFailure }
  > {
    await this.project.ensureWorkspaceReady();
    const focused = this.project.focusedWorkspaceId();
    if (focused === null) {
      return { ok: false, failure: failure('unavailable', 'no_workspace') };
    }
    if (workspaceId !== focused) {
      return { ok: false, failure: failure('conflict', 'workspace_changed') };
    }
    const compatibility = this.project.compatibilityState();
    if (compatibility.blocker !== null) {
      return { ok: false, failure: failureForReason(compatibility.blocker) };
    }
    if (!compatibility.validate.ok) {
      return {
        ok: false,
        failure: failure(
          'conflict',
          compatibility.validate.reason ?? 'validation_failed',
        ),
      };
    }
    if (!compatibility.actions.review) {
      return { ok: false, failure: failure('conflict', 'validation_failed') };
    }
    const prepared = await this.project.prepareChangeJob(workspaceId, change, false);
    if (!prepared.ok) return { ok: false, failure: prepared.response };
    const current = this.project.compatibilityState();
    if (current.blocker !== null) {
      return { ok: false, failure: failureForReason(current.blocker) };
    }
    if (!current.validate.ok) {
      return {
        ok: false,
        failure: failure('conflict', current.validate.reason ?? 'validation_failed'),
      };
    }
    if (!current.actions.review) {
      return { ok: false, failure: failure('conflict', 'validation_failed') };
    }
    return { ok: true, ctx: prepared.context, compatibility: current };
  }

  private guardFailure(root: string, change: string | undefined): RequestFailure | null {
    const guard = inspectGuards(root, change, process.platform);
    if (!guard.ok) return failureForReason(guard.reason);
    return null;
  }

  private async artifactsFor(
    ctx: { root: string; openspecPath: string },
    change: string,
    compatibility: ProjectCompatibility,
  ): Promise<Record<string, string> | null> {
    if (this.guardFailure(ctx.root, change) !== null) return null;
    const result: CommandResult<{ artifacts: Record<string, { status: string }> }> =
      await openspecStatus(ctx.openspecPath, change, {
        cwd: ctx.root,
        repoRoot: ctx.root,
        version: compatibility.openspec.version,
      });
    if (!result.ok) return null;
    const artifacts: Record<string, string> = {};
    for (const [id, artifact] of Object.entries(result.value.artifacts)) {
      artifacts[id] = artifact.status;
    }
    return artifacts;
  }

  private async computeChecks(
    ctx: { root: string; openspecPath: string },
    change: string,
    compatibility: ProjectCompatibility,
  ): Promise<
    | { ok: true; checks: FindingRecord[] }
    | { ok: false; failure: RequestFailure }
  > {
    const base = {
      cwd: ctx.root,
      repoRoot: ctx.root,
      version: compatibility.openspec.version,
    };
    const guardBeforeValidate = this.guardFailure(ctx.root, change);
    if (guardBeforeValidate !== null) {
      return { ok: false, failure: guardBeforeValidate };
    }
    const validation = await openspecValidate(ctx.openspecPath, change, base);
    if (!validation.ok) {
      const extra: { detail?: string } = {};
      if (!validation.error.field && validation.error.message !== '') {
        extra.detail = validation.error.message;
      }
      return {
        ok: false,
        failure: failure(
          'conflict',
          validation.error.field !== undefined
            ? 'validation_failed'
            : 'openspec_command_failed',
          extra,
        ),
      };
    }
    let validationIssues: unknown[] = [];
    for (const item of validation.value.items) {
      validationIssues = validationIssues.concat(item.issues);
    }
    const guardBeforeApply = this.guardFailure(ctx.root, change);
    if (guardBeforeApply !== null) {
      return { ok: false, failure: guardBeforeApply };
    }
    const apply = await instructionsApply(ctx.openspecPath, change, base);
    const applyState = apply.ok
      ? { state: apply.value.state, progress: apply.value.progress }
      : null;
    const checks = runChecks({
      rootDir: ctx.root,
      changeName: change,
      validationIssues,
      applyState,
    });
    return { ok: true, checks };
  }

  private scheduleRoundProgress(workspaceId: string, change: string): void {
    this.reporter.schedule(workspaceId, { changes: [change] });
  }

  private mapRoundRefusal(
    reason: string,
    message?: string,
  ): RequestFailure {
    const extra: { detail?: string } = {};
    if (message !== undefined && message !== '') extra.detail = message;
    const code: RequestFailure['error']['code'] =
      reason === 'round_running' ||
      reason === 'agent_busy' ||
      reason === 'round_not_found' ||
      reason === 'round_not_resumable' ||
      reason === 'plan_changed' ||
      reason === 'repo_too_large'
        ? 'conflict'
        : reason === 'missing_file' ||
            reason === 'file_too_large' ||
            reason === 'unsafe_path' ||
            reason === 'copy_failed' ||
            reason === 'git_failed'
          ? 'action_failed'
          : 'conflict';
    return failure(code, reason, extra);
  }

  private async withdrawApproval(
    store: Store,
    change: string,
    planHash: string,
  ): Promise<void> {
    try {
      const read = await store.readApproval(change);
      if (read.warning !== null) this.log(read.warning);
      const approval: ApprovalRecord | null = read.value;
      if (approval !== null && approval.planHash === planHash) {
        await rm(store.approvalPath(change), { force: true });
      }
    } catch (error) {
      this.log(`approval withdrawal failed: ${String(error)}`);
    }
  }

  private attachRoundJob(
    workspaceId: string,
    root: string,
    store: Store,
    change: string,
    handle: RoundHandle,
  ): RoundJob {
    const job: RoundJob = {
      workspaceId,
      root,
      store,
      change,
      roundId: handle.roundId,
      handle,
      finished: Promise.resolve(),
    };
    const key = `${path.resolve(root)}\0${change}\0${handle.roundId}`;
    this.jobs.set(key, job);
    job.finished = handle.done.then(
      async (record) => {
        await this.finishRound(job, record);
        return record;
      },
      async (error) => {
        this.jobs.delete(key);
        this.log(`round failed: ${String(error)}`);
        throw error;
      },
    );
    void job.finished.catch(() => undefined);
    return job;
  }

  private async pendingFindingsForRound(
    job: RoundJob,
    record: RoundRecord,
  ): Promise<number> {
    try {
      const changeDir = path.join(job.root, 'openspec', 'changes', job.change);
      const plan = computePlan(changeDir);
      const parts: string[] = [];
      for (const relative of plan.files) {
        try {
          parts.push(
            await readFile(path.join(changeDir, ...relative.split('/')), 'utf8'),
          );
        } catch {
          parts.push('');
        }
      }
      const rounds = await job.store.listRounds(job.change);
      const decisions = await job.store.readDecisions(job.change);
      const checks = record.findings.filter(
        (finding) => finding.source === 'check',
      );
      return currentFindings({
        planHash: record.planHash,
        planText: parts.join('\n'),
        rounds: rounds.values,
        decisions: decisions.value,
        checks,
      }).pending;
    } catch (error) {
      this.log(`pending findings calculation failed: ${String(error)}`);
      return record.findings.filter((finding) => finding.source === 'reviewer').length;
    }
  }

  private async finishRound(job: RoundJob, record: RoundRecord): Promise<void> {
    this.jobs.delete(`${path.resolve(job.root)}\0${job.change}\0${job.roundId}`);
    if (this.disposed) {
      this.reporter.schedule(job.workspaceId, { changes: [job.change] });
      return;
    }
    await this.reporter.flushNow(job.workspaceId, { changes: [job.change] });
    if (record.status === 'cancelled') return;
    if (this.disposed) return;
    const findings = await this.pendingFindingsForRound(job, record);
    await this.project.notify({
      type: 'round',
      change: job.change,
      findings,
      complete: record.status === 'finished',
    });
  }

  private jobKey(root: string, change: string, roundId: string): string {
    return `${path.resolve(root)}\0${change}\0${roundId}`;
  }

  private async recoverComparisonRecord(
    store: Store,
    ref: LiveRecordRef,
  ): Promise<void> {
    await recoverDriftRecord(store, ref, {
      error: 'other: comparison interrupted',
    });
  }

  private async recoverRoundRecord(store: Store, ref: LiveRecordRef): Promise<void> {
    if (typeof ref.change !== 'string' || !SAFE_CHANGE.test(ref.change)) return;
    if (!SAFE_ROUND.test(ref.id)) return;
    try {
      const read = await store.readRound(ref.change, ref.id);
      if (read.warning !== null) this.log(read.warning);
      const round = read.value;
      if (!round || round.status !== 'running') return;
      const next = markRoundInterrupted(round, new Date(this.now()).toISOString());
      await store.writeRound(ref.change, next);
    } catch (error) {
      this.log(`round recovery failed: ${String(error)}`);
    }
  }

  async recoverStartup(): Promise<void> {
    if (this.recovered) return this.recovered;
    this.recovered = (async () => {
      const result = await this.liveProcesses.recover({
        tempRoot: this.tempRoot,
        onRecord: async (ref) => {
          try {
            const store = await Store.open(ref.repoRoot);
            if (ref.kind === 'round') {
              await this.recoverRoundRecord(store, ref);
            } else {
              await this.recoverComparisonRecord(store, ref);
            }
          } catch (error) {
            this.log(`recovery for ${ref.kind} ${ref.id} failed: ${String(error)}`);
          }
        },
      });
      for (const entry of result.skippedDirs) {
        this.log(`recovery skipped snapshot directory: ${entry}`);
      }
    })();
    try {
      await this.recovered;
    } catch (error) {
      this.log(`live process recovery failed: ${String(error)}`);
    }
  }

  private liveEntryMatches(
    entries: readonly LiveProcessEntry[],
    repoDir: string,
    kind: 'round' | 'comparison',
    change: string | null,
    id: string,
    capability?: string,
  ): boolean {
    return entries.some((entry) => {
      if (entry.record.kind !== kind) return false;
      if (!samePath(entry.record.repoRoot, repoDir)) return false;
      if (kind === 'round') {
        return entry.record.change === change && entry.record.id === id;
      }
      if (capability !== undefined) {
        const entryCapability = entry.record.capability ?? entry.record.id;
        return (
          (entry.record.change ?? null) === change &&
          entryCapability === capability
        );
      }
      return entry.record.change === change && entry.record.id === id;
    });
  }

  private isRoundActive(store: Store, change: string, roundId: string): boolean {
    if (this.jobs.has(this.jobKey(store.repoDir, change, roundId))) return true;
    if (this.startingChanges.has(changeLockKey(store.repoDir, change))) return true;
    return false;
  }

  async repairRepository(store: Store): Promise<void> {
    let liveEntries: LiveProcessEntry[] = [];
    try {
      liveEntries = await this.liveProcesses.list();
    } catch (error) {
      this.log(`live process list failed: ${String(error)}`);
    }
    const repoDir = store.repoDir;
    const at = new Date(this.now()).toISOString();
    const changesDir = path.join(repoDir, 'openspec', 'changes');
    let changeNames: string[] = [];
    try {
      const entries = await readdir(changesDir, { withFileTypes: true });
      changeNames = entries
        .filter(
          (entry) =>
            entry.isDirectory() &&
            entry.name !== 'archive' &&
            !entry.name.startsWith('.') &&
            SAFE_CHANGE.test(entry.name),
        )
        .map((entry) => entry.name);
    } catch {
      changeNames = [];
    }

    for (const change of changeNames) {
      try {
        const rounds = await store.listRounds(change);
        for (const round of rounds.values) {
          if (round.status !== 'running') continue;
          if (this.isRoundActive(store, change, round.id)) continue;
          if (this.liveEntryMatches(liveEntries, repoDir, 'round', change, round.id)) continue;
          const next = markRoundInterrupted(round, at);
          await store.writeRound(change, next);
        }
      } catch (error) {
        this.log(`round repair failed for ${change}: ${String(error)}`);
      }
      try {
        const drift = await store.readChangeDrift(change);
        if (drift.warning !== null) this.log(drift.warning);
        if (drift.value !== null) {
          let changed = false;
          const next = structuredClone(drift.value);
          for (const [capability, record] of Object.entries(next.capabilities)) {
            if (record.status !== 'running') continue;
            if (
              isComparisonActive(comparisonKey(repoDir, change, capability)) ||
              isComparisonActive(comparisonKey(repoDir, change, ALL_CAPABILITIES))
            ) {
              continue;
            }
            if (
              this.liveEntryMatches(
                liveEntries,
                repoDir,
                'comparison',
                change,
                capability,
                capability,
              )
            ) {
              continue;
            }
            record.status = 'failed';
            record.error = 'other: comparison interrupted';
            record.differences = [];
            changed = true;
          }
          if (changed) await store.writeChangeDrift(change, next);
        }
      } catch (error) {
        this.log(`change comparison repair failed for ${change}: ${String(error)}`);
      }
    }

    let capabilities: string[] = [];
    try {
      const entries = await readdir(path.join(repoDir, 'openspec', 'specs'), {
        withFileTypes: true,
      });
      capabilities = entries
        .filter(
          (entry) =>
            entry.isDirectory() && !entry.name.startsWith('.') && SAFE_CHANGE.test(entry.name),
        )
        .map((entry) => entry.name);
    } catch {
      capabilities = [];
    }
    for (const capability of capabilities) {
      try {
        const read = await store.readCapabilityDrift(capability);
        if (read.warning !== null) this.log(read.warning);
        const record = read.value;
        if (!record || record.status !== 'running') continue;
        if (isComparisonActive(comparisonKey(repoDir, null, capability))) continue;
        if (
          this.liveEntryMatches(
            liveEntries,
            repoDir,
            'comparison',
            null,
            capability,
            capability,
          )
        ) {
          continue;
        }
        const next = structuredClone(record);
        next.status = 'failed';
        next.error = 'other: comparison interrupted';
        next.differences = [];
        await store.writeCapabilityDrift(capability, next);
      } catch (error) {
        this.log(`capability comparison repair failed for ${capability}: ${String(error)}`);
      }
    }
  }

  async reviewStart(input: ReviewStartInput): Promise<Response<ReviewStartResponse>> {
    if (typeof input.change !== 'string' || !SAFE_CHANGE.test(input.change)) {
      return failure('invalid_params', 'invalid_change_name');
    }
    if (input.mode !== 'quick' && input.mode !== 'full') {
      return failure('invalid_params', 'invalid_params');
    }
    if (typeof input.planHash !== 'string' || input.planHash.length === 0) {
      return failure('invalid_params', 'invalid_params');
    }
    await this.project.ensureWorkspaceReady();
    const focused = this.project.focusedWorkspaceId();
    if (focused === null) return failure('unavailable', 'no_workspace');
    if (typeof input.workspaceId === 'string' && input.workspaceId !== focused) {
      return failure('conflict', 'workspace_changed');
    }
    const verify = await this.project.verifyPlanHash(input.change, input.planHash);
    if (verify !== null) return verify;
    const prepared = await this.statusContext(focused, input.change);
    if (!prepared.ok) return prepared.failure;
    const ctx = prepared.ctx;
    const compatibility = prepared.compatibility;
    const changeDir = path.join(ctx.root, 'openspec', 'changes', input.change);
    const artifacts = await this.artifactsFor(ctx, input.change, compatibility);
    if (artifacts === null) return failure('conflict', 'plan_incomplete');
    for (const artifact of ['proposal', 'specs', 'design', 'tasks']) {
      const state = artifacts[artifact];
      if (state !== 'done' && state !== 'skipped') {
        return failure('conflict', 'plan_incomplete');
      }
    }
    const checksResult = await this.computeChecks(ctx, input.change, compatibility);
    if (!checksResult.ok) return checksResult.failure;

    const release = this.tryChangeLock(ctx.root, input.change);
    if (release === null) return failure('conflict', 'change_locked');
    this.startingChanges.add(changeLockKey(ctx.root, input.change));
    try {
      const now = this.now();
      const busyConflict = await this.busyConflict(
        ctx.workspaceId,
        ctx.store,
        input.change,
        now,
      );
      if (busyConflict !== null) return busyConflict;
      const profileResult = await this.resolveRunProfile('review', input.profile);
      if (!profileResult.ok) return profileResult.failure;
      const profile = profileResult.profile;
      const admission = await this.ensureAdmitted(profile.agent);
      if (!admission.ok) return admission.failure;
      if (this.disposed) return failure('unavailable', 'workspace_unavailable');

      const options: StartRoundOptions = {
        store: ctx.store,
        change: input.change,
        changeDir,
        vendorRoot: path.join(this.pluginRoot, 'vendor', 'egm'),
        promptsDir: path.join(this.pluginRoot, 'prompts'),
        planHash: input.planHash,
        mode: input.mode,
        profile: {
          agent: profile.agent,
          model: profile.model,
          effort: profile.effort,
        },
        checks: checksResult.checks,
        cliPaths: { [profile.agent]: admission.path },
        liveProcesses: this.liveProcesses,
        tempRoot: this.tempRoot,
        agentBusy: async () =>
          (await this.busyConflict(ctx.workspaceId, ctx.store, input.change, this.now())) !== null,
        onProgress: () => {
          this.scheduleRoundProgress(ctx.workspaceId, input.change);
        },
      };
      const started = await startRound(options);
      if (!started.ok) {
        return this.mapRoundRefusal(started.reason, started.message);
      }
      const handle = started.handle;
      await this.withdrawApproval(ctx.store, input.change, input.planHash);
      if (this.disposed) {
        await handle.cancel().catch(() => undefined);
        return failure('unavailable', 'workspace_unavailable');
      }
      this.attachRoundJob(ctx.workspaceId, ctx.root, ctx.store, input.change, handle);
      this.scheduleRoundProgress(ctx.workspaceId, input.change);
      return { roundId: handle.roundId };
    } finally {
      this.startingChanges.delete(changeLockKey(ctx.root, input.change));
      release();
    }
  }

  async reviewCancel(input: ReviewRoundInput): Promise<Response<ProcOk>> {
    if (typeof input.change !== 'string' || !SAFE_CHANGE.test(input.change)) {
      return failure('invalid_params', 'invalid_change_name');
    }
    if (typeof input.roundId !== 'string' || !SAFE_ROUND.test(input.roundId)) {
      return failure('invalid_params', 'invalid_params');
    }
    await this.project.ensureWorkspaceReady();
    const focused = this.project.focusedWorkspaceId();
    if (focused === null) return failure('unavailable', 'no_workspace');
    if (typeof input.workspaceId === 'string' && input.workspaceId !== focused) {
      return failure('conflict', 'workspace_changed');
    }
    const state = this.project.workspaceState();
    if (state === null) return failure('unavailable', 'no_workspace');
    const key = this.jobKey(state.root, input.change, input.roundId);
    const job = this.jobs.get(key);
    if (job) {
      try {
        await job.handle.cancel();
      } catch (error) {
        this.log(`round cancel failed: ${String(error)}`);
      }
      await job.finished.catch(() => undefined);
      return { ok: true };
    }
    let read;
    try {
      read = await state.store.readRound(input.change, input.roundId);
    } catch (error) {
      this.log(`read round failed: ${String(error)}`);
      return failure('conflict', 'round_not_found');
    }
    if (read.warning !== null) this.log(read.warning);
    if (!read.value) return failure('conflict', 'round_not_found');
    if (read.value.status !== 'running') return failure('conflict', 'round_not_running');
    const next = markRoundInterrupted(read.value, new Date(this.now()).toISOString());
    next.status = 'cancelled';
    await state.store.writeRound(input.change, next);
    await this.reporter.flushNow(state.workspaceId, { changes: [input.change] });
    return { ok: true };
  }

  async reviewResume(input: ReviewRoundInput): Promise<Response<ProcOk>> {
    if (typeof input.change !== 'string' || !SAFE_CHANGE.test(input.change)) {
      return failure('invalid_params', 'invalid_change_name');
    }
    if (typeof input.roundId !== 'string' || !SAFE_ROUND.test(input.roundId)) {
      return failure('invalid_params', 'invalid_params');
    }
    await this.project.ensureWorkspaceReady();
    const focused = this.project.focusedWorkspaceId();
    if (focused === null) return failure('unavailable', 'no_workspace');
    if (typeof input.workspaceId === 'string' && input.workspaceId !== focused) {
      return failure('conflict', 'workspace_changed');
    }
    const prepared = await this.statusContext(focused, input.change);
    if (!prepared.ok) return prepared.failure;
    const ctx = prepared.ctx;
    const compatibility = prepared.compatibility;
    const changeDir = path.join(ctx.root, 'openspec', 'changes', input.change);
    let read;
    try {
      read = await ctx.store.readRound(input.change, input.roundId);
    } catch (error) {
      this.log(`read round failed: ${String(error)}`);
      return failure('conflict', 'round_not_found');
    }
    if (read.warning !== null) this.log(read.warning);
    const existing = read.value;
    if (!existing) return failure('conflict', 'round_not_found');
    if (existing.status === 'running') return failure('conflict', 'round_running');
    if (
      existing.status !== 'incomplete' &&
      existing.status !== 'interrupted' &&
      existing.status !== 'cancelled'
    ) {
      return failure('conflict', 'round_not_resumable');
    }
    const selected = existing.reviewers.filter(
      (reviewer) => reviewer.status !== 'finished',
    );
    if (selected.length === 0) return failure('conflict', 'round_not_resumable');
    if (computePlan(changeDir).planHash !== existing.planHash) {
      return failure('conflict', 'plan_changed');
    }
    const clis = [...new Set(selected.map((reviewer) => reviewer.cli))];
    for (const cli of clis) {
      if (cli !== 'claude') {
        return failure('invalid_params', 'cli_not_supported');
      }
    }
    const checksResult = await this.computeChecks(ctx, input.change, compatibility);
    if (!checksResult.ok) return checksResult.failure;

    const release = this.tryChangeLock(ctx.root, input.change);
    if (release === null) return failure('conflict', 'change_locked');
    this.startingChanges.add(changeLockKey(ctx.root, input.change));
    try {
      const now = this.now();
      const busyConflict = await this.busyConflict(
        ctx.workspaceId,
        ctx.store,
        input.change,
        now,
      );
      if (busyConflict !== null) return busyConflict;
      let activeRunning = false;
      for (const [key, job] of this.jobs) {
        if (
          samePath(job.root, ctx.root) &&
          job.change === input.change
        ) {
          activeRunning = true;
          break;
        }
      }
      if (activeRunning) return failure('conflict', 'round_running');
      const rounds = await ctx.store.listRounds(input.change);
      if (rounds.values.some((round) => round.status === 'running')) {
        return failure('conflict', 'round_running');
      }
      const cliPaths: Record<string, string> = {};
      for (const cli of clis) {
        const admission = await this.ensureAdmitted(cli);
        if (!admission.ok) return admission.failure;
        cliPaths[cli] = admission.path;
      }
      if (this.disposed) return failure('unavailable', 'workspace_unavailable');
      const options: ResumeRoundOptions = {
        store: ctx.store,
        change: input.change,
        changeDir,
        vendorRoot: path.join(this.pluginRoot, 'vendor', 'egm'),
        promptsDir: path.join(this.pluginRoot, 'prompts'),
        roundId: input.roundId,
        checks: checksResult.checks,
        cliPaths,
        liveProcesses: this.liveProcesses,
        tempRoot: this.tempRoot,
        agentBusy: async () =>
          (await this.busyConflict(ctx.workspaceId, ctx.store, input.change, this.now())) !== null,
        onProgress: () => {
          this.scheduleRoundProgress(ctx.workspaceId, input.change);
        },
      };
      const started = await resumeRound(options);
      if (!started.ok) {
        return this.mapRoundRefusal(started.reason, started.message);
      }
      const handle = started.handle;
      if (this.disposed) {
        await handle.cancel().catch(() => undefined);
        return failure('unavailable', 'workspace_unavailable');
      }
      this.attachRoundJob(ctx.workspaceId, ctx.root, ctx.store, input.change, handle);
      this.scheduleRoundProgress(ctx.workspaceId, input.change);
      return { ok: true };
    } finally {
      this.startingChanges.delete(changeLockKey(ctx.root, input.change));
      release();
    }
  }

  async deactivate(): Promise<void> {
    this.disposed = true;
    this.reporter.dispose();
    for (const run of this.isolationRuns) {
      try {
        run.controller.abort();
      } catch {
        // Ignore abort failures.
      }
    }
    const isolationPromises = [...this.isolationRuns].map((run) =>
      run.promise.catch(() => undefined),
    );
    const checkPromises = [...this.runningChecks.values()].map((promise) =>
      promise.catch(() => undefined),
    );
    const jobPromises: Promise<unknown>[] = [];
    for (const job of [...this.jobs.values()]) {
      jobPromises.push(
        job.handle.cancel().catch(() => undefined),
      );
      jobPromises.push(job.finished.catch(() => undefined));
    }
    await waitBounded(
      [...isolationPromises, ...checkPromises, ...jobPromises, this.reporter.drain()],
      DEACTIVATE_WAIT_MS,
    );
    for (const job of [...this.jobs.values()]) {
      this.jobs.delete(
        `${path.resolve(job.root)}\0${job.change}\0${job.roundId}`,
      );
    }
  }
}

// Keep the session terminal shape local to avoid importing the runtime service.
type SessionRecordTerminal = NonNullable<
  import('./core/store.ts').SessionRecord['drafter']
>;

