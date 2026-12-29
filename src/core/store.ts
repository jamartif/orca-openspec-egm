import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { run } from './process.ts';

export const REGISTRY_VERSION = 1 as const;

export const PROMPT_PHASES = ['draft', 'fix', 'implement'] as const;
export type PromptPhase = (typeof PROMPT_PHASES)[number];
export type Phase = PromptPhase;

export type Severity = 'blocker' | 'major' | 'nit';
export type ReviewMode = 'quick' | 'full';
export type RoundStatus = 'running' | 'finished' | 'incomplete' | 'interrupted' | 'cancelled';
export type ReviewerStatus = 'pending' | 'running' | 'finished' | 'failed';
export type FindingSource = 'check' | 'reviewer';

export interface FindingReport {
  reviewer: string;
  problem: string;
  suggestion: string;
}

export interface FindingRecord {
  key: string;
  source: FindingSource;
  severity: Severity;
  file: string;
  quote: string;
  verified: boolean;
  reports: FindingReport[];
}

export interface ReviewerRecord {
  stage: string;
  name: string;
  cli: string;
  model: string;
  effort: string;
  status: ReviewerStatus;
  error: string | null;
  usage: Record<string, unknown> | null;
  summary: string | null;
  whatThisProposes?: string | null;
  howTheSystemWorks?: string | null;
}

export interface RoundRecord {
  version: 1;
  id: string;
  mode: ReviewMode;
  planHash: string;
  fileHashes: Record<string, string>;
  status: RoundStatus;
  startedAt: string;
  finishedAt: string | null;
  reviewers: ReviewerRecord[];
  findings: FindingRecord[];
}

export interface TerminalRecord {
  terminalId: string;
  agent: string;
  model: string;
  effort: string;
  startedAt: string;
  sentAt?: string | null;
}

export interface JobRecord {
  phase: Phase;
  agent: string;
  model: string;
  effort: string;
  at: string;
}

export interface SessionRecord {
  version: 1;
  drafter?: TerminalRecord | null;
  implementer?: TerminalRecord | null;
  jobs: JobRecord[];
}

export type DecisionKind = 'accepted' | 'dismissed';

export interface DecisionRecord {
  decision: DecisionKind;
  reason: string;
  severity: Severity;
  reviewers: string[];
  planHash: string;
  roundId: string;
  at: string;
}

export interface DecisionsRecord {
  version: 1;
  decisions: Record<string, DecisionRecord>;
}

export type ApprovalReviewMode = 'quick' | 'full' | 'none';

export interface ApprovalRecord {
  version: 1;
  planHash: string;
  fileHashes: Record<string, string>;
  reviewMode: ApprovalReviewMode;
  roundId: string | null;
  at: string;
}

export type DriftStatus = 'running' | 'match' | 'differences' | 'failed';
export type DriftKind = 'missing' | 'deviation';
export type DriftPriority = 'high' | 'medium' | 'low';
export type DriftAction = 'code' | 'spec';

export interface DriftDifference {
  requirement: string;
  kind: DriftKind;
  priority: DriftPriority;
  specSays: string;
  codeDoes: string;
  file: string;
  quote: string;
  action: DriftAction;
  verified: boolean;
}

export interface DriftRecord {
  version: 1;
  cli: string;
  model: string;
  effort: string;
  specHash: string;
  head: string;
  worktreeHash: string;
  at: string;
  status: DriftStatus;
  error: string | null;
  differences: DriftDifference[];
}

export interface ChangeDriftRecord {
  version: 1;
  capabilities: Record<string, DriftRecord>;
}

export interface ReadResult<T> {
  value: T | null;
  warning: string | null;
}

export interface ListResult<T> {
  values: T[];
  warnings: string[];
}

const SAFE_CHANGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_ROUND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/;

