import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { usualInstallDirs } from '../openspec.ts';
import { run } from '../process.ts';
import type { RunResult } from '../process.ts';
import type {
  DeniedToolCall,
  ReviewerAdapter,
  ReviewerCommandRun,
  ReviewerErrorKind,
  ReviewerInput,
  ReviewerResult,
  ReviewerTrace,
  ReviewerUsage,
} from './types.ts';

export const CODEX_DISABLED_FEATURES = [
  'apps',
  'plugins',
  'hooks',
  'multi_agent',
  'browser_use',
  'computer_use',
  'image_generation',
  'goals',
] as const;

export const CODEX_PERMISSION_PROFILE = 'harness';

const ENV_KEYS = ['USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES'] as const;
const MAX_DIAGNOSTIC_CHARS = 2000;
const MAX_TRACE_OUTPUT_CHARS = 1000;

export type CodexCommandRun = ReviewerCommandRun;

export type CodexTrace = ReviewerTrace & {
  commands: ReviewerCommandRun[];
};

export interface CodexArgsOptions {
  schemaPath: string;
  copyDir: string;
  programPath: string;
  model?: string;
  effort?: string;
}

export interface CodexEnvOptions {
  source?: Record<string, string | undefined>;
  cliPath?: string;
  tmpDir: string;
  codexHome: string;
}

export interface CodexErrorSignals {
  message: string;
  status?: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The Codex executable, or the package directory for an npm-installed .js wrapper. */
export function rootForProgram(programPath: string): string {
  if (path.basename(programPath).endsWith('.js')) {
    return path.dirname(path.dirname(programPath));
  }
  return programPath;
}

export function filesystemConfig(copyDir: string, programPath: string): string {
  const programRoot = rootForProgram(programPath);
  return `{":minimal"="read",":slash_tmp"="deny",":tmpdir"="write",${JSON.stringify(programRoot)}="read",${JSON.stringify(copyDir)}="read",":project_roots"={"."="read","**/.env"="deny","**/.env.*"="deny"}}`;
}

export function buildCodexArgs(options: CodexArgsOptions): string[] {
  const args: string[] = [
    'exec',
    '--json',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--strict-config',
  ];
  if (options.model !== undefined && options.model.trim() !== '') {
    args.push('-m', options.model);
  }
  const configs = [
    `default_permissions=${JSON.stringify(CODEX_PERMISSION_PROFILE)}`,
    `permissions.${CODEX_PERMISSION_PROFILE}.filesystem=${filesystemConfig(options.copyDir, options.programPath)}`,
    `permissions.${CODEX_PERMISSION_PROFILE}.network.enabled=false`,
    'approval_policy="never"',
    'project_doc_max_bytes=0',
    'skills.include_instructions=false',
    'web_search="disabled"',
  ];
  if (options.effort !== undefined && options.effort.trim() !== '') {
    configs.push(`model_reasoning_effort=${JSON.stringify(options.effort)}`);
  }
  for (const config of configs) args.push('-c', config);
  for (const feature of CODEX_DISABLED_FEATURES) {
    args.push('--disable', feature);
  }
  args.push('--output-schema', options.schemaPath, '-');
  return args;
}

export async function buildCodexEnv(options: CodexEnvOptions): Promise<Record<string, string>> {
  const source = options.source ?? process.env;
  const home = source.HOME ?? os.homedir();
  const pathEntries: string[] = [];
  const addPath = (candidate: string | undefined): void => {
    if (candidate === undefined || candidate === '') return;
    if (!path.isAbsolute(candidate)) return;
    const resolved = path.resolve(candidate);
    if (!pathEntries.includes(resolved)) pathEntries.push(resolved);
  };
  if (options.cliPath !== undefined && path.isAbsolute(options.cliPath)) {
    addPath(path.dirname(options.cliPath));
  }
  for (const dir of await usualInstallDirs({ homeDir: home })) addPath(dir);
  for (const entry of (source.PATH ?? '').split(path.delimiter)) addPath(entry);

  const env: Record<string, string> = {
    PATH: pathEntries.join(path.delimiter),
    HOME: home,
    TMPDIR: options.tmpDir,
    CODEX_HOME: options.codexHome,
  };
  for (const key of ENV_KEYS) {
    const value = source[key];
    if (value !== undefined && value !== '') env[key] = value;
  }
  return env;
}

export function userCodexHome(source: Record<string, string | undefined> = process.env): string | null {
  const configured = source.CODEX_HOME;
  if (configured !== undefined && configured !== '') {
    return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
  }
  const home = source.HOME ?? os.homedir();
  if (home === '') return null;
  return path.join(home, '.codex');
}

/** Links auth.json, without reading or copying it, when the person has a session. */
export async function prepareCodexHome(runtimeHome: string, userHome: string | null): Promise<void> {
  await mkdir(runtimeHome, { recursive: true });
  if (userHome === null) return;
  const source = path.join(userHome, 'auth.json');
  let info;
  try {
    info = await stat(source);
  } catch {
    return;
  }
  if (!info.isFile()) return;
  await symlink(source, path.join(runtimeHome, 'auth.json'));
}

export function classifyCodexError(signals: CodexErrorSignals): ReviewerErrorKind {
  const message = signals.message;
  const lower = message.toLowerCase();
  const status = typeof signals.status === 'number' ? signals.status : null;

  const modelUnavailablePhrases = [
    'not supported',
    'does not exist',
    'not found',
    'not available',
    'invalid',
    'unknown',
    'not have access',
    'no access',
    'unsupported',
  ];
  if (
    status === 404 ||
    lower.includes('model_not_found') ||
    lower.includes('unknown model') ||
    lower.includes('invalid model') ||
    lower.includes('unsupported model') ||
    lower.includes('selected model') ||
    ((lower.includes('model') || lower.includes('modelo')) &&
      modelUnavailablePhrases.some((phrase) => lower.includes(phrase)))
  ) {
    return 'model_unavailable';
  }

  if (
    status === 429 ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('quota') ||
    lower.includes('usage limit') ||
    lower.includes('limit reached') ||
    lower.includes('too many requests') ||
    lower.includes('insufficient_quota') ||
    lower.includes('exceeded your current quota') ||
    lower.includes('credit balance') ||
    lower.includes('billing')
  ) {
    return 'quota';
  }

  if (
    status === 401 ||
    status === 403 ||
    lower.includes('not logged in') ||
    lower.includes('please log in') ||
    lower.includes('please run codex login') ||
    lower.includes('codex login') ||
    lower.includes('login required') ||
    lower.includes('not authenticated') ||
    lower.includes('authentication failed') ||
    lower.includes('invalid api key') ||
    lower.includes('incorrect api key') ||
    lower.includes('no api key') ||
    lower.includes('missing api key') ||
    lower.includes("didn't provide an api key") ||
    lower.includes('no credentials') ||
    lower.includes('unauthorized') ||
    lower.includes('token expired') ||
    lower.includes('refresh token') ||
    lower.includes('chatgpt login is required') ||
    lower.includes('auth.json')
  ) {
    return 'no_session';
  }
  return 'other';
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function usageIfKnown(usage: ReviewerUsage): ReviewerUsage | undefined {
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

function parseEvents(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) events.push(parsed);
    } catch {
      // Codex may print non-JSON lines; ignore them.
    }
  }
  return events;
}

