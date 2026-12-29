import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { normalizeWhitespace, verifyQuote } from './findings.ts';
import type { ValidationResult } from './findings.ts';
import type { LiveProcessRegistry, LiveRecordRef } from './live-processes.ts';
import { normalizeLineEndings } from './plan.ts';
import type { Profile } from './profiles.ts';
import { run } from './process.ts';
import { sharedLimiter } from './queue.ts';
import type { Limiter } from './queue.ts';
import { claudeAdapter } from './reviewers/claude.ts';
import type {
  ReviewerAdapter,
  ReviewerErrorKind,
  ReviewerInput,
  ReviewerResult,
  ReviewerSpawnInfo,
} from './reviewers/types.ts';
import { SnapshotError, createReviewSnapshots } from './snapshot.ts';
import type { ReviewSnapshots, SnapshotErrorReason, SnapshotLimits } from './snapshot.ts';
import type {
  ChangeDriftRecord,
  DriftAction,
  DriftDifference,
  DriftKind,
  DriftPriority,
  DriftRecord,
  Store,
} from './store.ts';

export const DEFAULT_DRIFT_TIMEOUT_MS = 10 * 60_000;
export const DRIFT_PROMPT_FILE = 'drift.md';

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REQUIREMENT_HEADER = /^###\s*Requirement:\s*(.+)\s*$/i;
const REMOVED_BULLET = /^\s*[-*+]\s*`?###\s*Requirement:\s*(.+?)`?\s*$/;
const RENAME_FROM = /^\s*[-*+]?\s*FROM:\s*`?###\s*Requirement:\s*(.+?)`?\s*$/;
const RENAME_TO = /^\s*[-*+]?\s*TO:\s*`?###\s*Requirement:\s*(.+?)`?\s*$/;

const DIFFERENCE_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'requirement',
    'kind',
    'priority',
    'specSays',
    'codeDoes',
    'file',
    'quote',
    'action',
  ],
  properties: {
    requirement: { type: 'string', minLength: 1 },
    kind: { type: 'string', enum: ['missing', 'deviation'] },
    priority: { type: 'string', enum: ['high', 'medium', 'low'] },
    specSays: { type: 'string', minLength: 1 },
    codeDoes: { type: 'string', minLength: 1 },
    file: { type: 'string' },
    quote: { type: 'string' },
    action: { type: 'string', enum: ['code', 'spec'] },
  },
} as const;

export const DRIFT_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['differences'],
  properties: {
    differences: {
      type: 'array',
      items: DIFFERENCE_JSON_SCHEMA,
    },
  },
} as const;

export interface DriftDifferenceInput {
  requirement: string;
  kind: DriftKind;
  priority: DriftPriority;
  specSays: string;
  codeDoes: string;
  file: string;
  quote: string;
  action: DriftAction;
}

export interface DriftResponse {
  differences: DriftDifferenceInput[];
}

export interface DriftUpdate {
  change: string | null;
  capability: string;
  record: DriftRecord;
}

export interface DriftRunResult {
  change: string | null;
  capabilities: Record<string, DriftRecord>;
  cancelled: boolean;
}

export interface DriftHandle {
  readonly change: string | null;
  readonly capabilities: readonly string[];
  /** Records as written when the run started (all `running`). */
  readonly initial: Readonly<Record<string, DriftRecord>>;
  readonly done: Promise<DriftRunResult>;
  cancel(): Promise<DriftRunResult>;
}

export type DriftRefusalReason =
  | 'invalid_target'
  | 'invalid_capability'
  | 'invalid_change_name'
  | 'change_not_found'
  | 'missing_spec'
  | 'no_capabilities'
  | 'comparison_running'
  | 'repo_changed'
  | SnapshotErrorReason;

export type DriftStartResult =
  | { ok: true; handle: DriftHandle }
  | { ok: false; reason: DriftRefusalReason; message?: string };

interface BaseDriftOptions {
  store: Store;
  promptsDir: string;
  profile: Profile;
  adapters?: Readonly<Record<string, ReviewerAdapter>>;
  adapter?: ReviewerAdapter;
  cliPaths?: Readonly<Record<string, string>>;
  limiter?: Limiter;
  liveProcesses?: LiveProcessRegistry;
  tempRoot?: string;
  snapshotLimits?: Partial<SnapshotLimits>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (update: DriftUpdate) => void | Promise<void>;
  now?: () => Date;
}

export interface StartCapabilityDriftOptions extends BaseDriftOptions {
  capabilities: readonly string[];
  change?: never;
}

export interface StartChangeDriftOptions extends BaseDriftOptions {
  change: string;
  capabilities?: never;
}

export type StartDriftOptions = StartCapabilityDriftOptions | StartChangeDriftOptions;

export interface DriftTarget {
  change?: string;
  capability: string;
}

export interface RecoverDriftOptions {
  error?: string;
}

interface ResolvedTarget {
  change: string | null;
  capabilities: string[];
  specRels: Map<string, string>;
}

interface RepoFingerprint {
  head: string;
  worktreeHash: string;
  specHashes: Record<string, string>;
}

interface DriftTask {
  capability: string;
  record: DriftRecord;
  prompt: string;
  cwd: string;
}

interface DriftContext {
  store: Store;
  change: string | null;
  capabilities: string[];
  records: Map<string, DriftRecord>;
  /** Capabilities whose final result is already on disk. */
  saved: Set<string>;
  changeRecord: ChangeDriftRecord | null;
  writeKey: string;
  promptTemplate: string;
  snapshotRoot: string;
  snapshotCleanup(): Promise<void>;
  limiter: Limiter;
  liveProcesses: LiveProcessRegistry | undefined;
  adapters: Readonly<Record<string, ReviewerAdapter>> | undefined;
  adapter: ReviewerAdapter | undefined;
  cliPaths: Readonly<Record<string, string>> | undefined;
  timeoutMs: number;
  onProgress: ((update: DriftUpdate) => void | Promise<void>) | undefined;
  now: () => Date;
  cancelController: AbortController;
  stopController: AbortController;
  cancelled: boolean;
  stopRequested: boolean;
  fatalError: { kind: ReviewerErrorKind; message: string } | null;
  externalSignal: AbortSignal | undefined;
  externalAbortListener: (() => void) | undefined;
}

