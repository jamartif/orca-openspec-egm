import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  COMPREHENSION_RESPONSE_SCHEMA,
  REVIEW_RESPONSE_SCHEMA,
  groupFindings,
  reviewerId,
  validateReviewResponse,
} from './findings.ts';
import type {
  ComprehensionReviewResponse,
  ReviewerFindingInput,
} from './findings.ts';
import type { LiveProcessRegistry } from './live-processes.ts';
import { computePlan } from './plan.ts';
import type { PlanSnapshot } from './plan.ts';
import type { Profile } from './profiles.ts';
import { sharedLimiter } from './queue.ts';
import type { Limiter } from './queue.ts';
import { claudeAdapter } from './reviewers/claude.ts';
import type {
  ReviewerAdapter,
  ReviewerErrorKind,
  ReviewerInput,
  ReviewerResult,
  ReviewerSpawnInfo,
  ReviewerUsage,
} from './reviewers/types.ts';
import { SnapshotError, createReviewSnapshots } from './snapshot.ts';
import type {
  ReviewSnapshots,
  SnapshotErrorReason,
  SnapshotLimits,
} from './snapshot.ts';
import type {
  FindingRecord,
  ReviewMode,
  ReviewerRecord,
  RoundRecord,
  Store,
} from './store.ts';

export type ReviewerStage = 'overview' | 'comprehension' | 'critique' | 'preparation';
export type ReviewerScope = 'feature' | 'all' | 'tasks';

export interface ReviewerSpec {
  stage: ReviewerStage;
  name: string;
  roleFile: string;
  standardFile: string | null;
  scope: ReviewerScope;
  seesCode: boolean;
  quick: boolean;
}

export const EGM_REVIEWERS: readonly ReviewerSpec[] = [
  {
    stage: 'overview',
    name: 'zoom_out',
    roleFile: 'zoom_out.md',
    standardFile: 'zoom-out-standard.md',
    scope: 'feature',
    seesCode: true,
    quick: false,
  },
  {
    stage: 'overview',
    name: 'inventive_catalyst',
    roleFile: 'inventive_catalyst.md',
    standardFile: null,
    scope: 'feature',
    seesCode: true,
    quick: false,
  },
  {
    stage: 'comprehension',
    name: 'comprehension',
    roleFile: 'comprehension.md',
    standardFile: null,
    scope: 'all',
    seesCode: false,
    quick: true,
  },
  {
    stage: 'critique',
    name: 'design_critic',
    roleFile: 'design_critic.md',
    standardFile: 'feature-spec-standard.md',
    scope: 'feature',
    seesCode: true,
    quick: true,
  },
  {
    stage: 'critique',
    name: 'style',
    roleFile: 'style.md',
    standardFile: null,
    scope: 'feature',
    seesCode: true,
    quick: false,
  },
  {
    stage: 'preparation',
    name: 'implementation_readiness',
    roleFile: 'implementation_readiness.md',
    standardFile: 'implementation-readiness-standard.md',
    scope: 'tasks',
    seesCode: true,
    quick: false,
  },
  {
    stage: 'preparation',
    name: 'codebase_details',
    roleFile: 'codebase_details.md',
    standardFile: 'implementation-readiness-standard.md',
    scope: 'tasks',
    seesCode: true,
    quick: false,
  },
  {
    stage: 'preparation',
    name: 'style',
    roleFile: 'style.md',
    standardFile: null,
    scope: 'tasks',
    seesCode: true,
    quick: false,
  },
];

export function reviewersForMode(mode: ReviewMode): ReviewerSpec[] {
  if (mode !== 'quick' && mode !== 'full') {
    throw new Error(`Unknown review mode: ${String(mode)}`);
  }
  return EGM_REVIEWERS.filter((spec) => mode === 'full' || spec.quick);
}

export const DEFAULT_REVIEW_TIMEOUT_MS = 10 * 60_000;

