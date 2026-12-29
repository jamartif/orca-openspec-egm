import os from 'node:os';
import path from 'node:path';
import { usualInstallDirs } from '../openspec.ts';
import { run } from '../process.ts';
import type { RunResult } from '../process.ts';
import type {
  DeniedToolCall,
  ReviewerAdapter,
  ReviewerErrorKind,
  ReviewerInput,
  ReviewerResult,
  ReviewerTrace,
  ReviewerUsage,
} from './types.ts';

export const CLAUDE_READ_ONLY_TOOLS = 'Read,Glob,Grep';
export const CLAUDE_DENY_SETTINGS =
  '{"permissions":{"deny":["Read(**/.env)","Read(**/.env.*)"]}}';

const ENV_KEYS = ['USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES'] as const;
const MAX_DIAGNOSTIC_CHARS = 2000;

export interface ClaudeArgsOptions {
  schema: Record<string, unknown>;
  model?: string;
  effort?: string;
  trace?: boolean;
}

export interface ClaudeEnvOptions {
  source?: Record<string, string | undefined>;
  cliPath?: string;
}

export interface ClaudeErrorSignals {
  message: string;
  status?: number | null;
  apiError?: string | null;
  apiErrorType?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function buildClaudeArgs(options: ClaudeArgsOptions): string[] {
  const args: string[] = ['-p', '--restricted'];
  if (options.model !== undefined && options.model.trim() !== '') {
    args.push('--model', options.model);
  }
  if (options.effort !== undefined && options.effort.trim() !== '') {
    args.push('--effort', options.effort);
  }
  args.push(
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--tools',
    CLAUDE_READ_ONLY_TOOLS,
    '--output-format',
    options.trace === true ? 'stream-json' : 'json',
  );
  if (options.trace === true) args.push('--verbose');
  const schema: Record<string, unknown> = { ...options.schema };
  delete schema.$schema;
  args.push('--settings', CLAUDE_DENY_SETTINGS, '--json-schema', JSON.stringify(schema));
  return args;
}

export async function buildClaudeEnv(options: ClaudeEnvOptions = {}): Promise<Record<string, string>> {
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
  };
  for (const key of ENV_KEYS) {
    const value = source[key];
    if (value !== undefined && value !== '') env[key] = value;
  }
  return env;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function usageFromClaudeResult(result: Record<string, unknown>): ReviewerUsage {
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  const modelUsage = result.modelUsage;
  if (isRecord(modelUsage)) {
    for (const entry of Object.values(modelUsage)) {
      if (!isRecord(entry)) continue;
      for (const key of ['inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens']) {
        const count = numberField(entry[key]);
        if (count !== undefined) inputTokens = (inputTokens ?? 0) + count;
      }
      const count = numberField(entry.outputTokens);
      if (count !== undefined) outputTokens = (outputTokens ?? 0) + count;
    }
  }
  let costUsd = numberField(result.total_cost_usd);
  const isError = result.is_error === true;
  if (isError && inputTokens === undefined && outputTokens === undefined && costUsd === 0) {
    costUsd = undefined;
  }
  const usage: ReviewerUsage = {};
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (costUsd !== undefined) usage.costUsd = costUsd;
  return usage;
}

export function classifyClaudeError(signals: ClaudeErrorSignals): ReviewerErrorKind {
  const message = signals.message;
  const lower = message.toLowerCase();
  const status = typeof signals.status === 'number' ? signals.status : null;
  const apiError = (signals.apiError ?? '').toLowerCase();
  const apiErrorType = (signals.apiErrorType ?? '').toLowerCase();

  if (
    status === 404 ||
    apiErrorType === 'not_found_error' ||
    lower.includes('selected model') ||
    lower.includes('model does not exist') ||
    lower.includes('unknown model') ||
    lower.includes('invalid model') ||
    lower.includes('may not exist or you may not have access to it')
  ) {
    return 'model_unavailable';
  }

  if (
    status === 429 ||
    apiErrorType.includes('rate_limit') ||
    apiError.includes('rate_limit') ||
    lower.includes('rate limit') ||
    lower.includes('quota') ||
    lower.includes('usage limit') ||
    lower.includes('hit your limit') ||
    lower.includes('limit reached') ||
    lower.includes('credit balance') ||
    lower.includes('too many requests')
  ) {
    return 'quota';
  }

  if (
    apiError === 'no_credential' ||
    apiErrorType.includes('authentication') ||
    lower.includes('not logged in') ||
    lower.includes('please run /login') ||
    lower.includes('login required') ||
    lower.includes('not authenticated') ||
    lower.includes('invalid api key') ||
    lower.includes('no credentials') ||
    lower.includes('authentication failed') ||
    lower.includes('oauth token') ||
    lower.includes('token expired')
  ) {
    return 'no_session';
  }

  if (status === 401 || status === 403) return 'no_session';
  return 'other';
}

function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

function parseEvents(stdout: string, streamJson: boolean): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  if (streamJson) {
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) events.push(parsed);
      } catch {
        // Ignore non-JSON lines in stream-json output.
      }
    }
    return events;
  }
  const trimmed = stdout.trim();
  if (trimmed === '') return events;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isRecord(item)) events.push(item);
      }
    } else if (isRecord(parsed)) {
      events.push(parsed);
    }
  } catch {
    return events;
  }
  return events;
}

