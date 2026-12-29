import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  cliErrorMessages,
  parseArchive,
  parseInstructionsApply,
  parseList,
  parseStatus,
  parseTemplates,
  parseValidate,
  parseVersionOutput,
} from './contracts.ts';
import type {
  ArchiveData,
  CommandError,
  CommandResult,
  ContractMeta,
  InstructionsApplyData,
  ListData,
  StatusData,
  TemplatesData,
  ValidateData,
  VersionInfo,
} from './contracts.ts';
import { run } from './process.ts';
import type { RunResult } from './process.ts';

// Callers must run guards.ts config checks before any project command in this module.

export type LookupErrorKind = 'not_found' | 'not_absolute' | 'not_executable' | 'inside_repo';

export type LookupError = {
  kind: LookupErrorKind;
  message: string;
  path?: string;
};

export type LookupResult =
  | { ok: true; value: { path: string; realPath: string } }
  | { ok: false; error: LookupError };

export type FindExecutableOptions = {
  configuredPath?: string;
  repoRoot: string;
  env?: Record<string, string | undefined>;
  pathEnv?: string;
  homeDir?: string;
};

export type OpenSpecBaseOptions = {
  cwd?: string;
  repoRoot?: string;
  version?: string;
  homeDir?: string;
  pathEnv?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
};

export type OpenSpecProjectOptions = OpenSpecBaseOptions & { cwd: string };

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function parseVersionDir(name: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(name);
  if (!match) return null;
  return [
    Number.parseInt(match[1] ?? '', 10),
    Number.parseInt(match[2] ?? '', 10),
    Number.parseInt(match[3] ?? '', 10),
  ];
}

async function latestNvmBin(homeDir: string): Promise<string | null> {
  const root = path.join(homeDir, '.nvm', 'versions', 'node');
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return null;
  }
  let best: string | null = null;
  let bestVersion: [number, number, number] | null = null;
  for (const entry of entries) {
    const version = parseVersionDir(entry);
    if (!version) continue;
    if (
      bestVersion === null ||
      version[0] > bestVersion[0] ||
      (version[0] === bestVersion[0] && version[1] > bestVersion[1]) ||
      (version[0] === bestVersion[0] &&
        version[1] === bestVersion[1] &&
        version[2] > bestVersion[2])
    ) {
      best = entry;
      bestVersion = version;
    }
  }
  return best === null ? null : path.join(root, best, 'bin');
}

export async function usualInstallDirs(options: { homeDir?: string } = {}): Promise<string[]> {
  const home = options.homeDir ?? os.homedir();
  const dirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/home/linuxbrew/.linuxbrew/bin',
  ];
  const nvm = await latestNvmBin(home);
  if (nvm !== null) dirs.push(nvm);
  return dirs;
}

async function filterPathEntry(
  entry: string,
  repoRoot: string | undefined,
  repoReal: string | undefined,
): Promise<string | null> {
  if (entry.length === 0 || !path.isAbsolute(entry)) return null;
  const resolved = path.resolve(entry);
  if (repoRoot !== undefined && isInside(resolved, repoRoot)) return null;
  if (repoReal !== undefined) {
    try {
      const real = await realpath(resolved);
      if (isInside(real, repoReal)) return null;
    } catch {
      // Non-existent PATH entries are harmless and kept as-is.
    }
  }
  return resolved;
}