export type RoundRefusalReason =
  | 'agent_busy'
  | 'round_running'
  | 'round_not_found'
  | 'round_not_resumable'
  | 'plan_changed'
  | SnapshotErrorReason;

export interface RoundHandle {
  readonly roundId: string;
  readonly change: string;
  readonly record: RoundRecord;
  readonly done: Promise<RoundRecord>;
  cancel(): Promise<RoundRecord>;
}

export type RoundStartResult =
  | { ok: true; handle: RoundHandle }
  | { ok: false; reason: RoundRefusalReason; message?: string };

interface BaseRoundOptions {
  store: Store;
  change: string;
  changeDir: string;
  vendorRoot: string;
  promptsDir: string;
  checks?: readonly FindingRecord[];
  adapters?: Readonly<Record<string, ReviewerAdapter>>;
  adapter?: ReviewerAdapter;
  cliPaths?: Readonly<Record<string, string>>;
  limiter?: Limiter;
  liveProcesses?: LiveProcessRegistry;
  agentBusy?: boolean | (() => boolean | Promise<boolean>);
  tempRoot?: string;
  snapshotLimits?: Partial<SnapshotLimits>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (round: RoundRecord) => void | Promise<void>;
  now?: () => Date;
}

export interface StartRoundOptions extends BaseRoundOptions {
  planHash: string;
  mode: ReviewMode;
  profile: Profile;
  roundId?: string;
  idFactory?: () => string;
}

export interface ResumeRoundOptions extends BaseRoundOptions {
  roundId: string;
}

interface PromptAssets {
  output: string;
  roles: Map<string, string>;
  standards: Map<string, string>;
}

interface ReviewCopy {
  snapshots: ReviewSnapshots;
  plan: PlanSnapshot;
  planText: string;
  changeRel: string;
  planFilesChange: string[];
  baseSpecPaths: string[];
}

interface PreparedReviewer {
  prompt: string;
  cwd: string;
  schema: Record<string, unknown>;
}

interface TaskEntry extends PreparedReviewer {
  spec: ReviewerSpec;
  reviewer: ReviewerRecord;
}

interface RoundContext {
  store: Store;
  change: string;
  round: RoundRecord;
  writeKey: string;
  tasks: TaskEntry[];
  reviewerInputs: ReviewerFindingInput[];
  checks: FindingRecord[];
  planText: string;
  snapshots: ReviewSnapshots;
  limiter: Limiter;
  liveProcesses: LiveProcessRegistry | undefined;
  adapters: Readonly<Record<string, ReviewerAdapter>> | undefined;
  adapter: ReviewerAdapter | undefined;
  cliPaths: Readonly<Record<string, string>> | undefined;
  timeoutMs: number;
  onProgress: ((round: RoundRecord) => void | Promise<void>) | undefined;
  now: () => Date;
  roundKey: string;
  cancelController: AbortController;
  stopController: AbortController;
  cancelled: boolean;
  stopRequested: boolean;
  externalSignal: AbortSignal | undefined;
  externalAbortListener: (() => void) | undefined;
}

const activeRounds = new Set<string>();
const roundWriteChains = new Map<string, Promise<void>>();

const FATAL_REVIEWER_ERRORS: ReadonlySet<ReviewerErrorKind> = new Set([
  'no_session',
  'quota',
  'model_unavailable',
]);

function activeKey(repoDir: string, change: string): string {
  return `${repoDir}\0${change}`;
}

function writeKeyFor(store: Store, change: string, roundId: string): string {
  return `${store.repoDir}\0${change}\0${roundId}`;
}

function defaultRoundId(now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `${stamp}-${randomBytes(2).toString('hex')}`;
}

function enqueueRoundWrite(key: string, write: () => Promise<void>): Promise<void> {
  const previous = roundWriteChains.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(write);
  roundWriteChains.set(key, next);
  void next
    .finally(() => {
      if (roundWriteChains.get(key) === next) roundWriteChains.delete(key);
    })
    .catch(() => undefined);
  return next;
}