function findResult(events: readonly Record<string, unknown>[]): Record<string, unknown> | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.type === 'result') return event;
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (
      event.type === undefined &&
      ('structured_output' in event || 'is_error' in event || 'result' in event)
    ) {
      return event;
    }
  }
  return null;
}

function extractTrace(
  events: readonly Record<string, unknown>[],
  result: Record<string, unknown> | null,
): ReviewerTrace {
  let availableTools: string[] = [];
  for (const event of events) {
    if (
      typeof event.type === 'string' &&
      event.type === 'system' &&
      (event.subtype === 'init' || event.subtype === undefined) &&
      Array.isArray(event.tools)
    ) {
      availableTools = event.tools.filter((tool): tool is string => typeof tool === 'string');
      break;
    }
  }
  if (availableTools.length === 0) {
    for (const event of events) {
      if (event.type === 'system' && Array.isArray(event.tools)) {
        availableTools = event.tools.filter((tool): tool is string => typeof tool === 'string');
        break;
      }
    }
  }
  const deniedToolCalls: DeniedToolCall[] = [];
  const denials = result?.permission_denials;
  if (Array.isArray(denials)) {
    for (const denial of denials) {
      if (!isRecord(denial)) continue;
      const tool = denial.tool_name;
      if (typeof tool !== 'string') continue;
      deniedToolCalls.push({ tool, input: denial.tool_input });
    }
  }
  return { availableTools, deniedToolCalls };
}

function usageIfKnown(usage: ReviewerUsage): ReviewerUsage | undefined {
  return Object.keys(usage).length > 0 ? usage : undefined;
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
  options: { streamJson: boolean; timeoutMs: number; trace: boolean },
): ReviewerResult {
  if (runResult.failure === 'aborted') {
    return failure('aborted', runResult.error ?? 'Aborted');
  }
  if (runResult.failure === 'timeout') {
    return failure('timeout', runResult.error ?? `Timed out after ${options.timeoutMs} ms`);
  }
  if (runResult.failure === 'output_limit') {
    return failure('other', runResult.error ?? 'Claude output exceeded the limit');
  }
  if (runResult.failure === 'spawn_error') {
    return failure('other', runResult.error ?? 'Could not start Claude');
  }

  const events = parseEvents(runResult.stdout, options.streamJson);
  const result = findResult(events);
  const trace = options.trace ? extractTrace(events, result) : undefined;

  if (result === null) {
    const stderrTail = tail(runResult.stderr.trim(), MAX_DIAGNOSTIC_CHARS);
    if (runResult.code === 0) {
      return failure(
        'invalid_response',
        tail(runResult.stdout.trim(), MAX_DIAGNOSTIC_CHARS) || 'Claude output did not contain a result object',
        { trace },
      );
    }
    const detail = stderrTail !== ''
      ? stderrTail
      : tail(runResult.stdout.trim(), MAX_DIAGNOSTIC_CHARS) || `Claude exited with code ${String(runResult.code)}`;
    const kind = classifyClaudeError({ message: detail });
    return failure(kind, detail, { trace });
  }

  const usage = usageFromClaudeResult(result);
  const isError = result.is_error === true;
  if (isError) {
    const resultText = typeof result.result === 'string' ? result.result : '';
    const message = resultText !== '' ? resultText : 'Claude reported an error';
    const kind = classifyClaudeError({
      message,
      status: typeof result.api_error_status === 'number' ? result.api_error_status : null,
      apiError: typeof result.api_error === 'string' ? result.api_error : null,
      apiErrorType: typeof result.api_error_type === 'string' ? result.api_error_type : null,
    });
    return failure(kind, message, { usage: usageIfKnown(usage), trace });
  }

  const data = result.structured_output;
  if (data === undefined || data === null) {
    return failure('invalid_response', 'Claude response did not contain structured_output', {
      usage: usageIfKnown(usage),
      trace,
    });
  }
  const success: ReviewerResult = { ok: true, data, usage };
  if (trace !== undefined) success.trace = trace;
  return success;
}

export async function reviewWithClaude(input: ReviewerInput): Promise<ReviewerResult> {
  try {
    const args = buildClaudeArgs({
      schema: input.schema,
      model: input.model,
      effort: input.effort,
      trace: input.trace === true,
    });
    const env = await buildClaudeEnv({ cliPath: input.cliPath });
    const executable = input.cliPath ?? 'claude';
    const runResult = await run(executable, args, {
      env,
      inheritEnv: false,
      cwd: input.cwd,
      input: input.prompt,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      onSpawn: input.onSpawn,
    });
    return interpret(runResult, {
      streamJson: input.trace === true,
      timeoutMs: input.timeoutMs,
      trace: input.trace === true,
    });
  } catch (error) {
    return failure('other', error instanceof Error ? error.message : String(error));
  }
}

export const claudeAdapter: ReviewerAdapter = {
  cli: 'claude',
  review: reviewWithClaude,
};
