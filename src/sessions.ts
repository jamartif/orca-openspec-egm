import { readFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostBridge } from './bridge.ts';
import { loadChangeState, renderAcceptedMarkdown } from './decisions.ts';
import { computePlan } from './core/plan.ts';
import { run } from './core/process.ts';
import {
  PHASE_DEFAULTS,
  PHASES,
  parseAgentModels,
  parseInstalledAgents,
  resolveProfile,
  validateProfile,
} from './core/profiles.ts';
import type {
  AgentModelsResult,
  Catalogue,
  InstalledAgentsResult,
  Phase as ProfilePhase,
  Profile,
  SavedProfiles,
  StoredProfile,
} from './core/profiles.ts';
import type { Store } from './core/store.ts';
import type {
  DriftDifference,
  JobRecord,
  PromptPhase,
  SessionRecord,
  TerminalRecord,
} from './core/store.ts';
import type {
  ChangeCreateInput,
  ChangeDraftInput,
  ChangeJobInput,
  ChangeJobResponse,
  DriftDifferenceRef,
  ModelsGetResponse,
  ProcOk,
  ProfileSelection,
  ProfilesState,
  RequestFailure,
  Response,
  ReviewerCli,
} from './protocol.ts';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const CATALOGUE_TTL_MS = 10 * 60 * 1000;
const PROFILES_KEY = 'profiles';
const MAX_AUTO_BUSY_MS = 60_000;
const DONE_AFTER_WORKING_MS = 5_000;
const KEBAB_CHANGE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SAFE_CHANGE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const AGENTS_UNKNOWN: RequestFailure = {
  error: { code: 'unavailable', reason: 'workspace_unavailable' },
};

export function validateNewChangeName(name: string): 'invalid_change_name' | 'reserved_change_name' | null {
  if (typeof name !== 'string' || !KEBAB_CHANGE.test(name)) return 'invalid_change_name';
  if (name === 'archive') return 'reserved_change_name';
  return null;
}