const SEVERITIES: readonly Severity[] = ['blocker', 'major', 'nit'];
const REVIEW_MODES: readonly ReviewMode[] = ['quick', 'full'];
const ROUND_STATUSES: readonly RoundStatus[] = ['running', 'finished', 'incomplete', 'interrupted', 'cancelled'];
const REVIEWER_STATUSES: readonly ReviewerStatus[] = ['pending', 'running', 'finished', 'failed'];
const FINDING_SOURCES: readonly FindingSource[] = ['check', 'reviewer'];
const DECISION_KINDS: readonly DecisionKind[] = ['accepted', 'dismissed'];
const APPROVAL_MODES: readonly ApprovalReviewMode[] = ['quick', 'full', 'none'];
const DRIFT_STATUSES: readonly DriftStatus[] = ['running', 'match', 'differences', 'failed'];
const DRIFT_KINDS: readonly DriftKind[] = ['missing', 'deviation'];
const DRIFT_PRIORITIES: readonly DriftPriority[] = ['high', 'medium', 'low'];
const DRIFT_ACTIONS: readonly DriftAction[] = ['code', 'spec'];

function assertChangeName(name: string): void {
  if (typeof name !== 'string' || !SAFE_CHANGE_NAME.test(name)) {
    throw new Error(`Invalid change name: ${JSON.stringify(name)}`);
  }
}

function assertCapabilityName(name: string): void {
  if (typeof name !== 'string' || !SAFE_CHANGE_NAME.test(name)) {
    throw new Error(`Invalid capability name: ${JSON.stringify(name)}`);
  }
}

function assertRoundName(name: string): void {
  if (typeof name !== 'string' || !SAFE_ROUND_NAME.test(name)) {
    throw new Error(`Invalid round id: ${JSON.stringify(name)}`);
  }
}

function assertPhase(phase: string): asserts phase is PromptPhase {
  if (!(PROMPT_PHASES as readonly string[]).includes(phase)) {
    throw new Error(`Invalid prompt phase: ${JSON.stringify(phase)}`);
  }
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label}: expected an array`);
  return value;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label}: expected a string`);
  return value;
}

function requireVersion(value: Record<string, unknown>, label: string): void {
  if (value.version !== REGISTRY_VERSION) {
    throw new Error(`${label}: version must be ${REGISTRY_VERSION}`);
  }
}

function requireOneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`${label}: unexpected value ${JSON.stringify(value)}`);
  }
  return value as T;
}

