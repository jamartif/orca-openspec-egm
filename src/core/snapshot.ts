import { constants } from 'node:fs';
import type { Dirent } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listPlanFiles } from './plan.ts';
import { run } from './process.ts';

export interface SnapshotLimits {
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
}

export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = Object.freeze({
  maxFiles: 50_000,
  maxBytes: 1024 * 1024 * 1024,
  maxFileBytes: 5 * 1024 * 1024,
});

export type SnapshotErrorReason =
  | 'repo_too_large'
  | 'missing_file'
  | 'file_too_large'
  | 'unsafe_path'
  | 'git_failed'
  | 'copy_failed';

export class SnapshotError extends Error {
  readonly reason: SnapshotErrorReason;
  readonly filePath: string | undefined;

  constructor(reason: SnapshotErrorReason, message: string, filePath?: string) {
    super(message);
    this.name = 'SnapshotError';
    this.reason = reason;
    this.filePath = filePath;
  }
}

export interface Snapshot {
  readonly root: string;
  readonly files: readonly string[];
  dispose(): Promise<void>;
}

export interface ReviewSnapshots {
  readonly full: Snapshot;
  readonly planOnly: Snapshot;
  dispose(): Promise<void>;
}

export interface SnapshotOptions {
  repoRoot: string;
  changeDir?: string;
  /** Repository-relative paths. When omitted, derived from changeDir. */
  planFiles?: readonly string[];
  /** Repository-relative paths of the canonical specs touched by the change. */
  baseSpecs?: readonly string[];
  limits?: Partial<SnapshotLimits>;
  tempRoot?: string;
}

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const COPY_CONCURRENCY = 16;

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function normalizeRelative(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0') || raw.includes('\\')) {
    throw new SnapshotError('unsafe_path', `Unsafe path: ${JSON.stringify(raw)}`, raw);
  }
  if (path.posix.isAbsolute(raw) || path.isAbsolute(raw)) {
    throw new SnapshotError('unsafe_path', `Path must be relative: ${raw}`, raw);
  }
  const normalized = path.posix.normalize(raw);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new SnapshotError('unsafe_path', `Path escapes the repository: ${raw}`, raw);
  }
  const segments = normalized.split('/');
  if (
    normalized.startsWith('/') ||
    segments.length === 0 ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new SnapshotError('unsafe_path', `Unsafe path: ${raw}`, raw);
  }
  return normalized;
}

function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith('.env')) return true;
  if (lower.endsWith('.pem') || lower.endsWith('.key') || lower.endsWith('.p12')) return true;
  if (lower.startsWith('id_rsa') || lower.startsWith('id_ed25519')) return true;
  if (/^credentials.*\.json$/.test(lower)) return true;
  return lower === '.npmrc' || lower === '.netrc';
}

export function isSnapshotExcluded(relativePath: string): boolean {
  const segments = relativePath.split('/');
  const base = segments[segments.length - 1] ?? '';
  const lowerBase = base.toLowerCase();
  if (isSecretName(base)) return true;
  if (lowerBase === 'claude.md' || lowerBase === 'agents.md' || lowerBase === '.mcp.json') {
    return true;
  }
  return segments.some((segment) => {
    const lower = segment.toLowerCase();
    return lower === '.claude' || lower === '.codex' || lower === '.agents';
  });
}