async function persistState(ctx: RoundContext): Promise<void> {
  const snapshot = structuredClone(ctx.round);
  await enqueueRoundWrite(ctx.writeKey, () => ctx.store.writeRound(ctx.change, snapshot));
  if (ctx.onProgress) {
    try {
      await ctx.onProgress(structuredClone(snapshot));
    } catch {
      // A progress observer must not break the round.
    }
  }
}

async function resolveAgentBusy(
  value: boolean | (() => boolean | Promise<boolean>) | undefined,
): Promise<boolean> {
  if (typeof value === 'function') return Boolean(await value());
  return value === true;
}

async function loadPromptAssets(
  vendorRoot: string,
  promptsDir: string,
  specs: readonly ReviewerSpec[],
): Promise<PromptAssets> {
  const root = path.resolve(vendorRoot);
  const roleDir = path.join(root, 'agents');
  const standardDir = path.join(root, 'resources', 'document_standards');
  const output = await readFile(path.join(path.resolve(promptsDir), 'review-output.md'), 'utf8');
  const roles = new Map<string, string>();
  const standards = new Map<string, string>();
  for (const spec of specs) {
    if (!roles.has(spec.roleFile)) {
      roles.set(spec.roleFile, await readFile(path.join(roleDir, spec.roleFile), 'utf8'));
    }
    if (spec.standardFile !== null && !standards.has(spec.standardFile)) {
      standards.set(
        spec.standardFile,
        await readFile(path.join(standardDir, spec.standardFile), 'utf8'),
      );
    }
  }
  return { output, roles, standards };
}

async function inspectCopy(
  store: Store,
  changeDir: string,
  snapshots: ReviewSnapshots,
): Promise<ReviewCopy> {
  const repoReal = await realpath(store.repoDir);
  const changeReal = await realpath(changeDir);
  const rel = path.relative(repoReal, changeReal);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SnapshotError(
      'unsafe_path',
      `Change directory is outside the repository: ${changeDir}`,
      changeDir,
    );
  }
  const changeRel = rel.split(path.sep).join('/');
  const copyChangeDir = path.join(snapshots.full.root, ...changeRel.split('/'));
  const plan = computePlan(copyChangeDir);
  const planText = plan.files
    .map((file) =>
      readFileSync(path.join(copyChangeDir, ...file.split('/')), 'utf8'),
    )
    .join('\n');
  const planRepoPaths = new Set(plan.files.map((file) => `${changeRel}/${file}`));
  const baseSpecPaths = snapshots.planOnly.files.filter((file) => !planRepoPaths.has(file));
  return {
    snapshots,
    plan,
    planText,
    changeRel,
    planFilesChange: plan.files,
    baseSpecPaths,
  };
}

function isFeatureFile(file: string): boolean {
  return (
    file === 'proposal.md' ||
    file === 'design.md' ||
    (file.startsWith('specs/') && file.endsWith('/spec.md'))
  );
}

function scopePaths(
  spec: ReviewerSpec,
  copy: ReviewCopy,
): { active: string[]; context: string[] } {
  let activeRel: string[];
  let contextRel: string[] = [];
  if (spec.scope === 'feature') {
    activeRel = copy.planFilesChange.filter(isFeatureFile);
  } else if (spec.scope === 'all') {
    activeRel = [...copy.planFilesChange];
  } else {
    activeRel = copy.planFilesChange.filter((file) => file === 'tasks.md');
    contextRel = copy.planFilesChange.filter((file) => file !== 'tasks.md');
  }
  const active = activeRel.map((file) => `${copy.changeRel}/${file}`);
  const context = [
    ...contextRel.map((file) => `${copy.changeRel}/${file}`),
    ...copy.baseSpecPaths,
  ];
  return { active, context };
}