function requireNullableString(value: unknown, label: string): string | null {
  if (value === null) return null;
  return requireString(value, label);
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label}: expected a boolean`);
  return value;
}

function requireStringArray(value: unknown, label: string): string[] {
  const items = requireArray(value, label);
  items.forEach((item, index) => requireString(item, `${label}[${index}]`));
  return items as string[];
}

function requireStringMap(value: unknown, label: string): Record<string, string> {
  const record = requireRecord(value, label);
  for (const [key, item] of Object.entries(record)) {
    requireString(item, `${label}.${key}`);
  }
  return record as Record<string, string>;
}

function requireNullableUsage(value: unknown, label: string): Record<string, unknown> | null {
  if (value === null) return null;
  return requireRecord(value, label);
}

function assertFinding(value: unknown, label: string): void {
  const record = requireRecord(value, label);
  requireString(record.key, `${label}.key`);
  requireOneOf(record.source, FINDING_SOURCES, `${label}.source`);
  requireOneOf(record.severity, SEVERITIES, `${label}.severity`);
  requireString(record.file, `${label}.file`);
  requireString(record.quote, `${label}.quote`);
  requireBoolean(record.verified, `${label}.verified`);
  const reports = requireArray(record.reports, `${label}.reports`);
  reports.forEach((item, index) => {
    const reportLabel = `${label}.reports[${index}]`;
    const report = requireRecord(item, reportLabel);
    requireString(report.reviewer, `${reportLabel}.reviewer`);
    requireString(report.problem, `${reportLabel}.problem`);
    requireString(report.suggestion, `${reportLabel}.suggestion`);
  });
}

function assertReviewer(value: unknown, label: string): void {
  const record = requireRecord(value, label);
  requireString(record.stage, `${label}.stage`);
  requireString(record.name, `${label}.name`);
  requireString(record.cli, `${label}.cli`);
  requireString(record.model, `${label}.model`);
  requireString(record.effort, `${label}.effort`);
  requireOneOf(record.status, REVIEWER_STATUSES, `${label}.status`);
  requireNullableString(record.error, `${label}.error`);
  requireNullableUsage(record.usage, `${label}.usage`);
  requireNullableString(record.summary, `${label}.summary`);
  if (record.whatThisProposes !== undefined && record.whatThisProposes !== null) {
    requireString(record.whatThisProposes, `${label}.whatThisProposes`);
  }
  if (record.howTheSystemWorks !== undefined && record.howTheSystemWorks !== null) {
    requireString(record.howTheSystemWorks, `${label}.howTheSystemWorks`);
  }
}

function parseRoundRecord(value: unknown, label: string): RoundRecord {
  const record = requireRecord(value, label);
  requireVersion(record, label);
  const id = requireString(record.id, `${label}.id`);
  try {
    assertRoundName(id);
  } catch {
    throw new Error(`${label}.id: invalid round id`);
  }
  requireOneOf(record.mode, REVIEW_MODES, `${label}.mode`);
  requireString(record.planHash, `${label}.planHash`);
  requireStringMap(record.fileHashes, `${label}.fileHashes`);
  requireOneOf(record.status, ROUND_STATUSES, `${label}.status`);
  requireString(record.startedAt, `${label}.startedAt`);
  requireNullableString(record.finishedAt, `${label}.finishedAt`);
  const reviewers = requireArray(record.reviewers, `${label}.reviewers`);
  reviewers.forEach((item, index) => assertReviewer(item, `${label}.reviewers[${index}]`));
  const findings = requireArray(record.findings, `${label}.findings`);
  findings.forEach((item, index) => assertFinding(item, `${label}.findings[${index}]`));
  return value as RoundRecord;
}

function assertTerminal(value: unknown, label: string): void {
  const record = requireRecord(value, label);
  requireString(record.terminalId, `${label}.terminalId`);
  requireString(record.agent, `${label}.agent`);
  requireString(record.model, `${label}.model`);
  requireString(record.effort, `${label}.effort`);
  requireString(record.startedAt, `${label}.startedAt`);
  if (record.sentAt !== undefined) {
    requireNullableString(record.sentAt, `${label}.sentAt`);
  }
}

function parseSessionRecord(value: unknown, label: string): SessionRecord {
  const record = requireRecord(value, label);
  requireVersion(record, label);
  if (record.drafter !== undefined && record.drafter !== null) {
    assertTerminal(record.drafter, `${label}.drafter`);
  }
  if (record.implementer !== undefined && record.implementer !== null) {
    assertTerminal(record.implementer, `${label}.implementer`);
  }
  const jobs = requireArray(record.jobs, `${label}.jobs`);
  jobs.forEach((item, index) => {
    const jobLabel = `${label}.jobs[${index}]`;
    const job = requireRecord(item, jobLabel);
    requireOneOf(job.phase, PROMPT_PHASES, `${jobLabel}.phase`);
    requireString(job.agent, `${jobLabel}.agent`);
    requireString(job.model, `${jobLabel}.model`);
    requireString(job.effort, `${jobLabel}.effort`);
    requireString(job.at, `${jobLabel}.at`);
  });
  return value as SessionRecord;
}

function parseDecisionsRecord(value: unknown, label: string): DecisionsRecord {
  const record = requireRecord(value, label);
  requireVersion(record, label);
  const decisions = requireRecord(record.decisions, `${label}.decisions`);
  for (const [key, item] of Object.entries(decisions)) {
    const decisionLabel = `${label}.decisions[${JSON.stringify(key)}]`;
    const decision = requireRecord(item, decisionLabel);
    const kind = requireOneOf(decision.decision, DECISION_KINDS, `${decisionLabel}.decision`);
    const reason = requireString(decision.reason, `${decisionLabel}.reason`);
    const severity = requireOneOf(decision.severity, SEVERITIES, `${decisionLabel}.severity`);
    requireStringArray(decision.reviewers, `${decisionLabel}.reviewers`);
    requireString(decision.planHash, `${decisionLabel}.planHash`);
    requireString(decision.roundId, `${decisionLabel}.roundId`);
    requireString(decision.at, `${decisionLabel}.at`);
    if (kind === 'dismissed' && (severity === 'blocker' || severity === 'major') && reason.trim() === '') {
      throw new Error(`${decisionLabel}: dismissing a ${severity} requires a reason`);
    }
  }
  return value as DecisionsRecord;
}

function parseApprovalRecord(value: unknown, label: string): ApprovalRecord {
  const record = requireRecord(value, label);
  requireVersion(record, label);
  requireString(record.planHash, `${label}.planHash`);
  requireStringMap(record.fileHashes, `${label}.fileHashes`);
  requireOneOf(record.reviewMode, APPROVAL_MODES, `${label}.reviewMode`);
  requireNullableString(record.roundId, `${label}.roundId`);
  requireString(record.at, `${label}.at`);
  return value as ApprovalRecord;
}

function assertDriftDifference(value: unknown, label: string): void {
  const record = requireRecord(value, label);
  requireString(record.requirement, `${label}.requirement`);
  requireOneOf(record.kind, DRIFT_KINDS, `${label}.kind`);
  requireOneOf(record.priority, DRIFT_PRIORITIES, `${label}.priority`);
  requireString(record.specSays, `${label}.specSays`);
  requireString(record.codeDoes, `${label}.codeDoes`);
  requireString(record.file, `${label}.file`);
  requireString(record.quote, `${label}.quote`);
  requireOneOf(record.action, DRIFT_ACTIONS, `${label}.action`);
  requireBoolean(record.verified, `${label}.verified`);
}

function parseDriftRecord(value: unknown, label: string): DriftRecord {
  const record = requireRecord(value, label);
  requireVersion(record, label);
  requireString(record.cli, `${label}.cli`);
  requireString(record.model, `${label}.model`);
  requireString(record.effort, `${label}.effort`);
  requireString(record.specHash, `${label}.specHash`);
  requireString(record.head, `${label}.head`);
  requireString(record.worktreeHash, `${label}.worktreeHash`);
  requireString(record.at, `${label}.at`);
  requireOneOf(record.status, DRIFT_STATUSES, `${label}.status`);
  requireNullableString(record.error, `${label}.error`);
  const differences = requireArray(record.differences, `${label}.differences`);
  differences.forEach((item, index) => assertDriftDifference(item, `${label}.differences[${index}]`));
  return value as DriftRecord;
}

function parseChangeDriftRecord(value: unknown, label: string): ChangeDriftRecord {
  const record = requireRecord(value, label);
  requireVersion(record, label);
  const capabilities = requireRecord(record.capabilities, `${label}.capabilities`);
  for (const [key, item] of Object.entries(capabilities)) {
    try {
      assertCapabilityName(key);
    } catch {
      throw new Error(`${label}.capabilities: invalid capability name ${JSON.stringify(key)}`);
    }
    parseDriftRecord(item, `${label}.capabilities.${key}`);
  }
  return value as ChangeDriftRecord;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export function registryPath(gitDir: string): string {
  return path.join(gitDir, 'orca-openspec-egm', 'v1');
}

export async function findRegistryRoot(repoDir: string): Promise<string> {
  const cwd = path.resolve(repoDir);
  const result = await run('git', ['rev-parse', '--absolute-git-dir'], {
    cwd,
    timeoutMs: 30_000,
    maxOutputBytes: 10 * 1024 * 1024,
  });
  if (result.failure !== null || result.code !== 0) {
    const detail = result.stderr.trim() || result.error || result.failure || `exit code ${String(result.code)}`;
    throw new Error(`Unable to locate the Git directory for ${cwd}: ${detail}`);
  }
  const gitDir = result.stdout.trim();
  if (gitDir === '') throw new Error(`git rev-parse returned an empty Git directory for ${cwd}`);
  return registryPath(path.resolve(cwd, gitDir));
}

async function atomicWriteText(file: string, content: string): Promise<void> {
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true });
  const temp = path.join(directory, `.${path.basename(file)}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function atomicWriteJson(file: string, value: unknown): Promise<void> {
  await atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`);
}

export class Store {
  readonly repoDir: string;
  readonly registryDir: string;

  private constructor(repoDir: string, registryDir: string) {
    this.repoDir = repoDir;
    this.registryDir = registryDir;
  }

  static async open(repoDir: string): Promise<Store> {
    const cwd = path.resolve(repoDir);
    return new Store(cwd, await findRegistryRoot(cwd));
  }

  changeDir(change: string): string {
    assertChangeName(change);
    return path.join(this.registryDir, 'changes', change);
  }

  roundsDir(change: string): string {
    return path.join(this.changeDir(change), 'rounds');
  }

  sessionPath(change: string): string {
    return path.join(this.changeDir(change), 'session.json');
  }

  decisionsPath(change: string): string {
    return path.join(this.changeDir(change), 'decisions.json');
  }

  approvalPath(change: string): string {
    return path.join(this.changeDir(change), 'approval.json');
  }

  roundPath(change: string, roundId: string): string {
    assertRoundName(roundId);
    return path.join(this.roundsDir(change), `${roundId}.json`);
  }

  promptPath(change: string, phase: string): string {
    assertPhase(phase);
    return path.join(this.changeDir(change), `prompt-${phase}.md`);
  }

  acceptedPath(change: string): string {
    return path.join(this.changeDir(change), 'accepted.md');
  }

  capabilityDriftPath(capability: string): string {
    assertCapabilityName(capability);
    return path.join(this.registryDir, 'drift', 'capabilities', `${capability}.json`);
  }

  changeDriftPath(change: string): string {
    assertChangeName(change);
    return path.join(this.registryDir, 'drift', 'changes', `${change}.json`);
  }

  async writeSession(change: string, record: SessionRecord): Promise<void> {
    const file = this.sessionPath(change);
    const parsed = parseSessionRecord(record, file);
    await atomicWriteJson(file, parsed);
  }

  async readSession(change: string): Promise<ReadResult<SessionRecord>> {
    const file = this.sessionPath(change);
    return this.loadJson(file, parseSessionRecord);
  }

  async writeRound(change: string, record: RoundRecord): Promise<void> {
    const file = this.roundPath(change, record.id);
    const parsed = parseRoundRecord(record, file);
    await atomicWriteJson(file, parsed);
  }

  async readRound(change: string, roundId: string): Promise<ReadResult<RoundRecord>> {
    const file = this.roundPath(change, roundId);
    return this.loadJson(file, parseRoundRecord);
  }

  async listRounds(change: string): Promise<ListResult<RoundRecord>> {
    const directory = this.roundsDir(change);
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (isMissingFile(error)) return { values: [], warnings: [] };
      throw error;
    }
    const values: RoundRecord[] = [];
    const warnings: string[] = [];
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const result = await this.readRound(change, name.slice(0, -'.json'.length));
      if (result.value !== null) values.push(result.value);
      if (result.warning !== null) warnings.push(result.warning);
    }
    values.sort((a, b) => {
      const byStart = b.startedAt.localeCompare(a.startedAt);
      return byStart !== 0 ? byStart : b.id.localeCompare(a.id);
    });
    return { values, warnings };
  }

  async writeDecisions(change: string, record: DecisionsRecord): Promise<void> {
    const file = this.decisionsPath(change);
    const parsed = parseDecisionsRecord(record, file);
    await atomicWriteJson(file, parsed);
  }

  async readDecisions(change: string): Promise<ReadResult<DecisionsRecord>> {
    const file = this.decisionsPath(change);
    return this.loadJson(file, parseDecisionsRecord);
  }

  async writeApproval(change: string, record: ApprovalRecord): Promise<void> {
    const file = this.approvalPath(change);
    const parsed = parseApprovalRecord(record, file);
    await atomicWriteJson(file, parsed);
  }

  async readApproval(change: string): Promise<ReadResult<ApprovalRecord>> {
    const file = this.approvalPath(change);
    return this.loadJson(file, parseApprovalRecord);
  }

  async writePrompt(change: string, phase: string, content: string): Promise<void> {
    if (typeof content !== 'string') throw new Error('Prompt content must be a string');
    await atomicWriteText(this.promptPath(change, phase), content);
  }

  async readPrompt(change: string, phase: string): Promise<ReadResult<string>> {
    return this.loadText(this.promptPath(change, phase));
  }

  async writeAccepted(change: string, content: string): Promise<void> {
    if (typeof content !== 'string') throw new Error('Accepted findings content must be a string');
    await atomicWriteText(this.acceptedPath(change), content);
  }

  async readAccepted(change: string): Promise<ReadResult<string>> {
    return this.loadText(this.acceptedPath(change));
  }

  async writeCapabilityDrift(capability: string, record: DriftRecord): Promise<void> {
    const file = this.capabilityDriftPath(capability);
    const parsed = parseDriftRecord(record, file);
    await atomicWriteJson(file, parsed);
  }

  async readCapabilityDrift(capability: string): Promise<ReadResult<DriftRecord>> {
    const file = this.capabilityDriftPath(capability);
    return this.loadJson(file, parseDriftRecord);
  }

  async writeChangeDrift(change: string, record: ChangeDriftRecord): Promise<void> {
    const file = this.changeDriftPath(change);
    const parsed = parseChangeDriftRecord(record, file);
    await atomicWriteJson(file, parsed);
  }

  async readChangeDrift(change: string): Promise<ReadResult<ChangeDriftRecord>> {
    const file = this.changeDriftPath(change);
    return this.loadJson(file, parseChangeDriftRecord);
  }

  async removeChange(change: string): Promise<void> {
    const directory = this.changeDir(change);
    const driftFile = this.changeDriftPath(change);
    await Promise.all([rm(directory, { recursive: true, force: true }), rm(driftFile, { force: true })]);
  }

  private async loadJson<T>(file: string, parse: (value: unknown, label: string) => T): Promise<ReadResult<T>> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissingFile(error)) return { value: null, warning: null };
      return this.markDamaged(file, `cannot read registry file ${file}: ${errorMessage(error)}`);
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return { value: parse(parsed, file), warning: null };
    } catch (error) {
      return this.markDamaged(file, `invalid registry file ${file}: ${errorMessage(error)}`);
    }
  }

  private async loadText(file: string): Promise<ReadResult<string>> {
    try {
      return { value: await readFile(file, 'utf8'), warning: null };
    } catch (error) {
      if (isMissingFile(error)) return { value: null, warning: null };
      return this.markDamaged(file, `cannot read registry file ${file}: ${errorMessage(error)}`);
    }
  }

  private async markDamaged(file: string, reason: string): Promise<ReadResult<never>> {
    let target = `${file}.damaged`;
    let suffix = 1;
    while (await pathExists(target)) {
      target = `${file}.damaged.${String(suffix)}`;
      suffix += 1;
    }
    try {
      await rename(file, target);
    } catch (error) {
      return {
        value: null,
        warning: `${reason}; could not preserve it as ${target}: ${errorMessage(error)}`,
      };
    }
    return { value: null, warning: `${reason}; preserved as ${target}` };
  }
}