const FATAL_DRIFT_ERRORS: ReadonlySet<ReviewerErrorKind> = new Set([
  'no_session',
  'quota',
  'model_unavailable',
]);

const activeDrifts = new Set<string>();
const driftWriteChains = new Map<string, Promise<void>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function cloneDifference(difference: DriftDifference): DriftDifference {
  return { ...difference };
}

function cloneRecord(record: DriftRecord): DriftRecord {
  return {
    ...record,
    differences: record.differences.map(cloneDifference),
  };
}

function cloneChangeRecord(record: ChangeDriftRecord): ChangeDriftRecord {
  const capabilities: Record<string, DriftRecord> = {};
  for (const [capability, item] of Object.entries(record.capabilities)) {
    capabilities[capability] = cloneRecord(item);
  }
  return { version: 1, capabilities };
}

function enqueueDriftWrite(key: string, write: () => Promise<void>): Promise<void> {
  const previous = driftWriteChains.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(write);
  driftWriteChains.set(key, next);
  void next
    .finally(() => {
      if (driftWriteChains.get(key) === next) driftWriteChains.delete(key);
    })
    .catch(() => undefined);
  return next;
}

function driftWriteKey(store: Store, change: string | null, capability: string | null): string {
  return `${store.repoDir}\0${change ?? ''}\0${capability ?? ''}`;
}

function activeKey(store: Store, change: string | null, capability: string | null): string {
  return `${path.resolve(store.repoDir)}\0${change ?? ''}\0${capability ?? ''}`;
}

function capabilitySpecRel(capability: string): string {
  return `openspec/specs/${capability}/spec.md`;
}

function changeSpecRel(change: string, capability: string): string {
  return `openspec/changes/${change}/specs/${capability}/spec.md`;
}

export function computeSpecHash(content: string): string {
  return createHash('sha256').update(normalizeLineEndings(content), 'utf8').digest('hex');
}