function buildPrompt(
  roleText: string,
  standardText: string | null,
  active: readonly string[],
  context: readonly string[],
  outputText: string,
): string {
  const parts: string[] = [roleText.trimEnd()];
  if (standardText !== null) parts.push(standardText.trimEnd());
  parts.push('Mode: REVIEW');
  const scopeLines: string[] = ['RelativeRoot: .', '', 'ActiveScopeFiles:'];
  if (active.length === 0) scopeLines.push('- (none)');
  else for (const file of active) scopeLines.push(`- ${file}`);
  scopeLines.push('', 'ReadOnlyContextFiles:');
  if (context.length === 0) scopeLines.push('- (none)');
  else for (const file of context) scopeLines.push(`- ${file}`);
  parts.push(scopeLines.join('\n'));
  parts.push(outputText.trimEnd());
  return `${parts.join('\n\n')}\n`;
}

function prepareReviewer(
  spec: ReviewerSpec,
  copy: ReviewCopy,
  snapshots: ReviewSnapshots,
  assets: PromptAssets,
): PreparedReviewer {
  const scope = scopePaths(spec, copy);
  const role = assets.roles.get(spec.roleFile);
  if (role === undefined) throw new Error(`Missing role text: ${spec.roleFile}`);
  const standard =
    spec.standardFile === null ? null : (assets.standards.get(spec.standardFile) ?? null);
  const prompt = buildPrompt(role, standard, scope.active, scope.context, assets.output);
  const schema =
    spec.name === 'comprehension'
      ? (COMPREHENSION_RESPONSE_SCHEMA as unknown as Record<string, unknown>)
      : (REVIEW_RESPONSE_SCHEMA as unknown as Record<string, unknown>);
  return {
    prompt,
    cwd: spec.seesCode ? snapshots.full.root : snapshots.planOnly.root,
    schema,
  };
}

function clearExtendedFields(record: ReviewerRecord): void {
  delete record.whatThisProposes;
  delete record.howTheSystemWorks;
}

function markFailed(
  record: ReviewerRecord,
  kind: ReviewerErrorKind,
  message: string,
  usage: ReviewerUsage | undefined,
): void {
  record.status = 'failed';
  record.error = `${kind}: ${message}`;
  record.usage = usage ? { ...usage } : null;
  record.summary = null;
  clearExtendedFields(record);
}

function resolveAdapter(ctx: RoundContext, cli: string): ReviewerAdapter | null {
  if (ctx.adapter) return ctx.adapter;
  const mapped = ctx.adapters?.[cli];
  if (mapped) return mapped;
  if (cli === 'claude') return claudeAdapter;
  // Codex stays disabled: it did not pass the real isolation test (see README).
  return null;
}

function requestCancel(ctx: RoundContext): void {
  if (ctx.cancelled) return;
  ctx.cancelled = true;
  ctx.cancelController.abort();
}

function attachExternalSignal(ctx: RoundContext): void {
  const signal = ctx.externalSignal;
  if (!signal) return;
  const onAbort = (): void => {
    requestCancel(ctx);
  };
  if (signal.aborted) {
    onAbort();
    return;
  }
  ctx.externalAbortListener = onAbort;
  signal.addEventListener('abort', onAbort, { once: true });
}