async function listGitFiles(repoRoot: string): Promise<string[]> {
  const result = await run(
    'git',
    ['-C', repoRoot, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    {
      cwd: repoRoot,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
    },
  );
  if (result.failure !== null || result.code !== 0) {
    const detail = result.error ?? result.stderr.trim() ?? '';
    throw new SnapshotError(
      'git_failed',
      `git ls-files failed${detail === '' ? '' : `: ${detail.slice(0, 500)}`}`,
    );
  }
  return result.stdout.split('\0').filter((entry) => entry.length > 0);
}

async function resolveInputs(
  options: SnapshotOptions,
  repoRoot: string,
): Promise<{ planFiles: string[]; baseSpecs: string[] }> {
  let changeRel: string | null = null;
  if (options.changeDir !== undefined) {
    let changeReal: string;
    try {
      changeReal = await realpath(options.changeDir);
    } catch {
      throw new SnapshotError('missing_file', `Change directory not found: ${options.changeDir}`, options.changeDir);
    }
    if (!isInside(repoRoot, changeReal)) {
      throw new SnapshotError('unsafe_path', `Change directory is outside the repository: ${options.changeDir}`, options.changeDir);
    }
    changeRel = path.relative(repoRoot, changeReal).split(path.sep).join('/');
    if (changeRel === '' || changeRel === '.' || changeRel.startsWith('..')) {
      throw new SnapshotError('unsafe_path', `Unsafe change directory: ${options.changeDir}`, options.changeDir);
    }
  }

  let planFiles: string[];
  if (options.planFiles !== undefined) {
    planFiles = [...options.planFiles];
  } else if (changeRel !== null) {
    const changeAbs = path.join(repoRoot, ...changeRel.split('/'));
    planFiles = listPlanFiles(changeAbs).map((file) => `${changeRel}/${file}`);
  } else {
    throw new SnapshotError('missing_file', 'planFiles or changeDir is required');
  }

  let baseSpecs: string[];
  if (options.baseSpecs !== undefined) {
    baseSpecs = [...options.baseSpecs];
  } else if (changeRel !== null) {
    baseSpecs = await deriveBaseSpecs(repoRoot, changeRel);
  } else {
    baseSpecs = [];
  }

  return { planFiles, baseSpecs };
}

async function deriveBaseSpecs(repoRoot: string, changeRel: string): Promise<string[]> {
  const parts = changeRel.split('/');
  const changesIndex = parts.lastIndexOf('changes');
  if (changesIndex < 0) return [];
  const specsRel = [...parts.slice(0, changesIndex), 'specs'].join('/');
  const changeSpecs = path.join(repoRoot, ...parts, 'specs');
  let entries: Dirent[];
  try {
    entries = await readdir(changeSpecs, { withFileTypes: true });
  } catch {
    return [];
  }
  const result: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const specRel = `${specsRel}/${entry.name}/spec.md`;
    try {
      const info = await lstat(path.join(repoRoot, ...specRel.split('/')));
      if (!info.isSymbolicLink() && info.isFile()) result.push(specRel);
    } catch {
      // The canonical spec does not exist for this capability.
    }
  }
  result.sort();
  return result;
}

async function inspectRegularFile(
  repoRoot: string,
  rel: string,
  dirCache: Map<string, boolean>,
): Promise<number | null> {
  const source = path.join(repoRoot, ...rel.split('/'));
  let info;
  try {
    info = await lstat(source);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new SnapshotError('copy_failed', `Cannot inspect ${rel}: ${String(error)}`, rel);
  }
  if (info.isSymbolicLink()) return null;
  if (!info.isFile()) return null;

  const parent = path.dirname(source);
  let plain = dirCache.get(parent);
  if (plain === undefined) {
    try {
      plain = (await realpath(parent)) === parent;
    } catch {
      plain = false;
    }
    dirCache.set(parent, plain);
  }
  if (!plain) return null;
  return info.size;
}

