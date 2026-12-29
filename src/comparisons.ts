import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostBridge } from './bridge.ts';
import { startDrift } from './core/drift.ts';
import type { DriftHandle } from './core/drift.ts';
import type {
  ChangeDriftRecord,
  DriftRecord,
  Store,
} from './core/store.ts';
import {
  ALL_CAPABILITIES,
  comparisonKey,
  isComparisonActive,
  markComparisonActive,
  ProgressReporter,
  unmarkComparisonActive,
} from './reviews.ts';
import type { ReviewService } from './reviews.ts';
import type { LiveProcessRegistry } from './core/live-processes.ts';
import { computeSpecHash, computeWorktreeHash, getRepoHead } from './core/drift.ts';
import type {
  DriftChangeView,
  DriftGetInput,
  DriftGetResponse,
  DriftStartInput,
  DriftView,
  ProcOk,
  RequestFailure,
  Response,
} from './protocol.ts';
import type { ProjectService } from './project.ts';
import type { SessionsService } from './sessions.ts';

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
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
const DEACTIVATE_WAIT_MS = 1600;

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function readSafeRelative(repoReal: string, rel: string): Promise<string | null> {
  const full = path.resolve(repoReal, ...rel.split('/'));
  if (!isInside(repoReal, full)) return null;
  try {
    const info = await lstat(full);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    const real = await realpath(full);
    if (!isInside(repoReal, real)) return null;
    return await readFile(full, 'utf8');
  } catch {
    return null;
  }
}

async function listChangeSpecCapabilities(
  repoReal: string,
  change: string,
): Promise<string[]> {
  const dir = path.resolve(repoReal, 'openspec', 'changes', change, 'specs');
  if (!isInside(repoReal, dir)) return [];
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return [];
    const entries = await readdir(dir, { withFileTypes: true });
    const capabilities: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
      if (!SAFE_NAME.test(entry.name)) continue;
      const rel = `openspec/changes/${change}/specs/${entry.name}/spec.md`;
      if ((await readSafeRelative(repoReal, rel)) !== null) {
        capabilities.push(entry.name);
      }
    }
    capabilities.sort();
    return capabilities;
  } catch {
    return [];
  }
}

export interface DriftOutdatedProbe {
  isCapabilityOutdated(
    record: DriftRecord,
    capability: string,
    change?: string,
  ): Promise<boolean>;
  isChangeOutdated(change: string, record: ChangeDriftRecord): Promise<boolean>;
}

export async function createDriftOutdatedProbe(
  store: Store,
): Promise<DriftOutdatedProbe> {
  let repoReal: string | null = null;
  try {
    repoReal = await realpath(store.repoDir);
  } catch {
    repoReal = null;
  }
  let fingerprintPromise: Promise<{ head: string; worktreeHash: string }> | null = null;
  const fingerprint = (): Promise<{ head: string; worktreeHash: string }> => {
    if (fingerprintPromise === null) {
      fingerprintPromise = (async () => {
        if (repoReal === null) throw new Error('Repository root is not readable');
        return {
          head: await getRepoHead(repoReal),
          worktreeHash: await computeWorktreeHash(repoReal),
        };
      })();
    }
    return fingerprintPromise;
  };
  const hashes = new Map<string, string | null>();
  const specHash = async (rel: string): Promise<string | null> => {
    if (hashes.has(rel)) return hashes.get(rel) ?? null;
    const text = repoReal === null ? null : await readSafeRelative(repoReal, rel);
    const hash = text === null ? null : computeSpecHash(text);
    hashes.set(rel, hash);
    return hash;
  };

  const isCapabilityOutdated = async (
    record: DriftRecord,
    capability: string,
    change?: string,
  ): Promise<boolean> => {
    try {
      if (repoReal === null) return true;
      if (!SAFE_NAME.test(capability)) return true;
      if (change !== undefined && !SAFE_NAME.test(change)) return true;
      const { head, worktreeHash } = await fingerprint();
      if (record.head !== head || record.worktreeHash !== worktreeHash) return true;
      const rel =
        change !== undefined
          ? `openspec/changes/${change}/specs/${capability}/spec.md`
          : `openspec/specs/${capability}/spec.md`;
      const hash = await specHash(rel);
      return hash === null || hash !== record.specHash;
    } catch {
      return true;
    }
  };

  const isChangeOutdated = async (
    change: string,
    record: ChangeDriftRecord,
  ): Promise<boolean> => {
    try {
      if (repoReal === null) return true;
      if (!SAFE_NAME.test(change)) return true;
      const current = await listChangeSpecCapabilities(repoReal, change);
      const stored = Object.keys(record.capabilities).sort();
      if (
        current.length !== stored.length ||
        current.some((capability, index) => capability !== stored[index])
      ) {
        return true;
      }
      const { head, worktreeHash } = await fingerprint();
      for (const capability of stored) {
        const item = record.capabilities[capability];
        if (!item) return true;
        if (item.head !== head || item.worktreeHash !== worktreeHash) return true;
        const rel = `openspec/changes/${change}/specs/${capability}/spec.md`;
        const hash = await specHash(rel);
        if (hash === null || hash !== item.specHash) return true;
      }
      return false;
    } catch {
      return true;
    }
  };

  return { isCapabilityOutdated, isChangeOutdated };
}