function eventErrorMessage(object: Record<string, unknown>, fallback: string): string {
  if (typeof object.message === 'string' && object.message !== '') return object.message;
  if (isRecord(object.error)) {
    if (typeof object.error.message === 'string' && object.error.message !== '') {
      return object.error.message;
    }
  }
  if (typeof object.error === 'string' && object.error !== '') return object.error;
  return fallback;
}

function eventStatus(object: Record<string, unknown>): number | null {
  if (typeof object.status === 'number') return object.status;
  if (isRecord(object.error) && typeof object.error.status === 'number') return object.error.status;
  return null;
}

function isDeniedCommand(output: string): boolean {
  const lower = output.toLowerCase();
  return (
    lower.includes('operation not permitted') ||
    lower.includes('permission denied') ||
    lower.includes('read-only file system') ||
    lower.includes('not permitted') ||
    lower.includes('sandbox') ||
    lower.includes('network is unreachable') ||
    lower.includes('could not connect to server') ||
    lower.includes('failed to connect')
  );
}

interface EventAnalysis {
  lastText: string | undefined;
  turnCompleted: boolean;
  pendingError: { message: string; status: number | null } | undefined;
  fatalError: { message: string; status: number | null } | undefined;
  usage: ReviewerUsage;
  availableTools: string[];
  commands: ReviewerCommandRun[];
}