async function runReviewer(
  ctx: RoundContext,
  task: TaskEntry,
  waitSignal: AbortSignal,
): Promise<void> {
  let release: (() => void) | null = null;
  try {
    if (ctx.cancelled || ctx.stopRequested) return;
    try {
      release = await ctx.limiter.acquire(waitSignal);
    } catch {
      return;
    }
    if (ctx.cancelled || ctx.stopRequested) return;

    const record = task.reviewer;
    record.status = 'running';
    record.error = null;
    record.usage = null;
    record.summary = null;
    clearExtendedFields(record);
    await persistState(ctx);

    if (ctx.cancelled || ctx.stopRequested) {
      record.status = 'pending';
      record.error = null;
      await persistState(ctx);
      return;
    }

    const adapter = resolveAdapter(ctx, record.cli);
    if (!adapter) {
      markFailed(record, 'other', `No reviewer adapter for ${record.cli}`, undefined);
      await persistState(ctx);
      return;
    }

    let lastError: { kind: ReviewerErrorKind; message: string; usage: ReviewerUsage | undefined } | null = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (ctx.cancelled) return;
      if (attempt > 1 && ctx.stopRequested) {
        if (lastError) markFailed(record, lastError.kind, lastError.message, lastError.usage);
        await persistState(ctx);
        return;
      }

      let spawned: ReviewerSpawnInfo | null = null;
      let result: ReviewerResult;
      try {
        const input: ReviewerInput = {
          cwd: task.cwd,
          prompt: task.prompt,
          schema: task.schema,
          model: record.model,
          effort: record.effort,
          timeoutMs: ctx.timeoutMs,
          signal: ctx.cancelController.signal,
          trace: false,
          onSpawn: (info) => {
            spawned = info;
            if (ctx.liveProcesses) {
              const addPromise = ctx.liveProcesses.add({
                pid: info.pid,
                startedAt: info.startedAt,
                snapshotDirs: [ctx.snapshots.full.root, ctx.snapshots.planOnly.root],
                record: {
                  kind: 'round',
                  repoRoot: ctx.store.repoDir,
                  change: ctx.change,
                  id: ctx.round.id,
                },
              });
              void addPromise.catch(() => undefined);
            }
          },
        };
        const cliPath = ctx.cliPaths?.[record.cli];
        if (cliPath !== undefined && cliPath !== '') input.cliPath = cliPath;
        result = await adapter.review(input);
      } catch (error) {
        result = {
          ok: false,
          error: {
            kind: 'other',
            message: error instanceof Error ? error.message : String(error),
          },
        };
      } finally {
        if (spawned && ctx.liveProcesses) {
          const info: ReviewerSpawnInfo = spawned;
          await ctx.liveProcesses.remove(info.pid, info.startedAt).catch(() => undefined);
        }
      }

      if (ctx.cancelled) return;

      if (result.ok) {
        const validation = validateReviewResponse(result.data, {
          comprehension: task.spec.name === 'comprehension',
        });
        if (validation.ok) {
          const response = validation.value;
          record.status = 'finished';
          record.error = null;
          record.usage = result.usage ? { ...result.usage } : null;
          record.summary = response.summary;
          if (task.spec.name === 'comprehension') {
            const comp = response as ComprehensionReviewResponse;
            record.whatThisProposes = comp.whatThisProposes;
            record.howTheSystemWorks = comp.howTheSystemWorks;
          } else {
            clearExtendedFields(record);
          }
          const id = reviewerId(task.spec.stage, task.spec.name);
          for (const finding of response.findings) {
            ctx.reviewerInputs.push({
              reviewer: id,
              severity: finding.severity,
              file: finding.file,
              quote: finding.quote,
              problem: finding.problem,
              suggestion: finding.suggestion,
            });
          }
          ctx.round.findings = groupFindings(ctx.reviewerInputs, ctx.planText, ctx.checks);
          await persistState(ctx);
          return;
        }
        lastError = {
          kind: 'invalid_response',
          message: `Invalid review response: ${validation.errors.join('; ')}`,
          usage: result.usage,
        };
        if (attempt === 2) {
          markFailed(record, lastError.kind, lastError.message, lastError.usage);
          await persistState(ctx);
          return;
        }
        continue;
      }

      const error = result.error;
      lastError = { kind: error.kind, message: error.message, usage: result.usage };
      if (FATAL_REVIEWER_ERRORS.has(error.kind)) {
        ctx.stopRequested = true;
        ctx.stopController.abort();
        markFailed(record, error.kind, error.message, result.usage);
        await persistState(ctx);
        return;
      }
      if (error.kind === 'aborted') {
        markFailed(record, error.kind, error.message, result.usage);
        await persistState(ctx);
        return;
      }
      if (attempt === 2) {
        markFailed(record, lastError.kind, lastError.message, lastError.usage);
        await persistState(ctx);
        return;
      }
    }
  } finally {
    if (release) release();
  }
}