function normalizeRequirementName(name: string): string {
  return name.replace(/[ \t]+#+[ \t]*$/, '').trim();
}

function buildFenceMask(lines: readonly string[]): boolean[] {
  const mask = new Array<boolean>(lines.length).fill(false);
  let active: { marker: string; length: number } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (active === null) {
      const opener = /^\s*(`{3,}|~{3,})(.*)/.exec(line);
      if (opener && !(opener[1]!.startsWith('`') && opener[2]!.includes('`'))) {
        active = { marker: opener[1]![0]!, length: opener[1]!.length };
        mask[index] = true;
      }
      continue;
    }
    mask[index] = true;
    const closer = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
    if (closer && closer[1]![0] === active.marker && closer[1]!.length >= active.length) {
      active = null;
    }
  }
  return mask;
}

interface DeltaOperations {
  added: string[];
  modified: string[];
  removed: string[];
  renamed: Array<{ from: string; to: string }>;
}

function parseDeltaOperations(text: string): DeltaOperations {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const mask = buildFenceMask(lines);
  const headings: Array<{ title: string; index: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (mask[index]) continue;
    const match = /^##\s+(.+?)\s*$/.exec(lines[index]!);
    if (match) headings.push({ title: normalizeRequirementName(match[1]!), index });
  }
  const operations: DeltaOperations = {
    added: [],
    modified: [],
    removed: [],
    renamed: [],
  };
  for (let position = 0; position < headings.length; position += 1) {
    const heading = headings[position]!;
    const end = headings[position + 1]?.index ?? lines.length;
    const title = heading.title.toLowerCase();
    const isAdded = title === 'added requirements';
    const isModified = title === 'modified requirements';
    const isRemoved = title === 'removed requirements';
    const isRenamed = title === 'renamed requirements';
    if (!isAdded && !isModified && !isRemoved && !isRenamed) continue;

    let pendingFrom: string | null = null;
    for (let index = heading.index + 1; index < end; index += 1) {
      if (mask[index]) continue;
      const line = lines[index]!;
      if (isAdded || isModified) {
        const match = REQUIREMENT_HEADER.exec(line);
        if (match) {
          const name = normalizeRequirementName(match[1]!);
          if (isAdded) operations.added.push(name);
          else operations.modified.push(name);
        }
      } else if (isRemoved) {
        const match = REQUIREMENT_HEADER.exec(line) ?? REMOVED_BULLET.exec(line);
        if (match) operations.removed.push(normalizeRequirementName(match[1]!));
      } else if (isRenamed) {
        const from = RENAME_FROM.exec(line);
        if (from) {
          pendingFrom = normalizeRequirementName(from[1]!);
          continue;
        }
        const to = RENAME_TO.exec(line);
        if (to && pendingFrom !== null) {
          operations.renamed.push({ from: pendingFrom, to: normalizeRequirementName(to[1]!) });
          pendingFrom = null;
        }
      }
    }
  }
  return operations;
}

function buildDriftPrompt(
  template: string,
  capability: string,
  change: string | null,
  specRel: string,
  deltaText: string | null,
): string {
  const lines: string[] = [
    'RelativeRoot: .',
    'Mode: DRIFT',
    `Capability: ${capability}`,
  ];
  if (change !== null) {
    lines.push(`Change: ${change}`, 'SpecMode: change-delta');
  } else {
    lines.push('SpecMode: current');
  }
  lines.push('', 'SpecFiles:', `- ${specRel}`);

  if (change !== null && deltaText !== null) {
    const operations = parseDeltaOperations(deltaText);
    lines.push('', 'DeltaGuidance:');
    lines.push('- Only the change delta specification applies; do not compare against the current canonical spec.');
    lines.push('- Verify every ADDED and MODIFIED requirement is satisfied by the code.');
    lines.push('- Verify every REMOVED requirement is gone from the code; if code still implements it, report kind "deviation" with a code quote.');
    if (operations.added.length > 0) {
      lines.push(`- Added requirements: ${operations.added.join('; ')}`);
    }
    if (operations.modified.length > 0) {
      lines.push(`- Modified requirements: ${operations.modified.join('; ')}`);
    }
    if (operations.removed.length > 0) {
      lines.push(`- Removed requirements (must not remain in code): ${operations.removed.join('; ')}`);
    }
    if (operations.renamed.length > 0) {
      lines.push('- Renamed requirements:');
      for (const pair of operations.renamed) {
        lines.push(
          `  - Rename FROM "${pair.from}" TO "${pair.to}": verify the code satisfies "${pair.to}" and no longer implements "${pair.from}".`,
        );
      }
    }
  }

  return `${[template.trimEnd(), lines.join('\n')].join('\n\n')}\n`;
}

function nonEmptyTrimmed(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateDriftResponse(value: unknown): ValidationResult<DriftResponse> {
  if (!isRecord(value)) return { ok: false, errors: ['response must be an object'] };
  const errors: string[] = [];
  for (const key of Object.keys(value)) {
    if (key !== 'differences') errors.push(`unexpected field: ${key}`);
  }
  if (!Array.isArray(value.differences)) {
    errors.push('differences must be an array');
    return { ok: false, errors };
  }
  value.differences.forEach((item, index) => {
    const label = `differences[${String(index)}]`;
    if (!isRecord(item)) {
      errors.push(`${label} must be an object`);
      return;
    }
    const allowed = new Set([
      'requirement',
      'kind',
      'priority',
      'specSays',
      'codeDoes',
      'file',
      'quote',
      'action',
    ]);
    for (const key of Object.keys(item)) {
      if (!allowed.has(key)) errors.push(`${label}: unexpected field: ${key}`);
    }
    for (const key of allowed) {
      if (!(key in item)) errors.push(`${label}.${key} is required`);
    }
    if (!nonEmptyTrimmed(item.requirement)) errors.push(`${label}.requirement must be a non-empty string`);
    if (item.kind !== 'missing' && item.kind !== 'deviation') {
      errors.push(`${label}.kind must be missing or deviation`);
    }
    if (item.priority !== 'high' && item.priority !== 'medium' && item.priority !== 'low') {
      errors.push(`${label}.priority must be high, medium or low`);
    }
    if (!nonEmptyTrimmed(item.specSays)) errors.push(`${label}.specSays must be a non-empty string`);
    if (!nonEmptyTrimmed(item.codeDoes)) errors.push(`${label}.codeDoes must be a non-empty string`);
    if (typeof item.file !== 'string') errors.push(`${label}.file must be a string`);
    if (typeof item.quote !== 'string') errors.push(`${label}.quote must be a string`);
    if (item.action !== 'code' && item.action !== 'spec') {
      errors.push(`${label}.action must be code or spec`);
    }
    if (item.kind === 'deviation') {
      if (!nonEmptyTrimmed(item.file)) {
        errors.push(`${label}.file must be non-empty for a deviation`);
      }
      if (!nonEmptyTrimmed(item.quote)) {
        errors.push(`${label}.quote must be non-empty for a deviation`);
      }
    }
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: value as unknown as DriftResponse };
}

function safeRelativeCopyPath(file: string): string | null {
  if (typeof file !== 'string' || file.length === 0 || file.includes('\0') || file.includes('\\')) {
    return null;
  }
  if (path.posix.isAbsolute(file) || path.isAbsolute(file)) return null;
  const segments = file.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  const normalized = path.posix.normalize(file);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

/**
 * Returns true only when `quote` is non-empty and its whitespace-normalised
 * form appears inside a regular, non-symlink file in the copied tree.
 * For `kind: "missing"` differences with empty `file` and `quote`, this returns
 * false: there is no citation to verify, so `verified` stays false.
 */
export async function verifyDriftQuote(
  copyRoot: string,
  file: string,
  quote: string,
): Promise<boolean> {
  if (typeof quote !== 'string' || normalizeWhitespace(quote) === '') return false;
  const relative = safeRelativeCopyPath(file);
  if (relative === null) return false;
  try {
    const rootReal = await realpath(copyRoot);
    const full = path.resolve(copyRoot, ...relative.split('/'));
    if (!isInside(path.resolve(copyRoot), full)) return false;
    const info = await lstat(full);
    if (info.isSymbolicLink() || !info.isFile()) return false;
    const real = await realpath(full);
    if (!isInside(rootReal, real)) return false;
    const content = await readFile(full, 'utf8');
    return verifyQuote(quote, content);
  } catch {
    return false;
  }
}

/**
 * Computes `verified` for every difference. A `deviation` is verified only when
 * its non-empty quote is found in the copied file; a `missing` difference with
 * no file/quote stays `verified: false`, and a missing one that does cite code
 * is checked like a deviation.
 */
export async function verifyDriftDifferences(
  response: DriftResponse,
  copyRoot: string,
): Promise<DriftDifference[]> {
  const differences: DriftDifference[] = [];
  for (const difference of response.differences) {
    let verified = false;
    if (difference.kind === 'deviation') {
      verified = await verifyDriftQuote(copyRoot, difference.file, difference.quote);
    } else if (difference.file.trim() !== '' || difference.quote.trim() !== '') {
      verified = await verifyDriftQuote(copyRoot, difference.file, difference.quote);
    }
    differences.push({
      requirement: difference.requirement,
      kind: difference.kind,
      priority: difference.priority,
      specSays: difference.specSays,
      codeDoes: difference.codeDoes,
      file: difference.file,
      quote: difference.quote,
      action: difference.action,
      verified,
    });
  }
  return differences;
}

async function hashFileContent(file: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(file);
  try {
    for await (const chunk of stream) {
      hash.update(chunk as Buffer);
    }
  } finally {
    stream.destroy();
  }
  return hash.digest('hex');
}

function gitError(command: string, result: Awaited<ReturnType<typeof run>>): SnapshotError {
  const detail =
    result.failure !== null
      ? (result.error ?? result.failure)
      : result.stderr.trim() || `exit code ${String(result.code)}`;
  return new SnapshotError('git_failed', `${command}: ${detail.slice(0, 500)}`);
}

export async function getRepoHead(repoDir: string): Promise<string> {
  const result = await run(
    'git',
    ['-C', repoDir, 'rev-parse', '--verify', '--quiet', 'HEAD'],
    {
      cwd: repoDir,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
    },
  );
  if (result.failure !== null) throw gitError('git rev-parse HEAD', result);
  if (result.code === 0) return result.stdout.trim();
  // A repository with no commits has no HEAD yet.
  if (result.code === 1 && result.stdout.trim() === '' && result.stderr.trim() === '') return '';
  throw gitError('git rev-parse HEAD', result);
}

interface StatusEntry {
  status: string;
  path: string;
}

async function readWorktreeEntries(repoDir: string): Promise<StatusEntry[]> {
  const result = await run(
    'git',
    ['-C', repoDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'],
    {
      cwd: repoDir,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
    },
  );
  if (result.failure !== null || result.code !== 0) {
    throw gitError('git status', result);
  }
  const entries: StatusEntry[] = [];
  for (const raw of result.stdout.split('\0')) {
    if (raw.length < 4) continue;
    const status = raw.slice(0, 2);
    const relativePath = raw.slice(3);
    if (relativePath === '') continue;
    if (relativePath === 'openspec' || relativePath.startsWith('openspec/')) continue;
    entries.push({ status, path: relativePath });
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return entries;
}

export async function computeWorktreeHash(repoDir: string): Promise<string> {
  const entries = await readWorktreeEntries(repoDir);
  const outer = createHash('sha256');
  const add = (value: string): void => {
    outer.update(`${Buffer.byteLength(value, 'utf8')}:`);
    outer.update(value, 'utf8');
    outer.update('\0');
  };
  for (const entry of entries) {
    const full = path.join(repoDir, ...entry.path.split('/'));
    let info;
    try {
      info = await lstat(full);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        add(entry.path);
        add('deleted');
        continue;
      }
      throw new SnapshotError('git_failed', `Cannot inspect ${entry.path}: ${String(error)}`);
    }
    if (info.isSymbolicLink()) {
      let target: string;
      try {
        target = await readlink(full);
      } catch (error) {
        throw new SnapshotError('git_failed', `Cannot read link ${entry.path}: ${String(error)}`);
      }
      add(entry.path);
      add('symlink');
      add(target);
    } else if (info.isFile()) {
      let digest: string;
      try {
        digest = await hashFileContent(full);
      } catch (error) {
        throw new SnapshotError('git_failed', `Cannot hash ${entry.path}: ${String(error)}`);
      }
      add(entry.path);
      add('file');
      add(digest);
    } else {
      add(entry.path);
      add('other');
    }
  }
  return outer.digest('hex');
}

async function readSafeSpecText(repoReal: string, rel: string): Promise<string | null> {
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

async function captureFingerprint(
  repoReal: string,
  specs: ReadonlyArray<{ capability: string; specRel: string }>,
): Promise<RepoFingerprint> {
  const head = await getRepoHead(repoReal);
  const worktreeHash = await computeWorktreeHash(repoReal);
  const specHashes: Record<string, string> = {};
  for (const { capability, specRel } of specs) {
    const text = await readSafeSpecText(repoReal, specRel);
    if (text === null) {
      throw new SnapshotError('missing_file', `Specification is not readable: ${specRel}`, specRel);
    }
    specHashes[capability] = computeSpecHash(text);
  }
  return { head, worktreeHash, specHashes };
}

function resolveProfile(profile: Profile | undefined): { agent: string; model: string; effort: string } {
  return {
    agent: typeof profile?.agent === 'string' ? profile.agent : '',
    model: typeof profile?.model === 'string' ? profile.model : '',
    effort: typeof profile?.effort === 'string' ? profile.effort : '',
  };
}

function parseTarget(options: StartDriftOptions): { ok: true; change: string | null; capabilities: string[] } | { ok: false; reason: DriftRefusalReason; message?: string } {
  const rawChange = (options as { change?: unknown }).change;
  const rawCapabilities = (options as { capabilities?: unknown }).capabilities;
  if (rawChange !== undefined && rawCapabilities !== undefined) {
    return { ok: false, reason: 'invalid_target', message: 'Use either capabilities or change, not both' };
  }
  if (rawChange !== undefined) {
    if (typeof rawChange !== 'string' || !SAFE_NAME.test(rawChange)) {
      return { ok: false, reason: 'invalid_change_name', message: `Invalid change name: ${JSON.stringify(rawChange)}` };
    }
    return { ok: true, change: rawChange, capabilities: [] };
  }
  if (!Array.isArray(rawCapabilities)) {
    return { ok: false, reason: 'invalid_target', message: 'capabilities or change is required' };
  }
  if (rawCapabilities.length === 0) {
    return { ok: false, reason: 'no_capabilities', message: 'Select at least one capability' };
  }
  const capabilities: string[] = [];
  const seen = new Set<string>();
  for (const item of rawCapabilities) {
    if (typeof item !== 'string' || !SAFE_NAME.test(item)) {
      return { ok: false, reason: 'invalid_capability', message: `Invalid capability name: ${JSON.stringify(item)}` };
    }
    if (!seen.has(item)) {
      seen.add(item);
      capabilities.push(item);
    }
  }
  return { ok: true, change: null, capabilities };
}

async function validateSpecFile(
  repoReal: string,
  rel: string,
  missingReason: 'missing_spec',
): Promise<{ ok: true } | { ok: false; reason: DriftRefusalReason; message: string }> {
  const full = path.resolve(repoReal, ...rel.split('/'));
  if (!isInside(repoReal, full)) {
    return { ok: false, reason: 'unsafe_path', message: `Specification path is outside the repository: ${rel}` };
  }
  let info;
  try {
    info = await lstat(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, reason: missingReason, message: `Specification not found: ${rel}` };
    }
    return { ok: false, reason: 'unsafe_path', message: `Cannot inspect ${rel}: ${String(error)}` };
  }
  if (info.isSymbolicLink()) {
    return { ok: false, reason: 'unsafe_path', message: `Specification is a symbolic link: ${rel}` };
  }
  if (!info.isFile()) {
    return { ok: false, reason: missingReason, message: `Specification is not a regular file: ${rel}` };
  }
  try {
    const real = await realpath(full);
    if (!isInside(repoReal, real)) {
      return { ok: false, reason: 'unsafe_path', message: `Specification escapes the repository: ${rel}` };
    }
  } catch (error) {
    return { ok: false, reason: missingReason, message: `Specification is not readable: ${rel}: ${String(error)}` };
  }
  return { ok: true };
}

async function resolveTargetSpecs(
  store: Store,
  parsed: { change: string | null; capabilities: string[] },
): Promise<{ ok: true; target: ResolvedTarget; repoReal: string } | { ok: false; reason: DriftRefusalReason; message?: string }> {
  let repoReal: string;
  try {
    repoReal = await realpath(store.repoDir);
  } catch (error) {
    return { ok: false, reason: 'git_failed', message: `Repository root not found: ${String(error)}` };
  }

  const specRels = new Map<string, string>();
  if (parsed.change !== null) {
    const changeDir = path.resolve(repoReal, 'openspec', 'changes', parsed.change);
    if (!isInside(repoReal, changeDir)) {
      return { ok: false, reason: 'unsafe_path', message: `Change path escapes the repository: ${parsed.change}` };
    }
    let changeInfo;
    try {
      changeInfo = await lstat(changeDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { ok: false, reason: 'change_not_found', message: `Change folder not found: ${parsed.change}` };
      }
      return { ok: false, reason: 'unsafe_path', message: `Cannot inspect change folder: ${String(error)}` };
    }
    if (changeInfo.isSymbolicLink()) {
      return { ok: false, reason: 'unsafe_path', message: `Change folder is a symbolic link: ${parsed.change}` };
    }
    if (!changeInfo.isDirectory()) {
      return { ok: false, reason: 'change_not_found', message: `Change folder not found: ${parsed.change}` };
    }

    const specsDir = path.join(changeDir, 'specs');
    let specsInfo;
    try {
      specsInfo = await lstat(specsDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { ok: false, reason: 'no_capabilities', message: `Change has no delta specifications: ${parsed.change}` };
      }
      return { ok: false, reason: 'unsafe_path', message: `Cannot inspect change specs: ${String(error)}` };
    }
    if (specsInfo.isSymbolicLink() || !specsInfo.isDirectory()) {
      return { ok: false, reason: 'unsafe_path', message: `Change specs folder is not a safe directory: ${parsed.change}` };
    }
    let entries;
    try {
      entries = await readdir(specsDir, { withFileTypes: true });
    } catch (error) {
      return { ok: false, reason: 'no_capabilities', message: `Cannot list change specs: ${String(error)}` };
    }
    const capabilities: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) {
        return { ok: false, reason: 'unsafe_path', message: `Symbolic link in change specs: ${entry.name}` };
      }
      if (!entry.isDirectory()) continue;
      const capability = entry.name;
      if (!SAFE_NAME.test(capability)) {
        return { ok: false, reason: 'invalid_capability', message: `Invalid capability name: ${JSON.stringify(capability)}` };
      }
      const rel = changeSpecRel(parsed.change, capability);
      let specInfo;
      try {
        specInfo = await lstat(path.join(specsDir, capability, 'spec.md'));
      } catch {
        continue;
      }
      if (specInfo.isSymbolicLink()) {
        return { ok: false, reason: 'unsafe_path', message: `Specification is a symbolic link: ${rel}` };
      }
      if (!specInfo.isFile()) continue;
      const checked = await validateSpecFile(repoReal, rel, 'missing_spec');
      if (!checked.ok) return checked;
      capabilities.push(capability);
    }
    capabilities.sort();
    if (capabilities.length === 0) {
      return { ok: false, reason: 'no_capabilities', message: `Change has no delta specifications: ${parsed.change}` };
    }
    for (const capability of capabilities) {
      specRels.set(capability, changeSpecRel(parsed.change, capability));
    }
    return {
      ok: true,
      repoReal,
      target: { change: parsed.change, capabilities, specRels },
    };
  }

  for (const capability of parsed.capabilities) {
    const rel = capabilitySpecRel(capability);
    const checked = await validateSpecFile(repoReal, rel, 'missing_spec');
    if (!checked.ok) return checked;
    specRels.set(capability, rel);
  }
  return {
    ok: true,
    repoReal,
    target: { change: null, capabilities: [...parsed.capabilities], specRels },
  };
}

async function readPromptTemplate(promptsDir: string): Promise<string> {
  return await readFile(path.join(path.resolve(promptsDir), DRIFT_PROMPT_FILE), 'utf8');
}

function resolveAdapter(ctx: DriftContext, cli: string): ReviewerAdapter | null {
  if (ctx.adapter) return ctx.adapter;
  const mapped = ctx.adapters?.[cli];
  if (mapped) return mapped;
  if (cli === 'claude') return claudeAdapter;
  // Codex stays disabled: it did not pass the real isolation test (see README).
  return null;
}

function requestCancel(ctx: DriftContext): void {
  if (ctx.cancelled) return;
  ctx.cancelled = true;
  ctx.cancelController.abort();
}

function attachExternalSignal(ctx: DriftContext): void {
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

async function persistRecord(ctx: DriftContext, capability: string): Promise<DriftRecord> {
  const record = ctx.records.get(capability);
  if (!record) throw new Error(`Missing drift record for ${capability}`);
  const snapshotRecord = cloneRecord(record);
  if (ctx.changeRecord !== null && ctx.change !== null) {
    ctx.changeRecord.capabilities[capability] = cloneRecord(record);
    const fullSnapshot = cloneChangeRecord(ctx.changeRecord);
    await enqueueDriftWrite(ctx.writeKey, () => ctx.store.writeChangeDrift(ctx.change!, fullSnapshot));
  } else {
    await enqueueDriftWrite(driftWriteKey(ctx.store, null, capability), () =>
      ctx.store.writeCapabilityDrift(capability, snapshotRecord),
    );
  }
  if (snapshotRecord.status !== 'running') ctx.saved.add(capability);
  if (ctx.onProgress) {
    try {
      await ctx.onProgress({
        change: ctx.change,
        capability,
        record: cloneRecord(record),
      });
    } catch {
      // A progress observer must not break the comparison.
    }
  }
  return cloneRecord(record);
}

function setFailed(
  record: DriftRecord,
  error: string,
  at: string,
): void {
  record.status = 'failed';
  record.error = error;
  record.differences = [];
  record.at = at;
}

function setResult(
  record: DriftRecord,
  differences: DriftDifference[],
  at: string,
): void {
  record.status = differences.length === 0 ? 'match' : 'differences';
  record.error = null;
  record.differences = differences;
  record.at = at;
}

async function runDriftTask(
  ctx: DriftContext,
  task: DriftTask,
  waitSignal: AbortSignal,
): Promise<void> {
  const { capability, record } = task;
  let release: (() => void) | null = null;
  const fail = async (kind: string, message: string): Promise<void> => {
    if (record.status !== 'running') return;
    setFailed(record, `${kind}: ${message}`, ctx.now().toISOString());
    await persistRecord(ctx, capability);
  };

  try {
    if (ctx.cancelled) {
      await fail('aborted', 'comparison cancelled');
      return;
    }
    if (ctx.stopRequested) {
      const fatal = ctx.fatalError ?? { kind: 'other' as const, message: 'comparison stopped' };
      await fail(fatal.kind, fatal.message);
      return;
    }
    try {
      release = await ctx.limiter.acquire(waitSignal);
    } catch {
      if (ctx.cancelled) await fail('aborted', 'comparison cancelled');
      else if (ctx.fatalError) await fail(ctx.fatalError.kind, ctx.fatalError.message);
      else await fail('aborted', 'comparison cancelled');
      return;
    }
    if (ctx.cancelled) {
      await fail('aborted', 'comparison cancelled');
      return;
    }
    if (ctx.stopRequested) {
      const fatal = ctx.fatalError ?? { kind: 'other' as const, message: 'comparison stopped' };
      await fail(fatal.kind, fatal.message);
      return;
    }

    const adapter = resolveAdapter(ctx, record.cli);
    if (!adapter) {
      await fail('other', `No reviewer adapter for ${record.cli}`);
      return;
    }

    let lastError: { kind: ReviewerErrorKind; message: string } | null = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (ctx.cancelled) {
        await fail('aborted', 'comparison cancelled');
        return;
      }
      if (attempt > 1) {
        if (ctx.stopRequested) {
          const error = lastError ?? { kind: 'other' as const, message: 'comparison stopped' };
          await fail(error.kind, error.message);
          return;
        }
      }

      let spawned: ReviewerSpawnInfo | null = null;
      let result: ReviewerResult;
      try {
        const input: ReviewerInput = {
          cwd: task.cwd,
          prompt: task.prompt,
          schema: DRIFT_RESPONSE_SCHEMA as unknown as Record<string, unknown>,
          model: record.model,
          effort: record.effort,
          timeoutMs: ctx.timeoutMs,
          signal: ctx.cancelController.signal,
          trace: false,
          onSpawn: (info) => {
            spawned = info;
            if (ctx.liveProcesses) {
              const ref: LiveRecordRef = {
                kind: 'comparison',
                repoRoot: ctx.store.repoDir,
                id: capability,
                capability,
              };
              if (ctx.change !== null) ref.change = ctx.change;
              const addPromise = ctx.liveProcesses.add({
                pid: info.pid,
                startedAt: info.startedAt,
                snapshotDirs: [ctx.snapshotRoot],
                record: ref,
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

      if (ctx.cancelled) {
        await fail('aborted', 'comparison cancelled');
        return;
      }

      if (result.ok) {
        const validation = validateDriftResponse(result.data);
        if (validation.ok) {
          const differences = await verifyDriftDifferences(validation.value, ctx.snapshotRoot);
          if (ctx.cancelled) {
            await fail('aborted', 'comparison cancelled');
            return;
          }
          setResult(record, differences, ctx.now().toISOString());
          await persistRecord(ctx, capability);
          return;
        }
        lastError = {
          kind: 'invalid_response',
          message: `Invalid drift response: ${validation.errors.join('; ')}`,
        };
        if (attempt === 2) {
          await fail(lastError.kind, lastError.message);
          return;
        }
        continue;
      }

      const error = result.error;
      lastError = { kind: error.kind, message: error.message };
      if (FATAL_DRIFT_ERRORS.has(error.kind)) {
        ctx.stopRequested = true;
        ctx.fatalError = { kind: error.kind, message: error.message };
        ctx.stopController.abort();
        await fail(error.kind, error.message);
        return;
      }
      if (error.kind === 'aborted') {
        await fail('aborted', error.message);
        return;
      }
      if (attempt === 2) {
        await fail(error.kind, error.message);
        return;
      }
      if (ctx.stopRequested) {
        const fatal = ctx.fatalError ?? lastError;
        await fail(fatal.kind, fatal.message);
        return;
      }
    }
  } finally {
    if (release) release();
  }
}

async function executeDrift(ctx: DriftContext, tasks: DriftTask[]): Promise<DriftRunResult> {
  try {
    const waitSignal = AbortSignal.any([
      ctx.cancelController.signal,
      ctx.stopController.signal,
    ]);
    const running = tasks.map((task) => runDriftTask(ctx, task, waitSignal));
    try {
      await Promise.all(running);
    } catch (error) {
      // A storage failure: stop the others before the copy is removed.
      requestCancel(ctx);
      await Promise.allSettled(running);
      throw error;
    }

    for (const capability of ctx.capabilities) {
      const record = ctx.records.get(capability);
      if (!record || record.status !== 'running') continue;
      if (ctx.cancelled) {
        setFailed(record, 'aborted: comparison cancelled', ctx.now().toISOString());
      } else if (ctx.fatalError) {
        setFailed(
          record,
          `${ctx.fatalError.kind}: ${ctx.fatalError.message}`,
          ctx.now().toISOString(),
        );
      } else {
        setFailed(record, 'other: comparison did not finish', ctx.now().toISOString());
      }
      await persistRecord(ctx, capability);
    }

    const capabilities: Record<string, DriftRecord> = {};
    for (const capability of ctx.capabilities) {
      const record = ctx.records.get(capability);
      if (record) capabilities[capability] = cloneRecord(record);
    }
    return {
      change: ctx.change,
      capabilities,
      cancelled: ctx.cancelled,
    };
  } catch (error) {
    // Best effort: never leave a running record behind when the run throws.
    const message = error instanceof Error ? error.message : String(error);
    for (const capability of ctx.capabilities) {
      const record = ctx.records.get(capability);
      if (!record || ctx.saved.has(capability)) continue;
      setFailed(record, `other: ${message}`, ctx.now().toISOString());
      try {
        await persistRecord(ctx, capability);
      } catch {
        // The storage failure that caused this is already being reported.
      }
    }
    throw error;
  } finally {
    if (ctx.externalSignal && ctx.externalAbortListener) {
      ctx.externalSignal.removeEventListener('abort', ctx.externalAbortListener);
    }
    try {
      await ctx.snapshotCleanup();
    } catch {
      // Cleanup failure must not hide the comparison result.
    }
    for (const capability of ctx.capabilities) {
      activeDrifts.delete(activeKey(ctx.store, ctx.change, capability));
    }
    if (ctx.change !== null) {
      activeDrifts.delete(activeKey(ctx.store, ctx.change, null));
    }
  }
}

function makeHandle(
  ctx: DriftContext,
  initial: Record<string, DriftRecord>,
  done: Promise<DriftRunResult>,
): DriftHandle {
  return {
    change: ctx.change,
    capabilities: [...ctx.capabilities],
    initial: Object.fromEntries(
      Object.entries(initial).map(([capability, record]) => [capability, cloneRecord(record)]),
    ),
    done,
    cancel: async (): Promise<DriftRunResult> => {
      requestCancel(ctx);
      return done;
    },
  };
}

export async function startDrift(options: StartDriftOptions): Promise<DriftStartResult> {
  const now = options.now ?? (() => new Date());
  const parsed = parseTarget(options);
  if (!parsed.ok) return parsed;

  const keys: string[] = [];
  if (parsed.change !== null) {
    keys.push(activeKey(options.store, parsed.change, null));
  } else {
    for (const capability of parsed.capabilities) {
      keys.push(activeKey(options.store, null, capability));
    }
  }
  for (const key of keys) {
    if (activeDrifts.has(key)) {
      return { ok: false, reason: 'comparison_running' };
    }
  }
  for (const key of keys) activeDrifts.add(key);

  let reserved = true;
  let snapshots: ReviewSnapshots | null = null;
  let started = false;
  try {
    const resolved = await resolveTargetSpecs(options.store, parsed);
    if (!resolved.ok) return resolved;
    const { target, repoReal } = resolved;

    if (target.change !== null) {
      const existing = await options.store.readChangeDrift(target.change);
      if (
        existing.value !== null &&
        Object.values(existing.value.capabilities).some((record) => record.status === 'running')
      ) {
        return { ok: false, reason: 'comparison_running' };
      }
    } else {
      for (const capability of target.capabilities) {
        const existing = await options.store.readCapabilityDrift(capability);
        if (existing.value?.status === 'running') {
          return { ok: false, reason: 'comparison_running' };
        }
      }
    }

    const promptTemplate = await readPromptTemplate(options.promptsDir);
    const specList = target.capabilities.map((capability) => ({
      capability,
      specRel: target.specRels.get(capability)!,
    }));

    let before: RepoFingerprint;
    try {
      before = await captureFingerprint(repoReal, specList);
    } catch (error) {
      if (error instanceof SnapshotError) {
        return { ok: false, reason: error.reason, message: error.message };
      }
      throw error;
    }

    const planFiles = specList.map((item) => item.specRel);
    let created: ReviewSnapshots;
    try {
      created = await createReviewSnapshots({
        repoRoot: options.store.repoDir,
        planFiles,
        baseSpecs: [],
        tempRoot: options.tempRoot,
        limits: options.snapshotLimits,
      });
    } catch (error) {
      if (error instanceof SnapshotError) {
        return { ok: false, reason: error.reason, message: error.message };
      }
      throw error;
    }
    snapshots = created;
    // Drift only needs the copy with code; drop the unused plan-only copy early.
    await created.planOnly.dispose();

    let after: RepoFingerprint;
    try {
      after = await captureFingerprint(repoReal, specList);
    } catch (error) {
      if (error instanceof SnapshotError) {
        return { ok: false, reason: 'repo_changed', message: error.message };
      }
      throw error;
    }

    if (
      before.head !== after.head ||
      before.worktreeHash !== after.worktreeHash
    ) {
      return {
        ok: false,
        reason: 'repo_changed',
        message: 'The repository changed while the comparison copy was being made',
      };
    }

    const specHashes: Record<string, string> = {};
    const specTexts = new Map<string, string>();
    for (const { capability, specRel } of specList) {
      let copyText: string;
      try {
        copyText = await readFile(
          path.join(created.full.root, ...specRel.split('/')),
          'utf8',
        );
      } catch (error) {
        return {
          ok: false,
          reason: 'repo_changed',
          message: `Specification changed while the copy was made: ${specRel}: ${String(error)}`,
        };
      }
      const copyHash = computeSpecHash(copyText);
      if (copyHash !== after.specHashes[capability] || copyHash !== before.specHashes[capability]) {
        return {
          ok: false,
          reason: 'repo_changed',
          message: `Specification changed while the comparison copy was made: ${specRel}`,
        };
      }
      specHashes[capability] = copyHash;
      specTexts.set(capability, copyText);
    }

    const profile = resolveProfile(options.profile);
    const at = now().toISOString();
    const records = new Map<string, DriftRecord>();
    const tasks: DriftTask[] = [];
    for (const { capability, specRel } of specList) {
      const record: DriftRecord = {
        version: 1,
        cli: profile.agent,
        model: profile.model,
        effort: profile.effort,
        specHash: specHashes[capability]!,
        head: before.head,
        worktreeHash: before.worktreeHash,
        at,
        status: 'running',
        error: null,
        differences: [],
      };
      records.set(capability, record);
      const deltaText = target.change !== null ? (specTexts.get(capability) ?? null) : null;
      const prompt = buildDriftPrompt(
        promptTemplate,
        capability,
        target.change,
        specRel,
        deltaText,
      );
      tasks.push({
        capability,
        record,
        prompt,
        cwd: created.full.root,
      });
    }

    const changeRecord: ChangeDriftRecord | null =
      target.change !== null
        ? {
            version: 1,
            capabilities: Object.fromEntries(
              [...records.entries()].map(([capability, record]) => [
                capability,
                cloneRecord(record),
              ]),
            ),
          }
        : null;

    if (changeRecord !== null && target.change !== null) {
      const snapshot = cloneChangeRecord(changeRecord);
      await enqueueDriftWrite(driftWriteKey(options.store, target.change, null), () =>
        options.store.writeChangeDrift(target.change!, snapshot),
      );
    } else {
      const written: string[] = [];
      try {
        for (const [capability, record] of records) {
          const snapshot = cloneRecord(record);
          await enqueueDriftWrite(driftWriteKey(options.store, null, capability), () =>
            options.store.writeCapabilityDrift(capability, snapshot),
          );
          written.push(capability);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const capability of written) {
          const record = records.get(capability);
          if (!record) continue;
          setFailed(record, `other: ${message}`, now().toISOString());
          try {
            await options.store.writeCapabilityDrift(capability, cloneRecord(record));
          } catch {
            // Best effort cleanup of partially written running records.
          }
        }
        throw error;
      }
    }

    const writeKey = driftWriteKey(options.store, target.change, null);
    const limiter = options.limiter ?? sharedLimiter;
    const ctx: DriftContext = {
      store: options.store,
      change: target.change,
      capabilities: target.capabilities,
      records,
      saved: new Set(),
      changeRecord,
      writeKey,
      promptTemplate,
      snapshotRoot: created.full.root,
      snapshotCleanup: async () => {
        await snapshots?.dispose();
      },
      limiter,
      liveProcesses: options.liveProcesses,
      adapters: options.adapters,
      adapter: options.adapter,
      cliPaths: options.cliPaths,
      timeoutMs: options.timeoutMs ?? DEFAULT_DRIFT_TIMEOUT_MS,
      onProgress: options.onProgress,
      now,
      cancelController: new AbortController(),
      stopController: new AbortController(),
      cancelled: false,
      stopRequested: false,
      fatalError: null,
      externalSignal: options.signal,
      externalAbortListener: undefined,
    };

    const initial: Record<string, DriftRecord> = {};
    for (const [capability, record] of records) initial[capability] = cloneRecord(record);

    attachExternalSignal(ctx);
    // The initial `running` records have already been written.
    const done = executeDrift(ctx, tasks);
    started = true;
    reserved = false;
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
      if (reserved) {
        for (const key of keys) activeDrifts.delete(key);
      }
    }
  }
}

export async function isDriftOutdated(
  store: Store,
  target: DriftTarget,
  record: DriftRecord,
): Promise<boolean> {
  try {
    if (!SAFE_NAME.test(target.capability)) return true;
    if (target.change !== undefined && !SAFE_NAME.test(target.change)) return true;
    const repoReal = await realpath(store.repoDir);
    const specRel =
      target.change !== undefined
        ? changeSpecRel(target.change, target.capability)
        : capabilitySpecRel(target.capability);
    const head = await getRepoHead(repoReal);
    if (head !== record.head) return true;
    const worktreeHash = await computeWorktreeHash(repoReal);
    if (worktreeHash !== record.worktreeHash) return true;
    const text = await readSafeSpecText(repoReal, specRel);
    if (text === null) return true;
    return computeSpecHash(text) !== record.specHash;
  } catch {
    return true;
  }
}

export async function isChangeDriftOutdated(
  store: Store,
  change: string,
  record: ChangeDriftRecord,
): Promise<boolean> {
  try {
    if (!SAFE_NAME.test(change)) return true;
    const repoReal = await realpath(store.repoDir);
    const changeDir = path.join(repoReal, 'openspec', 'changes', change);
    let specsDirInfo;
    try {
      specsDirInfo = await lstat(path.join(changeDir, 'specs'));
    } catch {
      return Object.keys(record.capabilities).length > 0;
    }
    if (specsDirInfo.isSymbolicLink() || !specsDirInfo.isDirectory()) return true;
    let entries;
    try {
      entries = await readdir(path.join(changeDir, 'specs'), { withFileTypes: true });
    } catch {
      return true;
    }
    const currentCapabilities: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory()) continue;
      const rel = changeSpecRel(change, entry.name);
      const text = await readSafeSpecText(repoReal, rel);
      if (text !== null) currentCapabilities.push(entry.name);
    }
    currentCapabilities.sort();
    const storedCapabilities = Object.keys(record.capabilities).sort();
    if (
      currentCapabilities.length !== storedCapabilities.length ||
      currentCapabilities.some((capability, index) => capability !== storedCapabilities[index])
    ) {
      return true;
    }
    const head = await getRepoHead(repoReal);
    const worktreeHash = await computeWorktreeHash(repoReal);
    for (const capability of storedCapabilities) {
      const item = record.capabilities[capability]!;
      if (item.head !== head || item.worktreeHash !== worktreeHash) return true;
      const text = await readSafeSpecText(repoReal, changeSpecRel(change, capability));
      if (text === null) return true;
      if (computeSpecHash(text) !== item.specHash) return true;
    }
    return false;
  } catch {
    return true;
  }
}

async function sameRepo(store: Store, repoRoot: string): Promise<boolean> {
  const left = path.resolve(store.repoDir);
  const right = path.resolve(repoRoot);
  if (left === right) return true;
  try {
    return (await realpath(left)) === (await realpath(right));
  } catch {
    return false;
  }
}

export async function recoverDriftRecord(
  store: Store,
  ref: Pick<LiveRecordRef, 'repoRoot' | 'id'> & { change?: string; capability?: string },
  options: RecoverDriftOptions = {},
): Promise<boolean> {
  const repoRoot = ref.repoRoot;
  if (typeof repoRoot !== 'string' || !(await sameRepo(store, repoRoot))) return false;
  const change = typeof ref.change === 'string' && ref.change !== '' ? ref.change : null;
  const capability =
    typeof ref.capability === 'string' && ref.capability !== ''
      ? ref.capability
      : typeof ref.id === 'string' && ref.id !== ''
        ? ref.id
        : null;
  if (capability === null || !SAFE_NAME.test(capability)) return false;
  if (change !== null && !SAFE_NAME.test(change)) return false;
  const error = options.error ?? 'other: comparison interrupted';
  let updated = false;

  if (change !== null) {
    const key = driftWriteKey(store, change, null);
    await enqueueDriftWrite(key, async () => {
      const read = await store.readChangeDrift(change);
      const existing = read.value;
      if (existing === null) return;
      const item = existing.capabilities[capability];
      if (!item || item.status !== 'running') return;
      const next = cloneChangeRecord(existing);
      const record = next.capabilities[capability]!;
      record.status = 'failed';
      record.error = error;
      record.differences = [];
      await store.writeChangeDrift(change, next);
      updated = true;
    });
    return updated;
  }

  const key = driftWriteKey(store, null, capability);
  await enqueueDriftWrite(key, async () => {
    const read = await store.readCapabilityDrift(capability);
    const existing = read.value;
    if (existing === null || existing.status !== 'running') return;
    const next = cloneRecord(existing);
    next.status = 'failed';
    next.error = error;
    next.differences = [];
    await store.writeCapabilityDrift(capability, next);
    updated = true;
  });
  return updated;
}