export async function buildChildPath(
  executablePath: string,
  options: { homeDir?: string; pathEnv?: string; repoRoot?: string } = {},
): Promise<string> {
  const repoRoot = options.repoRoot === undefined ? undefined : path.resolve(options.repoRoot);
  let repoReal: string | undefined;
  if (repoRoot !== undefined) {
    try {
      repoReal = await realpath(repoRoot);
    } catch {
      repoReal = undefined;
    }
  }
  const entries: string[] = [];
  const add = async (candidate: string): Promise<void> => {
    const filtered = await filterPathEntry(candidate, repoRoot, repoReal);
    if (filtered !== null && !entries.includes(filtered)) entries.push(filtered);
  };
  await add(path.dirname(path.resolve(executablePath)));
  for (const dir of await usualInstallDirs({ homeDir: options.homeDir })) await add(dir);
  const inherited = options.pathEnv ?? process.env.PATH ?? '';
  for (const entry of inherited.split(path.delimiter)) await add(entry);
  return entries.join(path.delimiter);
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

function lookupFailure(kind: LookupErrorKind, message: string, filePath?: string): LookupResult {
  const error: LookupError = { kind, message };
  if (filePath !== undefined) error.path = filePath;
  return { ok: false, error };
}

export async function findExecutable(
  name: string,
  options: FindExecutableOptions,
): Promise<LookupResult> {
  const repoRoot = path.resolve(options.repoRoot);
  let repoReal = repoRoot;
  try {
    repoReal = await realpath(repoRoot);
  } catch {
    // Repository path may not exist yet; lexical containment still applies.
  }

  const configured = options.configuredPath?.trim() ?? '';
  if (configured.length > 0) {
    if (!path.isAbsolute(configured)) {
      return lookupFailure(
        'not_absolute',
        `Configured ${name} path must be absolute: ${configured}`,
        configured,
      );
    }
    if (!(await isExecutableFile(configured))) {
      return lookupFailure(
        'not_executable',
        `Configured ${name} executable not found or not executable: ${configured}`,
        configured,
      );
    }
    let real: string;
    try {
      real = await realpath(configured);
    } catch {
      return lookupFailure(
        'not_executable',
        `Configured ${name} executable could not be resolved: ${configured}`,
        configured,
      );
    }
    if (isInside(real, repoReal) || isInside(configured, repoRoot)) {
      return lookupFailure(
        'inside_repo',
        `Refusing to run ${name} from inside the repository: ${real}`,
        real,
      );
    }
    return { ok: true, value: { path: configured, realPath: real } };
  }

  const pathValue = options.pathEnv ?? options.env?.PATH ?? process.env.PATH ?? '';
  const candidates: string[] = [];
  const pushCandidate = (candidate: string): void => {
    const resolved = path.resolve(candidate);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  for (const entry of pathValue.split(path.delimiter)) {
    if (entry.length > 0 && path.isAbsolute(entry)) pushCandidate(path.join(entry, name));
  }
  for (const dir of await usualInstallDirs({ homeDir: options.homeDir })) {
    pushCandidate(path.join(dir, name));
  }

  let insideRepo: string | undefined;
  for (const candidate of candidates) {
    if (!(await isExecutableFile(candidate))) continue;
    let real: string;
    try {
      real = await realpath(candidate);
    } catch {
      continue;
    }
    if (isInside(real, repoReal) || isInside(candidate, repoRoot)) {
      insideRepo ??= real;
      continue;
    }
    return { ok: true, value: { path: candidate, realPath: real } };
  }
  if (insideRepo !== undefined) {
    return lookupFailure(
      'inside_repo',
      `Refusing to run ${name} from inside the repository: ${insideRepo}`,
      insideRepo,
    );
  }
  const installHint =
    name === 'openspec'
      ? ' Install OpenSpec 2.x with: npm install -g @fission-ai/openspec@latest'
      : '';
  return lookupFailure(
    'not_found',
    `${name} executable not found in PATH or usual install folders.${installHint}`,
  );
}

function commandFailure<T>(
  command: string,
  message: string,
  version?: string,
  field?: string,
): CommandResult<T> {
  const error: CommandError = { command, message };
  if (version !== undefined) error.version = version;
  if (field !== undefined) error.field = field;
  return { ok: false, error };
}

function processFailure<T>(
  command: string,
  result: RunResult,
  version?: string,
): CommandResult<T> {
  switch (result.failure) {
    case 'timeout':
      return commandFailure(command, `OpenSpec ${command} timed out`, version);
    case 'output_limit':
      return commandFailure(command, `OpenSpec ${command} exceeded the output limit`, version);
    case 'aborted':
      return commandFailure(command, `OpenSpec ${command} was aborted`, version);
    case 'spawn_error':
      return commandFailure(
        command,
        `Could not start OpenSpec: ${result.error ?? 'unknown error'}`,
        version,
      );
    default:
      break;
  }
  if (result.signal !== null) {
    return commandFailure(
      command,
      `OpenSpec ${command} was terminated by signal ${result.signal}`,
      version,
    );
  }
  return commandFailure(command, `OpenSpec ${command} failed`, version);
}

async function runCli(
  executable: string,
  args: readonly string[],
  options: OpenSpecBaseOptions,
): Promise<RunResult> {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = options.repoRoot ?? options.cwd;
  const childPath = await buildChildPath(executable, {
    homeDir: options.homeDir,
    pathEnv: options.pathEnv,
    repoRoot,
  });
  return run(executable, args, {
    cwd,
    env: {
      PATH: childPath,
      OPENSPEC_TELEMETRY: '0',
      NO_COLOR: '1',
      CI: '1',
    },
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    signal: options.signal,
  });
}

type ParsedJson = { ok: true; value: unknown } | { ok: false };

function parseJson(stdout: string): ParsedJson {
  const text = stdout.trim();
  if (text.length === 0) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

async function runContractCommand<T>(
  executable: string,
  args: readonly string[],
  options: OpenSpecProjectOptions,
  command: string,
  parser: (payload: unknown, meta: ContractMeta) => CommandResult<T>,
  acceptNonZero = false,
): Promise<CommandResult<T>> {
  const result = await runCli(executable, args, options);
  if (result.failure !== null) return processFailure(command, result, options.version);
  const parsed = parseJson(result.stdout);

  if (result.code !== 0 && !acceptNonZero) {
    const messages = parsed.ok ? cliErrorMessages(parsed.value) : [];
    const detail =
      messages.length > 0
        ? messages.join('; ')
        : result.stderr.trim() || `OpenSpec ${command} failed with exit code ${result.code ?? 'unknown'}`;
    return commandFailure(command, detail, options.version);
  }
  if (!parsed.ok) {
    if (result.code !== 0) {
      return commandFailure(
        command,
        result.stderr.trim() ||
          `OpenSpec ${command} failed with exit code ${result.code ?? 'unknown'}`,
        options.version,
      );
    }
    return commandFailure(
      command,
      `OpenSpec ${command} returned invalid JSON`,
      options.version,
      'response',
    );
  }
  const validated = parser(parsed.value, { command, version: options.version });
  if (!validated.ok) {
    const messages = cliErrorMessages(parsed.value);
    if (messages.length > 0) {
      return commandFailure(command, messages.join('; '), options.version);
    }
    return validated;
  }
  return validated;
}

export async function getVersion(
  executable: string,
  options: OpenSpecBaseOptions = {},
): Promise<CommandResult<VersionInfo>> {
  const result = await runCli(executable, ['--version'], options);
  if (result.failure !== null) return processFailure('--version', result);
  if (result.code !== 0) {
    const detail =
      result.stderr.trim() || `OpenSpec --version failed with exit code ${result.code ?? 'unknown'}`;
    return commandFailure('--version', detail);
  }
  return parseVersionOutput(result.stdout, { command: '--version' });
}

export async function templates(
  executable: string,
  options: OpenSpecProjectOptions,
): Promise<CommandResult<TemplatesData>> {
  return runContractCommand(
    executable,
    ['templates', '--schema', 'spec-driven', '--json'],
    options,
    'templates',
    parseTemplates,
  );
}

export async function list(
  executable: string,
  options: OpenSpecProjectOptions,
): Promise<CommandResult<ListData>> {
  return runContractCommand(executable, ['list', '--json'], options, 'list', parseList);
}

export async function status(
  executable: string,
  change: string,
  options: OpenSpecProjectOptions,
): Promise<CommandResult<StatusData>> {
  return runContractCommand(
    executable,
    ['status', '--change', change, '--json'],
    options,
    'status',
    parseStatus,
  );
}

export async function validate(
  executable: string,
  change: string,
  options: OpenSpecProjectOptions,
): Promise<CommandResult<ValidateData>> {
  return runContractCommand(
    executable,
    ['validate', change, '--type', 'change', '--no-interactive', '--json'],
    options,
    'validate',
    parseValidate,
    true,
  );
}

export async function instructionsApply(
  executable: string,
  change: string,
  options: OpenSpecProjectOptions,
): Promise<CommandResult<InstructionsApplyData>> {
  return runContractCommand(
    executable,
    ['instructions', 'apply', '--change', change, '--json'],
    options,
    'instructions apply',
    parseInstructionsApply,
  );
}

export async function archive(
  executable: string,
  change: string,
  options: OpenSpecProjectOptions,
): Promise<CommandResult<ArchiveData>> {
  const result = await runCli(executable, ['archive', change, '--yes', '--json'], options);
  if (result.failure !== null) return processFailure('archive', result, options.version);
  const parsed = parseJson(result.stdout);
  if (result.code === 0) {
    const payload = parsed.ok ? parsed.value : undefined;
    return parseArchive(payload, 0, { command: 'archive', version: options.version });
  }
  if (parsed.ok) {
    const messages = cliErrorMessages(parsed.value);
    const validated = parseArchive(parsed.value, result.code ?? 1, {
      command: 'archive',
      version: options.version,
    });
    if (!validated.ok && messages.length === 0 && result.stderr.trim().length > 0) {
      return commandFailure('archive', result.stderr.trim(), options.version);
    }
    return validated;
  }
  const detail =
    result.stderr.trim() || `OpenSpec archive failed with exit code ${result.code ?? 'unknown'}`;
  return commandFailure('archive', detail, options.version);
}