function resetRunningReviewers(ctx: RoundContext): void {
  for (const record of ctx.round.reviewers) {
    if (record.status !== 'running') continue;
    record.status = 'pending';
    record.error = null;
    record.usage = null;
    record.summary = null;
    clearExtendedFields(record);
  }
}

async function executeRound(ctx: RoundContext): Promise<RoundRecord> {
  try {
    const waitSignal = AbortSignal.any([
      ctx.cancelController.signal,
      ctx.stopController.signal,
    ]);
    const running = ctx.tasks.map((task) => runReviewer(ctx, task, waitSignal));
    try {
      await Promise.all(running);
    } catch (error) {
      // Saving failed: stop the others before their copies are removed.
      requestCancel(ctx);
      await Promise.allSettled(running);
      // Leave a round that can be resumed instead of one that looks active.
      resetRunningReviewers(ctx);
      ctx.round.status = 'incomplete';
      ctx.round.finishedAt = ctx.now().toISOString();
      await persistState(ctx).catch(() => undefined);
      throw error;
    }

    if (ctx.cancelled) {
      resetRunningReviewers(ctx);
    }
    const allFinished = ctx.round.reviewers.every((record) => record.status === 'finished');
    ctx.round.status = ctx.cancelled ? 'cancelled' : allFinished ? 'finished' : 'incomplete';
    ctx.round.finishedAt = ctx.now().toISOString();
    await persistState(ctx);
    return structuredClone(ctx.round);
  } finally {
    if (ctx.externalSignal && ctx.externalAbortListener) {
      ctx.externalSignal.removeEventListener('abort', ctx.externalAbortListener);
    }
    try {
      await ctx.snapshots.dispose();
    } catch {
      // Cleanup failure must not hide the round result.
    }
    activeRounds.delete(ctx.roundKey);
  }
}

interface ContextInput {
  options: BaseRoundOptions;
  round: RoundRecord;
  tasks: TaskEntry[];
  snapshots: ReviewSnapshots;
  planText: string;
  checks: FindingRecord[];
  reviewerInputs: ReviewerFindingInput[];
  key: string;
}

function createContext(input: ContextInput): RoundContext {
  const { options, round, tasks, snapshots, planText, checks, reviewerInputs, key } = input;
  return {
    store: options.store,
    change: options.change,
    round,
    writeKey: writeKeyFor(options.store, options.change, round.id),
    tasks,
    reviewerInputs,
    checks,
    planText,
    snapshots,
    limiter: options.limiter ?? sharedLimiter,
    liveProcesses: options.liveProcesses,
    adapters: options.adapters,
    adapter: options.adapter,
    cliPaths: options.cliPaths,
    timeoutMs: options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
    onProgress: options.onProgress,
    now: options.now ?? (() => new Date()),
    roundKey: key,
    cancelController: new AbortController(),
    stopController: new AbortController(),
    cancelled: false,
    stopRequested: false,
    externalSignal: options.signal,
    externalAbortListener: undefined,
  };
}

function beginExecution(ctx: RoundContext): Promise<RoundRecord> {
  attachExternalSignal(ctx);
  return executeRound(ctx);
}

function makeHandle(
  ctx: RoundContext,
  initial: RoundRecord,
  done: Promise<RoundRecord>,
): RoundHandle {
  return {
    roundId: ctx.round.id,
    change: ctx.change,
    record: structuredClone(initial),
    done,
    cancel: async (): Promise<RoundRecord> => {
      requestCancel(ctx);
      return done;
    },
  };
}

function profileFields(profile: Profile): { agent: string; model: string; effort: string } {
  return {
    agent: typeof profile.agent === 'string' ? profile.agent : '',
    model: typeof profile.model === 'string' ? profile.model : '',
    effort: typeof profile.effort === 'string' ? profile.effort : '',
  };
}