async function copyOne(
  repoRoot: string,
  copyRoot: string,
  copyRootReal: string,
  rel: string,
): Promise<void> {
  const source = path.join(repoRoot, ...rel.split('/'));
  const destination = path.resolve(copyRoot, ...rel.split('/'));
  if (!isInside(copyRoot, destination)) {
    throw new SnapshotError('unsafe_path', `Path escapes the copy: ${rel}`, rel);
  }
  try {
    await mkdir(path.dirname(destination), { recursive: true });
    const resolvedParent = await realpath(path.dirname(destination));
    if (!isInside(copyRootReal, resolvedParent)) {
      throw new SnapshotError('unsafe_path', `Path escapes the copy: ${rel}`, rel);
    }
    try {
      await copyFile(source, destination, constants.COPYFILE_FICLONE);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EINVAL' || code === 'EOPNOTSUPP' || code === 'ENOTSUP' || code === 'EXDEV') {
        await copyFile(source, destination);
      } else {
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    throw new SnapshotError('copy_failed', `Cannot copy ${rel}: ${String(error)}`, rel);
  }
}

async function copyFiles(
  repoRoot: string,
  copyRoot: string,
  copyRootReal: string,
  files: readonly string[],
): Promise<void> {
  let next = 0;
  let firstError: unknown = null;
  const worker = async (): Promise<void> => {
    while (firstError === null) {
      const index = next;
      next += 1;
      const rel = files[index];
      if (rel === undefined) return;
      try {
        await copyOne(repoRoot, copyRoot, copyRootReal, rel);
      } catch (error) {
        if (firstError === null) firstError = error;
        return;
      }
    }
  };
  const workers = Array.from({ length: Math.min(COPY_CONCURRENCY, Math.max(1, files.length)) }, () =>
    worker(),
  );
  await Promise.all(workers);
  if (firstError !== null) throw firstError;
}

function makeSnapshot(root: string, files: readonly string[]): Snapshot {
  let disposed = false;
  return {
    root,
    files: Object.freeze([...files]),
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function ensureOutsideRepo(root: string, repoRoot: string): Promise<string> {
  const resolved = await realpath(root);
  if (isInside(repoRoot, resolved)) {
    throw new SnapshotError('unsafe_path', `Temporary copy would live inside the repository: ${root}`, root);
  }
  return resolved;
}

export async function createReviewSnapshots(options: SnapshotOptions): Promise<ReviewSnapshots> {
  const limits: SnapshotLimits = {
    maxFiles: options.limits?.maxFiles ?? DEFAULT_SNAPSHOT_LIMITS.maxFiles,
    maxBytes: options.limits?.maxBytes ?? DEFAULT_SNAPSHOT_LIMITS.maxBytes,
    maxFileBytes: options.limits?.maxFileBytes ?? DEFAULT_SNAPSHOT_LIMITS.maxFileBytes,
  };

  let repoRoot: string;
  try {
    repoRoot = await realpath(options.repoRoot);
  } catch {
    throw new SnapshotError('git_failed', `Repository root not found: ${options.repoRoot}`);
  }
  const rootInfo = await lstat(repoRoot);
  if (!rootInfo.isDirectory()) {
    throw new SnapshotError('git_failed', `Repository root is not a directory: ${options.repoRoot}`);
  }

  const { planFiles, baseSpecs } = await resolveInputs(options, repoRoot);
  const gitFiles = await listGitFiles(repoRoot);

  const dirCache = new Map<string, boolean>();
  const sizes = new Map<string, number>();

  for (const raw of gitFiles) {
    // A legal but unusual file name must not block the whole review.
    if (raw.includes('\\')) continue;
    const rel = normalizeRelative(raw);
    if (isSnapshotExcluded(rel)) continue;
    const size = await inspectRegularFile(repoRoot, rel, dirCache);
    if (size === null) continue;
    if (size > limits.maxFileBytes) continue;
    sizes.set(rel, size);
  }

  const explicit: string[] = [];
  const seenExplicit = new Set<string>();
  for (const raw of [...planFiles, ...baseSpecs]) {
    const rel = normalizeRelative(raw);
    if (seenExplicit.has(rel)) continue;
    seenExplicit.add(rel);
    const size = await inspectRegularFile(repoRoot, rel, dirCache);
    if (size === null) {
      const source = path.join(repoRoot, ...rel.split('/'));
      let info;
      try {
        info = await lstat(source);
      } catch {
        throw new SnapshotError('missing_file', `Required file is missing: ${rel}`, rel);
      }
      throw new SnapshotError(
        'unsafe_path',
        info.isSymbolicLink()
          ? `Required file is a symbolic link: ${rel}`
          : `Required file is not a safe regular file: ${rel}`,
        rel,
      );
    }
    if (size > limits.maxFileBytes) {
      throw new SnapshotError(
        'file_too_large',
        `Required file exceeds ${limits.maxFileBytes} bytes: ${rel}`,
        rel,
      );
    }
    sizes.set(rel, size);
    explicit.push(rel);
  }
  explicit.sort();

  let totalBytes = 0;
  for (const size of sizes.values()) totalBytes += size;
  if (sizes.size > limits.maxFiles || totalBytes > limits.maxBytes) {
    throw new SnapshotError(
      'repo_too_large',
      `Repository has ${sizes.size} files and ${totalBytes} bytes; limits are ${limits.maxFiles} files and ${limits.maxBytes} bytes`,
    );
  }

  const baseTemp = path.resolve(options.tempRoot ?? os.tmpdir());
  await mkdir(baseTemp, { recursive: true });
  const created: string[] = [];

  try {
    const fullRoot = await mkdtemp(path.join(baseTemp, 'orca-openspec-egm-code-'));
    created.push(fullRoot);
    const fullRootReal = await ensureOutsideRepo(fullRoot, repoRoot);

    const planRoot = await mkdtemp(path.join(baseTemp, 'orca-openspec-egm-plan-'));
    created.push(planRoot);
    const planRootReal = await ensureOutsideRepo(planRoot, repoRoot);

    const allFiles = [...sizes.keys()].sort();
    await copyFiles(repoRoot, fullRoot, fullRootReal, allFiles);
    await copyFiles(repoRoot, planRoot, planRootReal, explicit);

    const full = makeSnapshot(fullRoot, allFiles);
    const planOnly = makeSnapshot(planRoot, explicit);
    let disposed = false;
    return {
      full,
      planOnly,
      async dispose(): Promise<void> {
        if (disposed) return;
        disposed = true;
        let failure: unknown = null;
        for (const snapshot of [full, planOnly]) {
          try {
            await snapshot.dispose();
          } catch (error) {
            if (failure === null) failure = error;
          }
        }
        if (failure !== null) throw failure;
      },
    };
  } catch (error) {
    for (const root of created) {
      try {
        await rm(root, { recursive: true, force: true });
      } catch {
        // Keep the original failure.
      }
    }
    throw error;
  }
}
