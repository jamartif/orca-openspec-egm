import { createHash } from 'node:crypto';
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import { join, relative, sep } from 'node:path';

export type FileHashes = Record<string, string>;

export interface PlanSnapshot {
  files: string[];
  fileHashes: FileHashes;
  planHash: string;
}

export interface PlanDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

const ROOT_FILES = ['proposal.md', 'design.md', 'tasks.md', '.openspec.yaml'];

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

function realRootOf(changeDir: string): string | null {
  try {
    return realpathSync(changeDir);
  } catch {
    return null;
  }
}

function isSafeFile(rootReal: string, filePath: string): boolean {
  try {
    const stats = lstatSync(filePath);
    if (stats.isSymbolicLink()) {
      const real = realpathSync(filePath);
      if (!isInside(rootReal, real)) return false;
      return statSync(real).isFile();
    }
    if (!stats.isFile()) return false;
    const real = realpathSync(filePath);
    return isInside(rootReal, real);
  } catch {
    return false;
  }
}

export function listPlanFiles(changeDir: string): string[] {
  const rootReal = realRootOf(changeDir);
  if (!rootReal) return [];
  const files: string[] = [];

  for (const name of ROOT_FILES) {
    const candidate = join(changeDir, name);
    if (isSafeFile(rootReal, candidate)) files.push(name);
  }

  const specsDir = join(changeDir, 'specs');
  let stats: Stats | null = null;
  try {
    stats = lstatSync(specsDir);
  } catch {
    stats = null;
  }
  if (stats && !stats.isSymbolicLink() && stats.isDirectory()) {
    const visited = new Set<string>();
    const walk = (dir: string) => {
      let realDir: string;
      try {
        realDir = realpathSync(dir);
      } catch {
        return;
      }
      if (!isInside(rootReal, realDir) || visited.has(realDir)) return;
      visited.add(realDir);
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (
          (entry.isFile() || entry.isSymbolicLink()) &&
          entry.name === 'spec.md'
        ) {
          if (isSafeFile(rootReal, full)) {
            files.push(relative(changeDir, full).split(sep).join('/'));
          }
        }
      }
    };
    walk(specsDir);
  }

  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return files;
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function normalizeTaskCheckboxes(text: string): string {
  return text.replace(
    /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[[ xX]\](?=[ \t]|$)/gm,
    '$1[ ]',
  );
}

export function normalizePlanFile(relativePath: string, content: string): string {
  const withLf = normalizeLineEndings(content);
  return relativePath === 'tasks.md'
    ? normalizeTaskCheckboxes(withLf)
    : withLf;
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function computePlan(changeDir: string): PlanSnapshot {
  const files = listPlanFiles(changeDir);
  const fileHashes: FileHashes = {};
  const normalizedByFile = new Map<string, string>();

  for (const relativePath of files) {
    const fullPath = join(changeDir, ...relativePath.split('/'));
    const content = readFileSync(fullPath, 'utf8');
    const normalized = normalizePlanFile(relativePath, content);
    normalizedByFile.set(relativePath, normalized);
    fileHashes[relativePath] = sha256(normalized);
  }

  const hash = createHash('sha256');
  for (const relativePath of files) {
    const normalized = normalizedByFile.get(relativePath)!;
    const pathBytes = Buffer.from(relativePath, 'utf8');
    const contentBytes = Buffer.from(normalized, 'utf8');
    hash.update(`${pathBytes.length}:`);
    hash.update(pathBytes);
    hash.update('\0');
    hash.update(`${contentBytes.length}:`);
    hash.update(contentBytes);
    hash.update('\0');
  }

  return { files, fileHashes, planHash: hash.digest('hex') };
}

export function diffHashes(
  before: Readonly<FileHashes>,
  after: Readonly<FileHashes>,
): PlanDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const paths = new Set<string>([
    ...Object.keys(before),
    ...Object.keys(after),
  ]);
  for (const path of [...paths].sort()) {
    const inBefore = Object.prototype.hasOwnProperty.call(before, path);
    const inAfter = Object.prototype.hasOwnProperty.call(after, path);
    if (!inBefore && inAfter) added.push(path);
    else if (inBefore && !inAfter) removed.push(path);
    else if (before[path] !== after[path]) changed.push(path);
  }
  return { added, removed, changed };
}