export async function startRound(options: StartRoundOptions): Promise<RoundStartResult> {
  if (await resolveAgentBusy(options.agentBusy)) {
    return { ok: false, reason: 'agent_busy' };
  }
  const key = activeKey(options.store.repoDir, options.change);
  if (activeRounds.has(key)) return { ok: false, reason: 'round_running' };
  activeRounds.add(key);
  let snapshots: ReviewSnapshots | null = null;
  let started = false;
  try {
    const rounds = await options.store.listRounds(options.change);
    if (rounds.values.some((round) => round.status === 'running')) {
      return { ok: false, reason: 'round_running' };
    }

    const specs = reviewersForMode(options.mode);
    const assets = await loadPromptAssets(options.vendorRoot, options.promptsDir, specs);
    const created = await createReviewSnapshots({
      repoRoot: options.store.repoDir,
      changeDir: options.changeDir,
      tempRoot: options.tempRoot,
      limits: options.snapshotLimits,
    });
    snapshots = created;
    const copy = await inspectCopy(options.store, options.changeDir, created);
    if (copy.plan.planHash !== options.planHash) {
      return {
        ok: false,
        reason: 'plan_changed',
        message: `Plan is ${copy.plan.planHash}, expected ${options.planHash}`,
      };
    }

    const now = options.now?.() ?? new Date();
    const roundId =
      options.roundId ??
      (options.idFactory ? options.idFactory() : defaultRoundId(now));
    const profile = profileFields(options.profile);
    const checks = options.checks ? [...options.checks] : [];
    const reviewerRecords: ReviewerRecord[] = specs.map((spec) => ({
      stage: spec.stage,
      name: spec.name,
      cli: profile.agent,
      model: profile.model,
      effort: profile.effort,
      status: 'pending',
      error: null,
      usage: null,
      summary: null,
    }));
    const round: RoundRecord = {
      version: 1,
      id: roundId,
      mode: options.mode,
      planHash: copy.plan.planHash,
      fileHashes: { ...copy.plan.fileHashes },
      status: 'running',
      startedAt: now.toISOString(),
      finishedAt: null,
      reviewers: reviewerRecords,
      findings: groupFindings([], copy.planText, checks),
    };
    const tasks: TaskEntry[] = specs.map((spec, index) => {
      const reviewer = reviewerRecords[index];
      if (!reviewer) throw new Error(`Missing reviewer record for ${spec.stage}:${spec.name}`);
      return {
        spec,
        reviewer,
        ...prepareReviewer(spec, copy, created, assets),
      };
    });

    await options.store.writeRound(options.change, round);
    const initial = structuredClone(round);
    const ctx = createContext({
      options,
      round,
      tasks,
      snapshots: created,
      planText: copy.planText,
      checks,
      reviewerInputs: [],
      key,
    });
    started = true;
    const done = beginExecution(ctx);
    return { ok: true, handle: makeHandle(ctx, initial, done) };
  } catch (error) {
    if (error instanceof SnapshotError) {
      return { ok: false, reason: error.reason, message: error.message };
    }
    throw error;
  } finally {
    if (!started) {
      if (snapshots) {
        try {
          await snapshots.dispose();
        } catch {
          // Keep the refusal.
        }
      }
      activeRounds.delete(key);
    }
  }
}