export interface OrcaCliOptions {
  command?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface LaunchParams {
  workspacePath: string;
  agent: string;
  model: string;
  effort: string;
  prompt: string;
}

export type LaunchOutcome =
  | { ok: true; terminalId: string }
  | { ok: false; reason: 'agent_launch_failed' | 'agent_launch_invalid_response'; detail?: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cliErrorMessage(payload: unknown): string {
  if (!isObject(payload)) return '';
  const direct = payload.error;
  if (typeof direct === 'string') return direct.trim();
  if (isObject(direct) && typeof direct.message === 'string') return direct.message.trim();
  if (typeof payload.message === 'string') return payload.message.trim();
  return '';
}

function unwrapResult(payload: unknown): Record<string, unknown> | null {
  if (!isObject(payload)) return null;
  if (payload.ok === false) return null;
  if (isObject(payload.result)) return payload.result;
  return payload;
}

export class OrcaCli {
  private readonly options: OrcaCliOptions;

  constructor(options: OrcaCliOptions = {}) {
    this.options = options;
  }

  private command(): string {
    const explicit = this.options.command?.trim();
    if (explicit !== undefined && explicit.length > 0) return explicit;
    const fromEnv = process.env.ORCA_CLI_COMMAND?.trim();
    if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
    return 'orca';
  }

  private async runRaw(args: readonly string[], cwd?: string) {
    return await run(this.command(), args, {
      cwd,
      env: this.options.env,
      timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxOutputBytes: this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    });
  }

  private async runJson(
    args: readonly string[],
    cwd?: string,
  ): Promise<
    | { ok: true; payload: unknown }
    | { ok: false; detail: string; parsed: boolean }
  > {
    const result = await this.runRaw(args, cwd);
    const stdout = result.stdout.trim();
    const stderr = result.stderr.trim();
    let parsedValue: unknown;
    let parsed = false;
    if (stdout.length > 0) {
      try {
        parsedValue = JSON.parse(stdout);
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    const failureDetail =
      result.stderr.trim() ||
      result.error ||
      (parsed ? cliErrorMessage(parsedValue) : '') ||
      stdout;
    if (result.failure !== null) {
      return { ok: false, detail: failureDetail, parsed };
    }
    if (result.code !== 0) {
      const message = (parsed && cliErrorMessage(parsedValue)) || failureDetail;
      return { ok: false, detail: message, parsed };
    }
    if (!parsed) return { ok: false, detail: stderr || stdout, parsed: false };
    if (isObject(parsedValue) && parsedValue.ok === false) {
      return { ok: false, detail: cliErrorMessage(parsedValue) || stderr, parsed: true };
    }
    return { ok: true, payload: parsedValue };
  }

  async installedPayload(): Promise<unknown | null> {
    const result = await this.runJson(['agent', 'installed', '--json']);
    return result.ok ? result.payload : null;
  }

  async modelsPayload(agent: string): Promise<unknown | null> {
    const result = await this.runJson(['agent', 'models', '--agent', agent, '--json']);
    return result.ok ? result.payload : null;
  }

  async launch(params: LaunchParams): Promise<LaunchOutcome> {
    const args = [
      'agent',
      'launch',
      '--agent',
      params.agent,
      '--worktree',
      `path:${params.workspacePath}`,
      '--surface',
      'terminal',
      '--prompt',
      params.prompt,
    ];
    if (params.model !== '') args.push('--model', params.model);
    if (params.effort !== '') args.push('--effort', params.effort);
    args.push('--json');
    const result = await this.runRaw(args, params.workspacePath);
    const stdout = result.stdout.trim();
    const stderr = result.stderr.trim();
    let payload: unknown = undefined;
    let parsed = false;
    if (stdout.length > 0) {
      try {
        payload = JSON.parse(stdout);
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    if (result.failure !== null) {
      const detail = stderr || result.error || '';
      return detail === ''
        ? { ok: false, reason: 'agent_launch_failed' }
        : { ok: false, reason: 'agent_launch_failed', detail };
    }
    if (result.code !== 0) {
      const message = (parsed && cliErrorMessage(payload)) || stderr || stdout;
      return message === ''
        ? { ok: false, reason: 'agent_launch_failed' }
        : { ok: false, reason: 'agent_launch_failed', detail: message };
    }
    if (!parsed) {
      const detail = stderr || stdout;
      return detail === ''
        ? { ok: false, reason: 'agent_launch_invalid_response' }
        : { ok: false, reason: 'agent_launch_invalid_response', detail };
    }
    if (isObject(payload) && payload.ok === false) {
      const message = cliErrorMessage(payload) || stderr;
      return message === ''
        ? { ok: false, reason: 'agent_launch_failed' }
        : { ok: false, reason: 'agent_launch_failed', detail: message };
    }
    const body = unwrapResult(payload);
    const outcome = body && isObject(body.outcome) ? body.outcome : null;
    const handle = outcome && typeof outcome.handle === 'string' ? outcome.handle.trim() : '';
    if (handle === '') {
      return { ok: false, reason: 'agent_launch_invalid_response' };
    }
    return { ok: true, terminalId: handle };
  }
}

export interface AgentEntry {
  terminalId: string | null;
  state: string;
  stateStartedAt?: number;
}

export class BusyTracker {
  private readonly records = new Map<string, { sentAt: number; seenWorking: boolean }>();

  markSent(terminalId: string, at: number): void {
    this.records.set(terminalId, { sentAt: at, seenWorking: false });
  }

  seed(terminalId: string, sentAt: number): void {
    if (this.records.has(terminalId)) return;
    if (!Number.isFinite(sentAt) || sentAt <= 0) return;
    this.records.set(terminalId, { sentAt, seenWorking: false });
  }

  observe(terminalId: string | null | undefined, state: string, at: number): void {
    if (typeof terminalId !== 'string' || terminalId.length === 0) return;
    const record = this.records.get(terminalId);
    if (!record) return;
    if (state === 'working' && at >= record.sentAt) record.seenWorking = true;
  }

  isBusy(terminalId: string, state: string | null | undefined, now: number): boolean {
    if (state === 'working' || state === 'blocked' || state === 'waiting') return true;
    const record = this.records.get(terminalId);
    if (!record) return false;
    const elapsed = now - record.sentAt;
    if (elapsed < 0) return true;
    if (elapsed > MAX_AUTO_BUSY_MS) return false;
    if (record.seenWorking && state === 'done' && elapsed >= DONE_AFTER_WORKING_MS) return false;
    return true;
  }
}

export interface ChangeJobContext {
  workspaceId: string;
  root: string;
  store: Store;
  openspecPath: string;
  egmPath: string;
}

export interface SessionsServiceOptions {
  bridge: HostBridge;
  cli?: OrcaCli;
  now?: () => number;
  ttlMs?: number;
  pluginRoot?: string;
  admittedReviewers?: () => ReviewerCli[];
}

interface Cached<T> {
  at: number;
  value: T;
}

function isDirectorySync(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function parseTime(iso: string | null | undefined): number {
  if (typeof iso !== 'string' || iso.length === 0) return 0;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? 0 : value;
}

function normalizeStoredProfile(value: unknown): StoredProfile | null {
  if (!isObject(value) || typeof value.agent !== 'string' || value.agent.length === 0) return null;
  const profile: StoredProfile = {
    agent: value.agent,
    model: typeof value.model === 'string' ? value.model : '',
    effort: typeof value.effort === 'string' ? value.effort : '',
  };
  if (value.custom === true) profile.custom = true;
  return profile;
}

function cloneProfile(profile: StoredProfile): StoredProfile {
  const copy: StoredProfile = {
    agent: profile.agent,
    model: profile.model,
    effort: profile.effort,
  };
  if (profile.custom === true) copy.custom = true;
  return copy;
}

function sameProfile(left: StoredProfile, right: StoredProfile): boolean {
  return (
    left.agent === right.agent &&
    left.model === right.model &&
    left.effort === right.effort
  );
}

function singleLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}

function neutralizeBlockTags(text: string, tag: string): string {
  const pattern = new RegExp(`<(\\/?)\\s*${tag}(?:\\s[^>]*)?\\s*>`, 'gi');
  return text.replace(pattern, (_match, slash: string) => `&lt;${slash}${tag}&gt;`);
}

function safeJsonBlock(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  return (json ?? 'null').replace(/</g, '\\u003c');
}

interface SelectedDifference extends DriftDifference {
  change?: string;
  capability: string;
  at: string;
  index: number;
}

export class SessionsService {
  private readonly bridge: HostBridge;
  private readonly cli: OrcaCli;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly pluginRoot: string;
  private readonly admittedReviewers: () => ReviewerCli[];
  private readonly busy = new BusyTracker();
  private readonly locks = new Set<string>();
  private cachedInstalled: Cached<InstalledAgentsResult> | null = null;
  private readonly modelsCache = new Map<string, Cached<AgentModelsResult>>();
  private savedProfiles: SavedProfiles = {};

  constructor(options: SessionsServiceOptions) {
    this.bridge = options.bridge;
    this.cli = options.cli ?? new OrcaCli();
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? CATALOGUE_TTL_MS;
    this.pluginRoot =
      options.pluginRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    this.admittedReviewers = options.admittedReviewers ?? (() => []);
  }

  async load(): Promise<void> {
    const raw = await this.bridge.storageGet(PROFILES_KEY);
    const saved: Partial<Record<ProfilePhase, StoredProfile>> = {};
    if (isObject(raw)) {
      for (const phase of PHASES) {
        const entry = normalizeStoredProfile(raw[phase]);
        if (entry !== null) saved[phase] = entry;
      }
    }
    this.savedProfiles = saved;
  }

  getBusy(): BusyTracker {
    return this.busy;
  }

  /**
   * Takes the per-change in-memory lock shared by agent jobs and review rounds.
   * Returns an idempotent release function, or null when another job holds it.
   */
  tryLockChange(root: string, change: string): (() => void) | null {
    const key = `${root}\0${change}`;
    if (this.locks.has(key)) return null;
    this.locks.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.locks.delete(key);
    };
  }

  /** Alias used by review and comparison services for the same per-change lock. */
  acquireChangeLock(root: string, change: string): (() => void) | null {
    return this.tryLockChange(root, change);
  }

  /**
   * Reports whether the drafter or implementer terminal of a change is busy.
   * Returns null when both are free, or the refusal to answer. Refuses when
   * Orca cannot list agents.
   */
  async agentBusy(ctx: ChangeJobContext, change: string): Promise<RequestFailure | null> {
    const inspected = await this.inspectAgents(ctx, change);
    if (!inspected.ok) return inspected.failure;
    return this.busyConflict(inspected.session, inspected.agents, inspected.now);
  }

  private async inspectAgents(
    ctx: ChangeJobContext,
    change: string,
  ): Promise<
    | {
        ok: true;
        session: SessionRecord | null;
        agents: Map<string, AgentEntry>;
        now: number;
      }
    | { ok: false; failure: RequestFailure }
  > {
    const session = await this.readSessionSafe(ctx, change);
    const now = this.now();
    if (session) this.seedSessionBusy(session);
    const agents = await this.agentsMap(ctx.workspaceId);
    if (agents === null) return { ok: false, failure: AGENTS_UNKNOWN };
    if (session) this.observeSession(session, agents, now);
    return { ok: true, session, agents, now };
  }

  getSavedProfiles(): SavedProfiles {
    return this.savedProfiles;
  }

  profilesState(): ProfilesState {
    const saved: Partial<Record<ProfilePhase, StoredProfile>> = {};
    const resolved = {} as Record<ProfilePhase, StoredProfile>;
    const defaults = {} as Record<ProfilePhase, Profile>;
    for (const phase of PHASES) {
      const own = this.savedProfiles[phase];
      if (own !== undefined && own !== null && typeof own.agent === 'string' && own.agent.length > 0) {
        saved[phase] = cloneProfile(own as StoredProfile);
      }
      resolved[phase] = resolveProfile(phase, this.savedProfiles);
      defaults[phase] = { ...PHASE_DEFAULTS[phase] };
    }
    return { saved, resolved, defaults, phases: [...PHASES] };
  }

  async setProfile(phaseInput: unknown, rawProfile: unknown): Promise<Response<ProcOk>> {
    if (typeof phaseInput !== 'string' || !(PHASES as readonly string[]).includes(phaseInput)) {
      return { error: { code: 'invalid_params', reason: 'invalid_phase' } };
    }
    const phase = phaseInput as ProfilePhase;
    let next: Partial<Record<ProfilePhase, StoredProfile>> = {};
    for (const item of PHASES) {
      const own = this.savedProfiles[item];
      if (own !== undefined && own !== null && typeof own.agent === 'string' && own.agent.length > 0) {
        next[item] = cloneProfile(own as StoredProfile);
      }
    }
    if (rawProfile === null) {
      delete next[phase];
    } else {
      if (!isObject(rawProfile) || typeof rawProfile.agent !== 'string' || rawProfile.agent.trim() === '') {
        return { error: { code: 'invalid_params', reason: 'invalid_profile' } };
      }
      if (rawProfile.model !== undefined && typeof rawProfile.model !== 'string') {
        return { error: { code: 'invalid_params', reason: 'invalid_profile' } };
      }
      if (rawProfile.effort !== undefined && typeof rawProfile.effort !== 'string') {
        return { error: { code: 'invalid_params', reason: 'invalid_profile' } };
      }
      if (rawProfile.custom !== undefined && typeof rawProfile.custom !== 'boolean') {
        return { error: { code: 'invalid_params', reason: 'invalid_profile' } };
      }
      const stored: StoredProfile = {
        agent: rawProfile.agent,
        model: typeof rawProfile.model === 'string' ? rawProfile.model : '',
        effort: typeof rawProfile.effort === 'string' ? rawProfile.effort : '',
      };
      if (rawProfile.custom === true) stored.custom = true;
      next[phase] = stored;
    }
    const serialized: Record<string, StoredProfile> = {};
    for (const [key, value] of Object.entries(next)) {
      if (value) serialized[key] = value;
    }
    await this.bridge.storageSet(PROFILES_KEY, serialized);
    this.savedProfiles = next;
    return { ok: true };
  }

  private async getInstalled(refresh: boolean): Promise<InstalledAgentsResult> {
    const now = this.now();
    const cached = this.cachedInstalled;
    if (!refresh && cached !== null && now - cached.at < this.ttlMs) return cached.value;
    const payload = await this.cli.installedPayload();
    const value: InstalledAgentsResult =
      payload === null ? { status: 'unavailable' } : parseInstalledAgents(payload);
    const result = { value, at: now };
    this.cachedInstalled = result;
    return result.value;
  }

  private async getAgentModels(agent: string, refresh: boolean): Promise<AgentModelsResult> {
    const now = this.now();
    const cached = this.modelsCache.get(agent);
    if (!refresh && cached !== undefined && now - cached.at < this.ttlMs) return cached.value;
    const payload = await this.cli.modelsPayload(agent);
    const value: AgentModelsResult =
      payload === null ? { status: 'unavailable' } : parseAgentModels(payload);
    const result = { value, at: now };
    this.modelsCache.set(agent, result);
    return result.value;
  }

  async getModels(refresh = false): Promise<ModelsGetResponse> {
    const now = this.now();
    const installed = await this.getInstalled(refresh);
    const admitted = [...new Set(this.admittedReviewers())];
    if (installed.status === 'unavailable') {
      return {
        status: 'unavailable',
        agents: [],
        admittedReviewers: admitted,
        fetchedAt: null,
      };
    }
    const agents = await Promise.all(
      installed.agents.map(async (agent) => {
        const modelsResult = await this.getAgentModels(agent.id, refresh);
        return {
          id: agent.id,
          name: agent.name,
          default: agent.default,
          models:
            modelsResult.status === 'available'
              ? { status: 'available' as const, models: modelsResult.models }
              : { status: 'unavailable' as const, models: [] },
        };
      }),
    );
    return {
      status: 'available',
      agents,
      admittedReviewers: admitted,
      fetchedAt: new Date(now).toISOString(),
    };
  }

  private async catalogueFor(agent: string): Promise<Catalogue> {
    const installed = await this.getInstalled(false);
    const models: Record<string, AgentModelsResult | undefined> = {};
    if (installed.status === 'available' && installed.agents.some((item) => item.id === agent)) {
      models[agent] = await this.getAgentModels(agent, false);
    }
    return {
      installed: installed.status === 'available' ? installed.agents.map((item) => item.id) : null,
      models,
      admittedReviewers: this.admittedReviewers(),
    };
  }

  private async resolveProfileFor(
    phase: ProfilePhase,
    request?: ProfileSelection,
  ): Promise<
    | { ok: true; profile: StoredProfile }
    | { ok: false; failure: RequestFailure }
  > {
    const resolved = resolveProfile(phase, this.savedProfiles, request);
    const catalogue = await this.catalogueFor(resolved.agent);
    const checked = validateProfile(phase, resolved, catalogue);
    if (!checked.ok) {
      return {
        ok: false,
        failure: { error: { code: 'invalid_params', reason: checked.reason } },
      };
    }
    return { ok: true, profile: resolved };
  }

  /** Null when Orca cannot say: an unknown agent must not be taken for a free one. */
  private async agentsMap(workspaceId: string): Promise<Map<string, AgentEntry> | null> {
    let result: unknown;
    try {
      result = await this.bridge.call('agents.list', { workspaceId });
    } catch (error) {
      this.bridge.log(
        `agents.list failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
    if (!isObject(result) || !Array.isArray(result.agents)) {
      this.bridge.log('agents.list returned an unexpected response');
      return null;
    }
    const map = new Map<string, AgentEntry>();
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

  private seedSessionBusy(session: SessionRecord | null): void {
    if (!session) return;
    for (const record of [session.drafter ?? null, session.implementer ?? null]) {
      if (!record) continue;
      const sent = parseTime(record.sentAt ?? record.startedAt);
      this.busy.seed(record.terminalId, sent);
    }
  }

  private observeSession(
    session: SessionRecord | null,
    agents: Map<string, AgentEntry>,
    now: number,
  ): void {
    if (!session) return;
    for (const record of [session.drafter ?? null, session.implementer ?? null]) {
      if (!record) continue;
      const entry = agents.get(record.terminalId);
      if (entry) this.busy.observe(record.terminalId, entry.state, now);
    }
  }

  private busyConflict(
    session: SessionRecord | null,
    agents: Map<string, AgentEntry>,
    now: number,
  ): RequestFailure | null {
    if (!session) return null;
    const drafter = session.drafter ?? null;
    if (drafter) {
      const entry = agents.get(drafter.terminalId);
      if (this.busy.isBusy(drafter.terminalId, entry?.state, now)) {
        return {
          error: { code: 'conflict', reason: 'drafter_busy', terminalId: drafter.terminalId },
        };
      }
    }
    const implementer = session.implementer ?? null;
    if (implementer) {
      const entry = agents.get(implementer.terminalId);
      if (this.busy.isBusy(implementer.terminalId, entry?.state, now)) {
        return {
          error: { code: 'conflict', reason: 'implementer_busy', terminalId: implementer.terminalId },
        };
      }
    }
    return null;
  }

  private async readSessionSafe(ctx: ChangeJobContext, change: string): Promise<SessionRecord | null> {
    try {
      const result = await ctx.store.readSession(change);
      if (result.warning !== null) {
        this.bridge.log(result.warning);
      }
      return result.value;
    } catch (error) {
      this.bridge.log(
        `read session failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async writeSessionSafe(
    ctx: ChangeJobContext,
    change: string,
    session: SessionRecord,
  ): Promise<boolean> {
    try {
      await ctx.store.writeSession(change, session);
      return true;
    } catch (error) {
      this.bridge.log(
        `write session failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private async renderTemplate(
    templateName: string,
    replacements: Record<string, string>,
  ): Promise<string> {
    const template = await readFile(path.join(this.pluginRoot, 'prompts', templateName), 'utf8');
    // One pass, so that text written by the person is never treated as a template.
    return template.replace(/\{\{[A-Z_]+\}\}/g, (token) => replacements[token] ?? token);
  }

  private async resolveDifferences(
    ctx: ChangeJobContext,
    raw: unknown,
  ): Promise<
    | { ok: true; differences: SelectedDifference[] }
    | { ok: false; failure: RequestFailure }
  > {
    if (!Array.isArray(raw)) {
      return { ok: false, failure: { error: { code: 'invalid_params', reason: 'invalid_params' } } };
    }
    const resolved: SelectedDifference[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (!isObject(item)) {
        return { ok: false, failure: { error: { code: 'invalid_params', reason: 'invalid_params' } } };
      }
      const capability = item.capability;
      if (typeof capability !== 'string' || !SAFE_CHANGE.test(capability)) {
        return { ok: false, failure: { error: { code: 'invalid_params', reason: 'invalid_params' } } };
      }
      let change: string | undefined;
      if (item.change !== undefined) {
        if (typeof item.change !== 'string' || !SAFE_CHANGE.test(item.change)) {
          return { ok: false, failure: { error: { code: 'invalid_params', reason: 'invalid_params' } } };
        }
        change = item.change;
      }
      if (typeof item.at !== 'string' || item.at.length === 0) {
        return { ok: false, failure: { error: { code: 'invalid_params', reason: 'invalid_params' } } };
      }
      if (
        typeof item.index !== 'number' ||
        !Number.isInteger(item.index) ||
        item.index < 0
      ) {
        return { ok: false, failure: { error: { code: 'invalid_params', reason: 'invalid_params' } } };
      }

      let record: import('./core/store.ts').DriftRecord | null = null;
      if (change !== undefined) {
        const result = await ctx.store.readChangeDrift(change);
        if (result.warning !== null) this.bridge.log(result.warning);
        record = result.value?.capabilities[capability] ?? null;
      } else {
        const result = await ctx.store.readCapabilityDrift(capability);
        if (result.warning !== null) this.bridge.log(result.warning);
        record = result.value;
      }
      if (record === null || record.status === 'running' || record.status === 'failed') {
        return {
          ok: false,
          failure: { error: { code: 'conflict', reason: 'comparison_not_found' } },
        };
      }
      if (record.at !== item.at) {
        return {
          ok: false,
          failure: { error: { code: 'conflict', reason: 'comparison_changed' } },
        };
      }
      const difference = record.differences[item.index];
      if (difference === undefined) {
        return {
          ok: false,
          failure: { error: { code: 'conflict', reason: 'comparison_changed' } },
        };
      }
      const dedupeKey = `${change ?? ''}\0${capability}\0${item.at}\0${String(item.index)}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const selected: SelectedDifference = {
        ...difference,
        capability,
        at: item.at,
        index: item.index,
      };
      if (change !== undefined) selected.change = change;
      resolved.push(selected);
    }
    return { ok: true, differences: resolved };
  }

  private async renderPrompt(
    ctx: ChangeJobContext,
    change: string,
    options: { description?: string; differences?: SelectedDifference[] },
  ): Promise<string> {
    const changeDir = path.join(ctx.root, 'openspec', 'changes', change);
    const descriptionSection =
      options.description === undefined
        ? `Continue the existing change in ${changeDir}. Read the artifacts that already exist and complete the missing ones.`
        : `<user_description>\n${neutralizeBlockTags(
            neutralizeBlockTags(options.description, 'user_description'),
            'differences',
          )}\n</user_description>`;
    const differencesSection =
      options.differences && options.differences.length > 0
        ? `<differences>\n${safeJsonBlock(options.differences)}\n</differences>`
        : 'None.';
    return await this.renderTemplate('draft.md', {
      '{{WORKSPACE_PATH}}': ctx.root,
      '{{CHANGE_NAME}}': change,
      '{{CHANGE_DIR}}': changeDir,
      '{{OPENSPEC_PATH}}': ctx.openspecPath,
      '{{EGM_PATH}}': ctx.egmPath,
      '{{DESCRIPTION_SECTION}}': descriptionSection,
      '{{DIFFERENCES_SECTION}}': differencesSection,
    });
  }

  private async renderFixPrompt(
    ctx: ChangeJobContext,
    change: string,
  ): Promise<string> {
    const changeDir = path.join(ctx.root, 'openspec', 'changes', change);
    return await this.renderTemplate('fix.md', {
      '{{WORKSPACE_PATH}}': ctx.root,
      '{{CHANGE_NAME}}': change,
      '{{CHANGE_DIR}}': changeDir,
      '{{OPENSPEC_PATH}}': ctx.openspecPath,
      '{{EGM_PATH}}': ctx.egmPath,
      '{{ACCEPTED_PATH}}': ctx.store.acceptedPath(change),
    });
  }

  private async renderImplementPrompt(
    ctx: ChangeJobContext,
    change: string,
    tasks: { completed: number; total: number },
  ): Promise<string> {
    const changeDir = path.join(ctx.root, 'openspec', 'changes', change);
    const pending = Math.max(0, tasks.total - tasks.completed);
    return await this.renderTemplate('implement.md', {
      '{{WORKSPACE_PATH}}': ctx.root,
      '{{CHANGE_NAME}}': change,
      '{{CHANGE_DIR}}': changeDir,
      '{{OPENSPEC_PATH}}': ctx.openspecPath,
      '{{EGM_PATH}}': ctx.egmPath,
      '{{TASKS_PROGRESS}}': `${String(tasks.completed)}/${String(tasks.total)}`,
      '{{TASKS_PENDING}}': String(pending),
    });
  }

  private async writePromptSafe(
    ctx: ChangeJobContext,
    change: string,
    phase: PromptPhase,
    content: string,
  ): Promise<string | null> {
    try {
      await ctx.store.writePrompt(change, phase, content);
      return ctx.store.promptPath(change, phase);
    } catch (error) {
      this.bridge.log(
        `write prompt failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private jobRecord(phase: PromptPhase, profile: StoredProfile, atIso: string): JobRecord {
    return {
      phase,
      agent: profile.agent,
      model: profile.model,
      effort: profile.effort,
      at: atIso,
    };
  }

  private newSession(): SessionRecord {
    return { version: 1, jobs: [] };
  }

  async createChange(
    ctx: ChangeJobContext,
    input: ChangeCreateInput,
  ): Promise<Response<ChangeJobResponse>> {
    const name = input.name;
    const nameError = typeof name === 'string' ? validateNewChangeName(name) : 'invalid_change_name';
    if (nameError !== null) {
      return { error: { code: 'invalid_params', reason: nameError } };
    }
    if (typeof name !== 'string') {
      return { error: { code: 'invalid_params', reason: 'invalid_change_name' } };
    }
    if (typeof input.description !== 'string' || input.description.trim() === '') {
      return { error: { code: 'invalid_params', reason: 'invalid_params' } };
    }
    const changeDir = path.join(ctx.root, 'openspec', 'changes', name);
    if (isDirectorySync(changeDir)) {
      return { error: { code: 'conflict', reason: 'change_exists' } };
    }
    const releaseLock = this.tryLockChange(ctx.root, name);
    if (releaseLock === null) {
      return { error: { code: 'conflict', reason: 'change_locked' } };
    }
    try {
      let resolvedDifferences: SelectedDifference[] | undefined;
      if (input.differences !== undefined) {
        const resolved = await this.resolveDifferences(ctx, input.differences);
        if (!resolved.ok) return resolved.failure;
        resolvedDifferences = resolved.differences;
      }
      const profileResult = await this.resolveProfileFor('draft', input.profile);
      if (!profileResult.ok) return profileResult.failure;
      const profile = profileResult.profile;

      const existingSession = await this.readSessionSafe(ctx, name);
      const now = this.now();
      if (existingSession) {
        this.seedSessionBusy(existingSession);
        const agents = await this.agentsMap(ctx.workspaceId);
        if (agents === null) return AGENTS_UNKNOWN;
        this.observeSession(existingSession, agents, now);
        const conflict = this.busyConflict(existingSession, agents, now);
        if (conflict) return conflict;
      }

      const prompt = await this.renderPrompt(ctx, name, {
        description: input.description,
        differences: resolvedDifferences,
      });
      const promptPath = await this.writePromptSafe(ctx, name, 'draft', prompt);
      if (promptPath === null) {
        return { error: { code: 'action_failed', reason: 'internal_error' } };
      }
      const promptLine = singleLine(`Read the prompt file at ${promptPath} and follow it.`);
      const launched = await this.cli.launch({
        workspacePath: ctx.root,
        agent: profile.agent,
        model: profile.model,
        effort: profile.effort,
        prompt: promptLine,
      });
      if (!launched.ok) {
        const failure: RequestFailure = {
          error: { code: 'action_failed', reason: launched.reason },
        };
        if (launched.detail !== undefined) failure.detail = launched.detail;
        return failure;
      }
      // Launching can take a while: count from when the agent actually started.
      const launchedAt = this.now();
      const iso = new Date(launchedAt).toISOString();
      this.busy.markSent(launched.terminalId, launchedAt);
      const session = this.newSession();
      session.drafter = {
        terminalId: launched.terminalId,
        agent: profile.agent,
        model: profile.model,
        effort: profile.effort,
        startedAt: iso,
        sentAt: iso,
      };
      session.jobs.push(this.jobRecord('draft', profile, iso));
      if (!(await this.writeSessionSafe(ctx, name, session))) {
        return { error: { code: 'action_failed', reason: 'session_save_failed' } };
      }
      return { terminalId: launched.terminalId };
    } finally {
      releaseLock();
    }
  }

  async draftChange(
    ctx: ChangeJobContext,
    input: ChangeDraftInput,
  ): Promise<Response<ChangeJobResponse>> {
    const change = input.change;
    if (typeof change !== 'string' || !SAFE_CHANGE.test(change)) {
      return { error: { code: 'invalid_params', reason: 'invalid_change_name' } };
    }
    const changeDir = path.join(ctx.root, 'openspec', 'changes', change);
    if (!isDirectorySync(changeDir)) {
      return { error: { code: 'invalid_params', reason: 'change_not_found' } };
    }
    const releaseLock = this.tryLockChange(ctx.root, change);
    if (releaseLock === null) {
      return { error: { code: 'conflict', reason: 'change_locked' } };
    }
    try {
      const profileResult = await this.resolveProfileFor('draft', input.profile);
      if (!profileResult.ok) return profileResult.failure;
      const profile = profileResult.profile;

      try {
        const rounds = await ctx.store.listRounds(change);
        if (rounds.values.some((round) => round.status === 'running')) {
          return { error: { code: 'conflict', reason: 'round_running' } };
        }
      } catch (error) {
        this.bridge.log(
          `list rounds failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const session = (await this.readSessionSafe(ctx, change)) ?? this.newSession();
      const now = this.now();
      this.seedSessionBusy(session);
      const agents = await this.agentsMap(ctx.workspaceId);
      if (agents === null) return AGENTS_UNKNOWN;
      this.observeSession(session, agents, now);
      const conflict = this.busyConflict(session, agents, now);
      if (conflict) return conflict;

      const prompt = await this.renderPrompt(ctx, change, {});
      const promptPath = await this.writePromptSafe(ctx, change, 'draft', prompt);
      if (promptPath === null) {
        return { error: { code: 'action_failed', reason: 'internal_error' } };
      }
      const promptLine = singleLine(`Read the prompt file at ${promptPath} and follow it.`);
      const iso = new Date(now).toISOString();

      const drafter = session.drafter ?? null;
      const entry = drafter ? agents.get(drafter.terminalId) : undefined;
      if (
        drafter &&
        entry &&
        entry.state === 'done' &&
        sameProfile(drafter, profile) &&
        !this.busy.isBusy(drafter.terminalId, entry.state, now)
      ) {
        let sendResult: unknown;
        try {
          sendResult = await this.bridge.call('terminal.sendText', {
            terminalId: drafter.terminalId,
            text: promptLine,
            enter: true,
          });
        } catch (error) {
          this.bridge.log(
            `terminal.sendText failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { error: { code: 'action_failed', reason: 'terminal_send_failed' } };
        }
        if (!isObject(sendResult) || sendResult.accepted !== true) {
          return { error: { code: 'action_failed', reason: 'terminal_send_failed' } };
        }
        const updated: SessionRecord = {
          version: 1,
          drafter: { ...drafter, sentAt: iso },
          jobs: [...session.jobs, this.jobRecord('draft', profile, iso)],
        };
        if (session.implementer) updated.implementer = session.implementer;
        this.busy.markSent(drafter.terminalId, now);
        if (!(await this.writeSessionSafe(ctx, change, updated))) {
          return { error: { code: 'action_failed', reason: 'session_save_failed' } };
        }
        return { terminalId: drafter.terminalId };
      }

      const launched = await this.cli.launch({
        workspacePath: ctx.root,
        agent: profile.agent,
        model: profile.model,
        effort: profile.effort,
        prompt: promptLine,
      });
      if (!launched.ok) {
        const failure: RequestFailure = {
          error: { code: 'action_failed', reason: launched.reason },
        };
        if (launched.detail !== undefined) failure.detail = launched.detail;
        return failure;
      }
      const launchedAt = this.now();
      const launchedIso = new Date(launchedAt).toISOString();
      this.busy.markSent(launched.terminalId, launchedAt);
      const updated: SessionRecord = {
        version: 1,
        drafter: {
          terminalId: launched.terminalId,
          agent: profile.agent,
          model: profile.model,
          effort: profile.effort,
          startedAt: launchedIso,
          sentAt: launchedIso,
        },
        jobs: [...session.jobs, this.jobRecord('draft', profile, launchedIso)],
      };
      if (session.implementer) updated.implementer = session.implementer;
      if (!(await this.writeSessionSafe(ctx, change, updated))) {
        return { error: { code: 'action_failed', reason: 'session_save_failed' } };
      }
      return { terminalId: launched.terminalId };
    } finally {
      releaseLock();
    }
  }

  async fixChange(
    ctx: ChangeJobContext,
    input: ChangeJobInput,
  ): Promise<Response<ChangeJobResponse>> {
    const change = input.change;
    if (typeof change !== 'string' || !SAFE_CHANGE.test(change)) {
      return { error: { code: 'invalid_params', reason: 'invalid_change_name' } };
    }
    if (typeof input.planHash !== 'string' || input.planHash.length === 0) {
      return { error: { code: 'invalid_params', reason: 'invalid_params' } };
    }
    const changeDir = path.join(ctx.root, 'openspec', 'changes', change);
    if (!isDirectorySync(changeDir)) {
      return { error: { code: 'conflict', reason: 'change_not_found' } };
    }
    const releaseLock = this.tryLockChange(ctx.root, change);
    if (releaseLock === null) {
      return { error: { code: 'conflict', reason: 'change_locked' } };
    }
    try {
      if (computePlan(changeDir).planHash !== input.planHash) {
        return { error: { code: 'conflict', reason: 'plan_changed' } };
      }
      try {
        const rounds = await ctx.store.listRounds(change);
        if (rounds.values.some((round) => round.status === 'running')) {
          return { error: { code: 'conflict', reason: 'round_running' } };
        }
      } catch (error) {
        this.bridge.log(
          `list rounds failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const profileResult = await this.resolveProfileFor('fix', input.profile);
      if (!profileResult.ok) return profileResult.failure;
      const profile = profileResult.profile;

      const inspected = await this.inspectAgents(ctx, change);
      if (!inspected.ok) return inspected.failure;
      const conflict = this.busyConflict(inspected.session, inspected.agents, inspected.now);
      if (conflict !== null) return conflict;

      const loaded = await loadChangeState(ctx, change);
      if (!loaded.ok) return loaded.failure;
      const state = loaded.state;
      if (state.plan.planHash !== input.planHash) {
        return { error: { code: 'conflict', reason: 'plan_changed' } };
      }
      if (state.findings.accepted === 0) {
        return { error: { code: 'conflict', reason: 'nothing_to_fix' } };
      }

      try {
        await ctx.store.writeAccepted(change, renderAcceptedMarkdown(state));
      } catch (error) {
        this.bridge.log(
          `write accepted failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { error: { code: 'action_failed', reason: 'internal_error' } };
      }
      const prompt = await this.renderFixPrompt(ctx, change);
      const promptPath = await this.writePromptSafe(ctx, change, 'fix', prompt);
      if (promptPath === null) {
        return { error: { code: 'action_failed', reason: 'internal_error' } };
      }
      const promptLine = singleLine(`Read the prompt file at ${promptPath} and follow it.`);
      const now = this.now();
      const iso = new Date(now).toISOString();
      const session = inspected.session ?? this.newSession();
      const drafter = session.drafter ?? null;
      const entry = drafter ? inspected.agents.get(drafter.terminalId) : undefined;
      if (
        drafter &&
        entry &&
        entry.state === 'done' &&
        sameProfile(drafter, profile) &&
        !this.busy.isBusy(drafter.terminalId, entry.state, now)
      ) {
        let sendResult: unknown;
        try {
          sendResult = await this.bridge.call('terminal.sendText', {
            terminalId: drafter.terminalId,
            text: promptLine,
            enter: true,
          });
        } catch (error) {
          this.bridge.log(
            `terminal.sendText failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { error: { code: 'action_failed', reason: 'terminal_send_failed' } };
        }
        if (!isObject(sendResult) || sendResult.accepted !== true) {
          return { error: { code: 'action_failed', reason: 'terminal_send_failed' } };
        }
        const updated: SessionRecord = {
          version: 1,
          drafter: { ...drafter, sentAt: iso },
          jobs: [...session.jobs, this.jobRecord('fix', profile, iso)],
        };
        if (session.implementer) updated.implementer = session.implementer;
        this.busy.markSent(drafter.terminalId, now);
        if (!(await this.writeSessionSafe(ctx, change, updated))) {
          return { error: { code: 'action_failed', reason: 'session_save_failed' } };
        }
        return { terminalId: drafter.terminalId };
      }

      const launched = await this.cli.launch({
        workspacePath: ctx.root,
        agent: profile.agent,
        model: profile.model,
        effort: profile.effort,
        prompt: promptLine,
      });
      if (!launched.ok) {
        const failure: RequestFailure = {
          error: { code: 'action_failed', reason: launched.reason },
        };
        if (launched.detail !== undefined) failure.detail = launched.detail;
        return failure;
      }
      const launchedAt = this.now();
      const launchedIso = new Date(launchedAt).toISOString();
      this.busy.markSent(launched.terminalId, launchedAt);
      const updated: SessionRecord = {
        version: 1,
        drafter: {
          terminalId: launched.terminalId,
          agent: profile.agent,
          model: profile.model,
          effort: profile.effort,
          startedAt: launchedIso,
          sentAt: launchedIso,
        },
        jobs: [...session.jobs, this.jobRecord('fix', profile, launchedIso)],
      };
      if (session.implementer) updated.implementer = session.implementer;
      if (!(await this.writeSessionSafe(ctx, change, updated))) {
        return { error: { code: 'action_failed', reason: 'session_save_failed' } };
      }
      return { terminalId: launched.terminalId };
    } finally {
      releaseLock();
    }
  }

  async implementChange(
    ctx: ChangeJobContext,
    input: ChangeJobInput,
  ): Promise<Response<ChangeJobResponse>> {
    const change = input.change;
    if (typeof change !== 'string' || !SAFE_CHANGE.test(change)) {
      return { error: { code: 'invalid_params', reason: 'invalid_change_name' } };
    }
    if (typeof input.planHash !== 'string' || input.planHash.length === 0) {
      return { error: { code: 'invalid_params', reason: 'invalid_params' } };
    }
    const changeDir = path.join(ctx.root, 'openspec', 'changes', change);
    if (!isDirectorySync(changeDir)) {
      return { error: { code: 'conflict', reason: 'change_not_found' } };
    }
    const releaseLock = this.tryLockChange(ctx.root, change);
    if (releaseLock === null) {
      return { error: { code: 'conflict', reason: 'change_locked' } };
    }
    try {
      if (computePlan(changeDir).planHash !== input.planHash) {
        return { error: { code: 'conflict', reason: 'plan_changed' } };
      }
      try {
        const rounds = await ctx.store.listRounds(change);
        if (rounds.values.some((round) => round.status === 'running')) {
          return { error: { code: 'conflict', reason: 'round_running' } };
        }
      } catch (error) {
        this.bridge.log(
          `list rounds failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const profileResult = await this.resolveProfileFor('implement', input.profile);
      if (!profileResult.ok) return profileResult.failure;
      const profile = profileResult.profile;

      const inspected = await this.inspectAgents(ctx, change);
      if (!inspected.ok) return inspected.failure;
      const conflict = this.busyConflict(inspected.session, inspected.agents, inspected.now);
      if (conflict !== null) return conflict;

      const loaded = await loadChangeState(ctx, change);
      if (!loaded.ok) return loaded.failure;
      const state = loaded.state;
      if (state.plan.planHash !== input.planHash) {
        return { error: { code: 'conflict', reason: 'plan_changed' } };
      }
      if (state.approval === null || state.approval.planHash !== state.plan.planHash) {
        return { error: { code: 'conflict', reason: 'approval_missing' } };
      }
      if (state.findings.hasAutoBlockers) {
        return { error: { code: 'conflict', reason: 'automatic_blockers' } };
      }

      const prompt = await this.renderImplementPrompt(ctx, change, state.tasks);
      const promptPath = await this.writePromptSafe(ctx, change, 'implement', prompt);
      if (promptPath === null) {
        return { error: { code: 'action_failed', reason: 'internal_error' } };
      }
      const promptLine = singleLine(`Read the prompt file at ${promptPath} and follow it.`);
      const launched = await this.cli.launch({
        workspacePath: ctx.root,
        agent: profile.agent,
        model: profile.model,
        effort: profile.effort,
        prompt: promptLine,
      });
      if (!launched.ok) {
        const failure: RequestFailure = {
          error: { code: 'action_failed', reason: launched.reason },
        };
        if (launched.detail !== undefined) failure.detail = launched.detail;
        return failure;
      }
      const launchedAt = this.now();
      const launchedIso = new Date(launchedAt).toISOString();
      this.busy.markSent(launched.terminalId, launchedAt);
      const session = inspected.session ?? this.newSession();
      const updated: SessionRecord = {
        version: 1,
        implementer: {
          terminalId: launched.terminalId,
          agent: profile.agent,
          model: profile.model,
          effort: profile.effort,
          startedAt: launchedIso,
          sentAt: launchedIso,
        },
        jobs: [...session.jobs, this.jobRecord('implement', profile, launchedIso)],
      };
      if (session.drafter) updated.drafter = session.drafter;
      if (!(await this.writeSessionSafe(ctx, change, updated))) {
        return { error: { code: 'action_failed', reason: 'session_save_failed' } };
      }
      return { terminalId: launched.terminalId };
    } finally {
      releaseLock();
    }
  }
}