function analyzeEvents(events: readonly Record<string, unknown>[]): EventAnalysis {
  let lastText: string | undefined;
  let turnCompleted = false;
  let pendingError: { message: string; status: number | null } | undefined;
  let fatalError: { message: string; status: number | null } | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  const availableTools: string[] = [];
  const commands: ReviewerCommandRun[] = [];

  const addUsage = (object: Record<string, unknown>): void => {
    if (!isRecord(object.usage)) return;
    const input = numberField(object.usage.input_tokens);
    if (input !== undefined) inputTokens = (inputTokens ?? 0) + input;
    const output = numberField(object.usage.output_tokens);
    if (output !== undefined) outputTokens = (outputTokens ?? 0) + output;
  };

  for (const event of events) {
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'item.completed' && isRecord(event.item)) {
      const item = event.item;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'agent_message' && typeof item.text === 'string') {
        lastText = item.text;
      } else if (itemType === 'command_execution') {
        const command = typeof item.command === 'string' ? item.command : '';
        const exitCode = numberField(item.exit_code) ?? null;
        const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
        commands.push({
          command,
          exitCode,
          denied: isDeniedCommand(output.slice(-MAX_TRACE_OUTPUT_CHARS)),
        });
      }
      if (itemType === 'tool_call' && typeof item.tool === 'string') {
        if (!availableTools.includes(item.tool)) availableTools.push(item.tool);
      }
    } else if (type === 'item.started' && isRecord(event.item)) {
      const item = event.item;
      if (item.type === 'tool_call' && typeof item.tool === 'string') {
        if (!availableTools.includes(item.tool)) availableTools.push(item.tool);
      }
    } else if (type === 'turn.completed') {
      turnCompleted = true;
      pendingError = undefined;
      addUsage(event);
    } else if (type === 'turn.failed' && fatalError === undefined) {
      fatalError = {
        message: eventErrorMessage(event, 'Codex reported an error'),
        status: eventStatus(event),
      };
    } else if (type === 'error') {
      pendingError = {
        message: eventErrorMessage(event, 'Codex reported an error'),
        status: eventStatus(event),
      };
    }
  }

  const usage: ReviewerUsage = {};
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  return {
    lastText,
    turnCompleted,
    pendingError,
    fatalError,
    usage,
    availableTools,
    commands,
  };
}