function failure(
  code: RequestFailure['error']['code'],
  reason: string,
  extra: { detail?: string } = {},
): RequestFailure {
  const result: RequestFailure = { error: { code, reason } };
  if (extra.detail !== undefined) result.detail = extra.detail;
  return result;
}

function failureForReason(reason: string): RequestFailure {
  return failure(SERVER_ERROR_BY_REASON.has(reason) ? 'unavailable' : 'conflict', reason);
}

function mapDriftRefusal(reason: string, message?: string): RequestFailure {
  const extra: { detail?: string } = {};
  if (message !== undefined && message !== '') extra.detail = message;
  switch (reason) {
    case 'invalid_target':
    case 'invalid_capability':
      return failure('invalid_params', 'invalid_params', extra);
    case 'invalid_change_name':
      return failure('invalid_params', 'invalid_change_name', extra);
    case 'change_not_found':
      return failure('conflict', 'change_not_found', extra);
    case 'no_capabilities':
      return failure('conflict', 'no_capabilities', extra);
    case 'repo_too_large':
      return failure('conflict', 'repo_too_large', extra);
    case 'comparison_running':
      return failure('conflict', 'comparison_running');
    case 'repo_changed':
      return failure('conflict', 'comparison_changed', extra);
    case 'missing_spec':
      return failure('conflict', 'comparison_not_found', extra);
    case 'missing_file':
    case 'file_too_large':
    case 'unsafe_path':
    case 'git_failed':
    case 'copy_failed':
      return failure('conflict', 'drift_failed', extra);
    default:
      return failure('conflict', reason, extra);
  }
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

interface ComparisonJob {
  workspaceId: string;
  root: string;
  store: Store;
  change: string | null;
  capabilities: string[];
  handle: DriftHandle;
  activeKeys: string[];
  finished: Promise<unknown>;
}

export interface ComparisonsServiceOptions {
  bridge: HostBridge;
  project: ProjectService;
  sessions: SessionsService;
  reviews: ReviewService;
  liveProcesses: LiveProcessRegistry;
  pluginRoot?: string;
  tempRoot?: string;
  now?: () => number;
  homeDir?: string;
  pathEnv?: string;
  progressDelayMs?: number;
}

export class ComparisonsService {
  private readonly bridge: HostBridge;
  private readonly project: ProjectService;
  private readonly reviews: ReviewService;
  private readonly liveProcesses: LiveProcessRegistry;
  private readonly pluginRoot: string;
  private readonly tempRoot: string | undefined;
  private readonly now: () => number;
  private readonly reporter: ProgressReporter;
  private readonly jobs = new Set<ComparisonJob>();
  private disposed = false;

  constructor(options: ComparisonsServiceOptions) {
    this.bridge = options.bridge;
    this.project = options.project;
    this.reviews = options.reviews;
    this.liveProcesses = options.liveProcesses;
    this.pluginRoot =
      options.pluginRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    this.tempRoot = options.tempRoot;
    this.now = options.now ?? (() => Date.now());
    this.reporter = new ProgressReporter({
      project: this.project,
      bridge: this.bridge,
      delayMs: options.progressDelayMs,
    });
  }

  private log(message: string): void {
    this.bridge.log(message);
  }

  async driftStart(input: DriftStartInput): Promise<Response<ProcOk>> {
    const hasCapabilities = input.capabilities !== undefined;
    const hasChange = input.change !== undefined;
    if (hasCapabilities === hasChange) {
      return failure(
        'invalid_params',
        hasCapabilities ? 'invalid_params' : 'no_capabilities',
      );
    }
    let changeName: string | null = null;
    let capabilityNames: string[] = [];
    if (hasChange) {
      if (typeof input.change !== 'string' || !SAFE_NAME.test(input.change)) {
        return failure('invalid_params', 'invalid_change_name');
      }
      changeName = input.change;
    } else {
      if (!Array.isArray(input.capabilities)) {
        return failure('invalid_params', 'invalid_params');
      }
      if (input.capabilities.length === 0) {
        return failure('conflict', 'no_capabilities');
      }
      const seen = new Set<string>();
      for (const item of input.capabilities) {
        if (typeof item !== 'string' || !SAFE_NAME.test(item)) {
          return failure('invalid_params', 'invalid_params');
        }
        if (!seen.has(item)) {
          seen.add(item);
          capabilityNames.push(item);
        }
      }
    }

    await this.project.ensureWorkspaceReady();
    const focused = this.project.focusedWorkspaceId();
    if (focused === null) return failure('unavailable', 'no_workspace');
    if (typeof input.workspaceId === 'string' && input.workspaceId !== focused) {
      return failure('conflict', 'workspace_changed');
    }
    const compatibility = this.project.compatibilityState();
    if (compatibility.blocker !== null) {
      return failureForReason(compatibility.blocker);
    }
    if (!compatibility.actions.drift) {
      return failure('conflict', compatibility.blocker ?? 'no_openspec');
    }
    const prepared = await this.project.prepareChangeJob(
      focused,
      changeName ?? undefined,
      false,
    );
    if (!prepared.ok) return prepared.response;
    const ctx = prepared.context;
    const currentCompat = this.project.compatibilityState();
    if (currentCompat.blocker !== null) {
      return failureForReason(currentCompat.blocker);
    }
    if (!currentCompat.actions.drift) {
      return failure('conflict', currentCompat.blocker ?? 'no_openspec');
    }

    const profileResult = await this.reviews.resolveRunProfile('drift', input.profile);
    if (!profileResult.ok) return profileResult.failure;
    const profile = profileResult.profile;
    const admission = await this.reviews.ensureAdmitted(profile.agent);
    if (!admission.ok) return admission.failure;
    if (this.disposed) return failure('unavailable', 'workspace_unavailable');

    const activeKeys: string[] = [];
    if (changeName === null) {
      for (const capability of capabilityNames) {
        activeKeys.push(comparisonKey(ctx.store.repoDir, null, capability));
      }
    } else {
      activeKeys.push(comparisonKey(ctx.store.repoDir, changeName, ALL_CAPABILITIES));
    }
    // Refused here so that a repeated request never clears the marks of the running one.
    if (activeKeys.some((key) => isComparisonActive(key))) {
      return failure('conflict', 'comparison_running');
    }
    for (const key of activeKeys) markComparisonActive(key);
    const baseOptions = {
      store: ctx.store,
      promptsDir: path.join(this.pluginRoot, 'prompts'),
      profile: { agent: profile.agent, model: profile.model, effort: profile.effort },
      cliPaths: { [profile.agent]: admission.path },
      liveProcesses: this.liveProcesses,
      tempRoot: this.tempRoot,
      now: () => new Date(this.now()),
      onProgress: (update: { change: string | null; capability: string }) => {
        if (update.change !== null) {
          this.reporter.schedule(ctx.workspaceId, { changes: [update.change] });
        } else {
          this.reporter.schedule(ctx.workspaceId, {
            capabilities: [update.capability],
          });
        }
      },
    };
    let started;
    try {
      started =
        changeName !== null
          ? await startDrift({ ...baseOptions, change: changeName })
          : await startDrift({ ...baseOptions, capabilities: capabilityNames });
    } catch (error) {
      for (const key of activeKeys) unmarkComparisonActive(key);
      throw error;
    }
    if (!started.ok) {
      for (const key of activeKeys) unmarkComparisonActive(key);
      return mapDriftRefusal(started.reason, started.message);
    }
    const handle = started.handle;
    if (changeName !== null) {
      for (const capability of handle.capabilities) {
        const key = comparisonKey(ctx.store.repoDir, changeName, capability);
        markComparisonActive(key);
        activeKeys.push(key);
      }
    }
    if (this.disposed) {
      await handle.cancel().catch(() => undefined);
      for (const key of activeKeys) unmarkComparisonActive(key);
      return failure('unavailable', 'workspace_unavailable');
    }
    const job: ComparisonJob = {
      workspaceId: ctx.workspaceId,
      root: ctx.root,
      store: ctx.store,
      change: changeName,
      capabilities: [...handle.capabilities],
      handle,
      activeKeys,
      finished: Promise.resolve(),
    };
    this.jobs.add(job);
    job.finished = handle.done.then(
      async (result) => {
        await this.finishJob(job, result);
        return result;
      },
      async (error) => {
        this.log(`comparison failed: ${String(error)}`);
        await this.finishJob(job, null);
        throw error;
      },
    );
    void job.finished.catch(() => undefined);
    return { ok: true };
  }

  private async finishJob(
    job: ComparisonJob,
    result: { cancelled: boolean; capabilities: Record<string, DriftRecord> } | null,
  ): Promise<void> {
    this.jobs.delete(job);
    for (const key of job.activeKeys) unmarkComparisonActive(key);
    if (this.disposed || result?.cancelled === true) return;
    const target =
      job.change !== null ? job.change : job.capabilities.join(', ');
    if (job.change !== null) {
      await this.reporter.flushNow(job.workspaceId, { changes: [job.change] });
    } else {
      await this.reporter.flushNow(job.workspaceId, {
        capabilities: job.capabilities,
      });
    }
    let differences = 0;
    if (result !== null) {
      for (const capability of job.capabilities) {
        const record = result.capabilities[capability];
        if (record) differences += record.differences.length;
      }
    }
    const failed = job.capabilities.filter((capability) => {
      const status = result?.capabilities[capability]?.status;
      return status !== 'match' && status !== 'differences';
    }).length;
    await this.project.notify({
      type: 'drift',
      target,
      differences,
      failed,
    });
  }

  async driftGet(input: DriftGetInput): Promise<Response<DriftGetResponse>> {
    const hasCapability = input.capability !== undefined;
    const hasChange = input.change !== undefined;
    if (hasCapability === hasChange) {
      return failure('invalid_params', 'invalid_params');
    }
    if (hasCapability) {
      if (
        typeof input.capability !== 'string' ||
        !SAFE_NAME.test(input.capability)
      ) {
        return failure('invalid_params', 'invalid_params');
      }
    } else if (typeof input.change !== 'string' || !SAFE_NAME.test(input.change)) {
      return failure('invalid_params', 'invalid_change_name');
    }
    await this.project.ensureWorkspaceReady();
    const focused = this.project.focusedWorkspaceId();
    if (focused === null) return failure('unavailable', 'no_workspace');
    if (typeof input.workspaceId === 'string' && input.workspaceId !== focused) {
      return failure('conflict', 'workspace_changed');
    }
    const state = this.project.workspaceState();
    if (state === null) {
      const compatibility = this.project.compatibilityState();
      return failureForReason(compatibility.blocker ?? 'no_workspace');
    }
    const store = state.store;
    if (hasCapability) {
      const capability = input.capability as string;
      const read = await store.readCapabilityDrift(capability);
      if (read.warning !== null) this.log(read.warning);
      if (read.value === null) return null;
      const probe = await createDriftOutdatedProbe(store);
      const outdated = await probe.isCapabilityOutdated(read.value, capability);
      const view: DriftView = { ...read.value, outdated };
      return {
        kind: 'capability',
        capability,
        ...view,
      };
    }
    const change = input.change as string;
    const read = await store.readChangeDrift(change);
    if (read.warning !== null) this.log(read.warning);
    if (read.value === null) return null;
    const probe = await createDriftOutdatedProbe(store);
    const capabilities: Record<string, DriftView> = {};
    let latest: string | null = null;
    let anyOutdated = false;
    for (const [capability, record] of Object.entries(read.value.capabilities)) {
      const outdated = await probe.isCapabilityOutdated(record, capability, change);
      if (outdated) anyOutdated = true;
      capabilities[capability] = { ...record, outdated };
      if (latest === null || record.at > latest) latest = record.at;
    }
    const wholeOutdated = await probe.isChangeOutdated(change, read.value);
    const view: DriftChangeView = {
      kind: 'change',
      change,
      capabilities,
      outdated: anyOutdated || wholeOutdated,
      at: latest,
    };
    return view;
  }

  async deactivate(): Promise<void> {
    this.disposed = true;
    this.reporter.dispose();
    const jobs = [...this.jobs];
    const waits: Promise<unknown>[] = [];
    for (const job of jobs) {
      waits.push(job.handle.cancel().catch(() => undefined));
      waits.push(job.finished.catch(() => undefined));
    }
    waits.push(this.reporter.drain());
    await waitBounded(waits, DEACTIVATE_WAIT_MS);
    for (const job of jobs) {
      this.jobs.delete(job);
      for (const key of job.activeKeys) unmarkComparisonActive(key);
    }
  }
}