export async function resumeRound(options: ResumeRoundOptions): Promise<RoundStartResult> {
  if (await resolveAgentBusy(options.agentBusy)) {
    return { ok: false, reason: 'agent_busy' };
  }
  const key = activeKey(options.store.repoDir, options.change);
  if (activeRounds.has(key)) return { ok: false, reason: 'round_running' };
  activeRounds.add(key);
  let snapshots: ReviewSnapshots | null = null;
  let started = false;
  try {
    const read = await options.store.readRound(options.change, options.roundId);
    const existing = read.value;
    if (!existing) {
      const result: RoundStartResult = { ok: false, reason: 'round_not_found' };
      if (read.warning !== null) result.message = read.warning;
      return result;
    }
    if (existing.status === 'running') {
      return { ok: false, reason: 'round_running' };
    }
    if (existing.status !== 'incomplete' && existing.status !== 'interrupted' && existing.status !== 'cancelled') {
      return { ok: false, reason: 'round_not_resumable' };
    }
    const selected = existing.reviewers.filter((record) => record.status !== 'finished');
    if (selected.length === 0) return { ok: false, reason: 'round_not_resumable' };

    const rounds = await options.store.listRounds(options.change);
    if (rounds.values.some((round) => round.status === 'running')) {
      return { ok: false, reason: 'round_running' };
    }

    const allSpecs = reviewersForMode(existing.mode);
    const specByKey = new Map(allSpecs.map((spec) => [`${spec.stage}\0${spec.name}`, spec]));
    const selectedSpecs: { spec: ReviewerSpec; reviewer: ReviewerRecord }[] = [];
    for (const reviewer of selected) {
      const spec = specByKey.get(`${reviewer.stage}\0${reviewer.name}`);
      if (!spec) {
        throw new Error(`Unknown reviewer ${reviewer.stage}:${reviewer.name}`);
      }
      selectedSpecs.push({ spec, reviewer });
    }
    const uniqueSpecs = [...new Map(selectedSpecs.map((item) => [
      `${item.spec.stage}\0${item.spec.name}`,
      item.spec,
    ])).values()];
    const assets = await loadPromptAssets(options.vendorRoot, options.promptsDir, uniqueSpecs);
    const created = await createReviewSnapshots({
      repoRoot: options.store.repoDir,
      changeDir: options.changeDir,
      tempRoot: options.tempRoot,
      limits: options.snapshotLimits,
    });
    snapshots = created;
    const copy = await inspectCopy(options.store, options.changeDir, created);
    if (copy.plan.planHash !== existing.planHash) {
      return {
        ok: false,
        reason: 'plan_changed',
        message: `Plan is ${copy.plan.planHash}, expected ${existing.planHash}`,
      };
    }

    const round = structuredClone(existing);
    round.status = 'running';
    round.finishedAt = null;
    for (const record of round.reviewers) {
      if (record.status === 'running') {
        record.status = 'pending';
        record.error = null;
      }
    }
    const checks =
      options.checks !== undefined
        ? [...options.checks]
        : round.findings
            .filter((finding) => finding.source === 'check')
            .map((finding) => structuredClone(finding));
    const reviewerInputs: ReviewerFindingInput[] = [];
    for (const finding of round.findings) {
      if (finding.source !== 'reviewer') continue;
      for (const report of finding.reports) {
        reviewerInputs.push({
          reviewer: report.reviewer,
          severity: finding.severity,
          file: finding.file,
          quote: finding.quote,
          problem: report.problem,
          suggestion: report.suggestion,
        });
      }
    }
    round.findings = groupFindings(reviewerInputs, copy.planText, checks);
    const tasks: TaskEntry[] = selectedSpecs.map(({ spec }) => {
      const record = round.reviewers.find(
        (item) => item.stage === spec.stage && item.name === spec.name,
      );
      if (!record) throw new Error(`Missing reviewer record for ${spec.stage}:${spec.name}`);
      return {
        spec,
        reviewer: record,
        ...prepareReviewer(spec, copy, created, assets),
      };
    });

    await options.store.writeRound(options.change, round);
    const initial = structuredClone(round);
    const ctx = createContext({
      options,
      round,
      tasks,
      snapshots: created,
      planText: copy.planText,
      checks,
      reviewerInputs,
      key,
    });
    started = true;
    const done = beginExecution(ctx);
    return { ok: true, handle: makeHandle(ctx, initial, done) };
  } catch (error) {
    if (error instanceof SnapshotError) {
      return { ok: false, reason: error.reason, message: error.message };
    }
    throw error;
  } finally {
    if (!started) {
      if (snapshots) {
        try {
          await snapshots.dispose();
        } catch {
          // Keep the refusal.
        }
      }
      activeRounds.delete(key);
    }
  }
}