function buildTrace(analysis: EventAnalysis): CodexTrace {
  const deniedToolCalls: DeniedToolCall[] = [];
  for (const command of analysis.commands) {
    if (!command.denied) continue;
    deniedToolCalls.push({
      tool: 'exec',
      input: { command: command.command, exitCode: command.exitCode },
    });
  }
  return {
    availableTools: analysis.availableTools,
    deniedToolCalls,
    commands: analysis.commands,
  };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const candidates = [trimmed];
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function failure(
  kind: ReviewerErrorKind,
  message: string,
  extras: { usage?: ReviewerUsage; trace?: ReviewerTrace } = {},
): ReviewerResult {
  const result: ReviewerResult = { ok: false, error: { kind, message } };
  if (extras.usage !== undefined) result.usage = extras.usage;
  if (extras.trace !== undefined) result.trace = extras.trace;
  return result;
}

function interpret(
  runResult: RunResult,
  options: { timeoutMs: number; trace: boolean },
): ReviewerResult {
  if (runResult.failure === 'aborted') {
    return failure('aborted', runResult.error ?? 'Aborted');
  }
  if (runResult.failure === 'timeout') {
    return failure('timeout', runResult.error ?? `Timed out after ${options.timeoutMs} ms`);
  }
  if (runResult.failure === 'output_limit') {
    return failure('other', runResult.error ?? 'Codex output exceeded the limit');
  }
  if (runResult.failure === 'spawn_error') {
    return failure('other', runResult.error ?? 'Could not start Codex');
  }

  const events = parseEvents(runResult.stdout);
  const analysis = analyzeEvents(events);
  const trace = options.trace ? buildTrace(analysis) : undefined;
  const usage = usageIfKnown(analysis.usage);

  if (analysis.fatalError !== undefined) {
    const { message, status } = analysis.fatalError;
    return failure(classifyCodexError({ message, status }), message, { usage, trace });
  }
  if (analysis.pendingError !== undefined) {
    const { message, status } = analysis.pendingError;
    return failure(classifyCodexError({ message, status }), message, { usage, trace });
  }
  if (runResult.code !== 0) {
    const stderr = tail(runResult.stderr.trim(), MAX_DIAGNOSTIC_CHARS);
    const message =
      stderr !== ''
        ? stderr
        : `Codex exited with code ${runResult.code === null ? 'unknown' : String(runResult.code)}`;
    return failure(classifyCodexError({ message }), message, { usage, trace });
  }
  if (!analysis.turnCompleted) {
    return failure('invalid_response', 'Codex output did not contain turn.completed', {
      usage,
      trace,
    });
  }
  if (analysis.lastText === undefined || analysis.lastText.trim() === '') {
    return failure('invalid_response', 'Codex did not return a message', { usage, trace });
  }
  const data = extractJsonObject(analysis.lastText);
  if (data === null) {
    return failure(
      'invalid_response',
      `Codex response did not contain a JSON object: ${tail(analysis.lastText.trim(), MAX_DIAGNOSTIC_CHARS)}`,
      { usage, trace },
    );
  }
  const success: ReviewerResult = { ok: true, data, usage: analysis.usage };
  if (trace !== undefined) success.trace = trace;
  return success;
}

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveProgram(
  cliPath: string | undefined,
  source: Record<string, string | undefined>,
): Promise<{ executable: string; programPath: string }> {
  let candidate = cliPath?.trim() ?? '';
  if (candidate === '') {
    const dirs: string[] = [];
    for (const entry of (source.PATH ?? '').split(path.delimiter)) {
      if (entry !== '' && path.isAbsolute(entry)) dirs.push(entry);
    }
    const home = source.HOME ?? os.homedir();
    for (const dir of await usualInstallDirs({ homeDir: home })) dirs.push(dir);
    for (const dir of dirs) {
      const file = path.join(dir, 'codex');
      if (await isExecutableFile(file)) {
        candidate = file;
        break;
      }
    }
  }
  if (candidate === '') {
    return { executable: 'codex', programPath: 'codex' };
  }
  let real = path.resolve(candidate);
  try {
    real = await realpath(candidate);
  } catch {
    // Let run() report the spawn error for a missing executable.
  }
  return { executable: candidate, programPath: rootForProgram(real) };
}

function schemaForFile(schema: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...schema };
  delete copy.$schema;
  return copy;
}

export async function reviewWithCodex(input: ReviewerInput): Promise<ReviewerResult> {
  let base: string | undefined;
  try {
    const copyReal = await realpath(input.cwd);
    const source = process.env;
    const { executable, programPath } = await resolveProgram(input.cliPath, source);

    base = await mkdtemp(path.join(os.tmpdir(), 'openspec-egm-codex-'));
    const baseReal = await realpath(base);
    if (isInside(baseReal, copyReal)) {
      throw new Error('Temporary folder would be inside the reviewed copy');
    }
    const tmpDir = path.join(baseReal, 'tmp');
    const codexHome = path.join(baseReal, 'codex-home');
    await mkdir(tmpDir, { recursive: true });
    await mkdir(codexHome, { recursive: true });
    if (isInside(tmpDir, copyReal) || isInside(codexHome, copyReal)) {
      throw new Error('Temporary folder would be inside the reviewed copy');
    }
    if (isInside(codexHome, tmpDir)) {
      throw new Error('CODEX_HOME must not be inside TMPDIR');
    }
    await prepareCodexHome(codexHome, userCodexHome(source));

    const schemaPath = path.join(baseReal, 'schema.json');
    await writeFile(schemaPath, `${JSON.stringify(schemaForFile(input.schema))}\n`, 'utf8');

    const args = buildCodexArgs({
      schemaPath,
      copyDir: copyReal,
      programPath,
      model: input.model,
      effort: input.effort,
    });
    const env = await buildCodexEnv({ source, cliPath: executable, tmpDir, codexHome });
    const runResult = await run(executable, args, {
      cwd: copyReal,
      env,
      inheritEnv: false,
      input: input.prompt,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      onSpawn: input.onSpawn,
    });
    return interpret(runResult, { timeoutMs: input.timeoutMs, trace: input.trace === true });
  } catch (error) {
    return failure('other', error instanceof Error ? error.message : String(error));
  } finally {
    if (base !== undefined) {
      try {
        await rm(base, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // Best-effort cleanup; the caller still gets the review result.
      }
    }
  }
}

export const codexAdapter: ReviewerAdapter = {
  cli: 'codex',
  review: reviewWithCodex,
};
