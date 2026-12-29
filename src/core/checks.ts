import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import * as path from 'node:path';
import { makeCheckFinding } from './findings.ts';
import type { CheckFindingInput } from './findings.ts';
import { inspectTopLevelKeys } from './guards.ts';
import type { FindingRecord, Severity } from './store.ts';

export type CheckCode =
  | 'validate.error'
  | 'validate.warning'
  | 'apply.blocked'
  | 'tasks.empty'
  | 'capability.missing_spec'
  | 'capability.undeclared_spec'
  | 'spec.skip_specs_conflict'
  | 'spec.requirement_missing'
  | 'spec.modified_old_name'
  | 'spec.requirement_duplicated'
  | 'spec.requirement_collision'
  | 'capability.shared_change'
  | 'plan.symlink_escape';

export interface ApplyStateInput {
  state: string;
  progress?: { total: number; complete?: number } | null;
  totalTasks?: number;
}

export interface ChecksInput {
  rootDir: string;
  changeName: string;
  validationIssues?: readonly unknown[];
  applyState?: ApplyStateInput | null;
}

export interface SharedCapability {
  capability: string;
  changes: string[];
}

interface DeltaOperations {
  added: string[];
  modified: string[];
  removed: string[];
  renamed: Array<{ from: string; to: string }>;
}

const ROOT_PLAN_FILES = ['proposal.md', 'design.md', 'tasks.md', '.openspec.yaml'] as const;
const REQUIREMENT_HEADER = /^###\s*Requirement:\s*(.+)\s*$/i;
const REQUIREMENTS_SECTION = /^##\s+Requirements(?:[ \t]+#+)?\s*$/i;
const TOP_LEVEL_HEADING = /^##\s+/;
const KEBAB_CAPABILITY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const REMOVED_BULLET = /^\s*[-*+]\s*`?###\s*Requirement:\s*(.+?)`?\s*$/;
const RENAME_FROM = /^\s*[-*+]?\s*FROM:\s*`?###\s*Requirement:\s*(.+?)`?\s*$/;
const RENAME_TO = /^\s*[-*+]?\s*TO:\s*`?###\s*Requirement:\s*(.+?)`?\s*$/;

function stripClosingSequence(title: string): string {
  return title.replace(/[ \t]+#+[ \t]*$/, '').trim();
}

function normalizeRequirementName(name: string): string {
  return stripClosingSequence(name);
}

function normalizeLines(text: string): string[] {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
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
    if (
      closer &&
      closer[1]![0] === active.marker &&
      closer[1]!.length >= active.length
    ) {
      active = null;
    }
  }
  return mask;
}

function toPosix(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function resolveLinkTarget(fullPath: string): string | null {
  const resolved = safeRealpath(fullPath);
  if (resolved !== null) return resolved;
  let link: string;
  try {
    link = readlinkSync(fullPath);
  } catch {
    return null;
  }
  if (path.isAbsolute(link)) return path.resolve(link);
  const parent = safeRealpath(path.dirname(fullPath)) ?? path.dirname(fullPath);
  const lexical = path.resolve(parent, link);
  return safeRealpath(lexical) ?? lexical;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTextFile(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function changeDirOf(rootDir: string, changeName: string): string {
  return path.join(rootDir, 'openspec', 'changes', changeName);
}

function looksLikeFile(relativePath: string): boolean {
  if (ROOT_PLAN_FILES.includes(relativePath as (typeof ROOT_PLAN_FILES)[number])) {
    return true;
  }
  if (relativePath === 'specs' || relativePath.startsWith('specs/')) return true;
  return relativePath.includes('.');
}

function issueFile(changeDir: string, rawPath: unknown): string {
  if (typeof rawPath !== 'string') return 'proposal.md';
  let candidate = rawPath.trim().replace(/\\/g, '/');
  while (candidate.startsWith('./')) candidate = candidate.slice(2);
  if (
    candidate === '' ||
    candidate === 'file' ||
    candidate === 'lifecycle' ||
    candidate === 'change'
  ) {
    return '.openspec.yaml';
  }
  if (candidate.startsWith('/') || candidate.split('/').includes('..')) {
    return 'proposal.md';
  }
  if (
    ROOT_PLAN_FILES.includes(candidate as (typeof ROOT_PLAN_FILES)[number]) ||
    candidate === 'specs' ||
    candidate.startsWith('specs/')
  ) {
    return candidate;
  }
  const asDelta = path.join(changeDir, 'specs', ...candidate.split('/'));
  try {
    if (lstatSync(asDelta).isFile()) return `specs/${candidate}`;
  } catch {
    // Fall through to the suffix heuristic.
  }
  if (/(?:^|\/)spec\.md$/.test(candidate)) return `specs/${candidate}`;
  return looksLikeFile(candidate) ? candidate : 'proposal.md';
}

export function declaresSkipSpecs(changeDir: string): boolean {
  const text = readTextFile(path.join(changeDir, '.openspec.yaml'));
  if (text === null) return false;
  const parsed = inspectTopLevelKeys(text, '.openspec.yaml');
  if (!parsed.ok) return false;
  const entry = parsed.entries.find((item) => item.key === 'skip_specs');
  if (!entry || entry.value === null) return false;
  return entry.value.toLowerCase() === 'true';
}

function parseProposalCapabilities(proposal: string | null): string[] {
  if (proposal === null) return [];
  const lines = normalizeLines(proposal);
  const mask = buildFenceMask(lines);
  const capabilities = new Set<string>();
  let inCapabilities = false;
  let group: 'new' | 'modified' | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    if (mask[index]) continue;
    const line = lines[index]!;
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const title = stripClosingSequence(heading[2]!).toLowerCase();
      if (level <= 2) {
        inCapabilities =
          level === 2 && (title === 'capabilities' || title === 'capacidades');
        group = null;
        continue;
      }
      if (!inCapabilities) continue;
      if (level === 3) {
        if (title === 'new capabilities' || title === 'nuevas capacidades' || title === 'capacidades nuevas') {
          group = 'new';
        } else if (title === 'modified capabilities' || title === 'capacidades modificadas') {
          group = 'modified';
        } else {
          group = null;
        }
        continue;
      }
      continue;
    }
    if (!inCapabilities || group === null) continue;
    const item = /^\s*[-*+]\s+`([^`]+)`\s*:/.exec(line);
    if (!item) continue;
    const name = item[1]!.trim();
    if (KEBAB_CAPABILITY.test(name)) capabilities.add(name);
  }

  return [...capabilities].sort();
}

function listDeltaCapabilities(changeDir: string): string[] {
  const specsDir = path.join(changeDir, 'specs');
  const rootReal = safeRealpath(changeDir);
  let stats;
  try {
    stats = lstatSync(specsDir);
  } catch {
    return [];
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) return [];

  let entries;
  try {
    entries = readdirSync(specsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const capabilities: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const specPath = path.join(specsDir, entry.name, 'spec.md');
    let specStats;
    try {
      specStats = lstatSync(specPath);
    } catch {
      continue;
    }
    if (specStats.isSymbolicLink()) {
      const target = resolveLinkTarget(specPath);
      if (rootReal === null || target === null || !isInside(rootReal, target)) continue;
    } else if (!specStats.isFile()) {
      continue;
    }
    capabilities.push(entry.name);
  }
  return capabilities.sort();
}

function readDeltaSpec(changeDir: string, capability: string): string | null {
  const rootReal = safeRealpath(changeDir);
  const specPath = path.join(changeDir, 'specs', capability, 'spec.md');
  if (rootReal === null) return null;
  const target = resolveLinkTarget(specPath);
  if (target === null || !isInside(rootReal, target)) return null;
  return readTextFile(specPath);
}

function activeChangeNames(rootDir: string): string[] {
  const changesDir = path.join(rootDir, 'openspec', 'changes');
  let entries;
  try {
    entries = readdirSync(changesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name !== 'archive' && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

export function listActiveCapabilityChanges(rootDir: string): SharedCapability[] {
  const byCapability = new Map<string, string[]>();
  for (const changeName of activeChangeNames(rootDir)) {
    const changeDir = changeDirOf(rootDir, changeName);
    for (const capability of listDeltaCapabilities(changeDir)) {
      const list = byCapability.get(capability) ?? [];
      list.push(changeName);
      byCapability.set(capability, list);
    }
  }
  return [...byCapability.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([capability, changes]) => ({
      capability,
      changes: [...changes].sort(),
    }));
}

export function sharedCapabilities(rootDir: string, changeName: string): SharedCapability[] {
  const current = new Set(
    listDeltaCapabilities(changeDirOf(rootDir, changeName)),
  );
  const result: SharedCapability[] = [];
  for (const item of listActiveCapabilityChanges(rootDir)) {
    if (!current.has(item.capability)) continue;
    const others = item.changes.filter((name) => name !== changeName);
    if (others.length > 0) {
      result.push({ capability: item.capability, changes: others });
    }
  }
  return result;
}

function splitDeltaSections(
  lines: readonly string[],
  mask: readonly boolean[],
): Array<{ title: string; start: number; end: number }> {
  const indices: Array<{ title: string; index: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (mask[index]) continue;
    const match = /^(##)\s+(.+)$/.exec(lines[index]!);
    if (match) {
      indices.push({ title: stripClosingSequence(match[2]!), index });
    }
  }
  return indices.map((current, position) => ({
    title: current.title,
    start: current.index,
    end: indices[position + 1]?.index ?? lines.length,
  }));
}

function parseDeltaOperations(text: string): DeltaOperations {
  const lines = normalizeLines(text);
  const mask = buildFenceMask(lines);
  const sections = splitDeltaSections(lines, mask);
  const operations: DeltaOperations = {
    added: [],
    modified: [],
    removed: [],
    renamed: [],
  };

  for (const section of sections) {
    const title = section.title.toLowerCase();
    const isAdded = title === 'added requirements';
    const isModified = title === 'modified requirements';
    const isRemoved = title === 'removed requirements';
    const isRenamed = title === 'renamed requirements';
    if (!isAdded && !isModified && !isRemoved && !isRenamed) continue;

    let pendingFrom: string | null = null;
    for (let index = section.start + 1; index < section.end; index += 1) {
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
        const match = REQUIREMENT_HEADER.exec(line);
        if (match) {
          operations.removed.push(normalizeRequirementName(match[1]!));
          continue;
        }
        const bullet = REMOVED_BULLET.exec(line);
        if (bullet) {
          operations.removed.push(normalizeRequirementName(bullet[1]!));
        }
      } else if (isRenamed) {
        const from = RENAME_FROM.exec(line);
        if (from) {
          pendingFrom = normalizeRequirementName(from[1]!);
          continue;
        }
        const to = RENAME_TO.exec(line);
        if (to) {
          if (pendingFrom !== null) {
            operations.renamed.push({
              from: pendingFrom,
              to: normalizeRequirementName(to[1]!),
            });
            pendingFrom = null;
          }
        }
      }
    }
  }

  return operations;
}

function baseRequirementCounts(text: string | null): Map<string, number> {
  const counts = new Map<string, number>();
  if (text === null) return counts;
  const lines = normalizeLines(text);
  const mask = buildFenceMask(lines);
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (!mask[index] && REQUIREMENTS_SECTION.test(lines[index]!)) {
      start = index;
      break;
    }
  }
  if (start < 0) return counts;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (!mask[index] && TOP_LEVEL_HEADING.test(lines[index]!)) {
      end = index;
      break;
    }
  }
  for (let index = start + 1; index < end; index += 1) {
    if (mask[index]) continue;
    const match = REQUIREMENT_HEADER.exec(lines[index]!);
    if (!match) continue;
    const name = normalizeRequirementName(match[1]!);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

function addFindingsSymlinks(
  changeDir: string,
  add: (input: CheckFindingInput) => void,
): void {
  const rootReal = safeRealpath(changeDir);
  if (rootReal === null) return;

  const reportIfEscaping = (fullPath: string, relativePath: string): void => {
    let stats;
    try {
      stats = lstatSync(fullPath);
    } catch {
      return;
    }
    if (!stats.isSymbolicLink()) return;
    const target = resolveLinkTarget(fullPath);
    if (target === null || isInside(rootReal, target)) return;
    add({
      code: 'plan.symlink_escape',
      object: relativePath,
      severity: 'blocker',
      file: relativePath,
      problem: `Plan entry '${relativePath}' is a symbolic link pointing outside the change folder; the plan hash ignores it, so its content would escape approval.`,
      suggestion: `Replace the symbolic link '${relativePath}' with the real file or folder inside the change folder.`,
    });
  };

  for (const name of ROOT_PLAN_FILES) {
    reportIfEscaping(path.join(changeDir, name), name);
  }

  const specsDir = path.join(changeDir, 'specs');
  let specsStats;
  try {
    specsStats = lstatSync(specsDir);
  } catch {
    return;
  }
  if (specsStats.isSymbolicLink()) {
    reportIfEscaping(specsDir, 'specs');
    return;
  }
  if (!specsStats.isDirectory()) return;

  const walk = (dir: string, relativeDir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = `${relativeDir}/${entry.name}`;
      let stats;
      try {
        stats = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) {
        reportIfEscaping(fullPath, relativePath);
        continue;
      }
      if (stats.isDirectory()) walk(fullPath, relativePath);
    }
  };
  walk(specsDir, 'specs');
}

function deltaFindings(
  capability: string,
  deltaText: string,
  baseText: string | null,
  add: (input: CheckFindingInput) => void,
): void {
  const operations = parseDeltaOperations(deltaText);
  const counts = baseRequirementCounts(baseText);
  const renamedByFrom = new Map<string, string>();
  const file = `specs/${capability}/spec.md`;
  const baseFile = `openspec/specs/${capability}/spec.md`;
  const baseMissing = baseText === null;
  const objectOf = (operation: string, name: string): string =>
    JSON.stringify([capability, operation, name]);

  const addMissing = (operation: string, name: string): void => {
    add({
      code: 'spec.requirement_missing',
      object: objectOf(operation, name),
      severity: 'blocker',
      file,
      problem: baseMissing
        ? `${operation} requirement '${name}' in capability '${capability}' cannot be matched because ${baseFile} does not exist.`
        : `${operation} requirement '${name}' does not exist in ${baseFile} (capability '${capability}').`,
      suggestion: baseMissing
        ? `Create ${baseFile} first or use only ADDED requirements for a new capability.`
        : `Use the exact Requirement header from ${baseFile}, or add the requirement to the base spec first.`,
    });
  };

  const addDuplicated = (operation: string, name: string, count: number): void => {
    add({
      code: 'spec.requirement_duplicated',
      object: objectOf(operation, name),
      severity: 'blocker',
      file,
      problem: `Requirement '${name}' appears ${count} times in ${baseFile}, so ${operation} cannot target it unambiguously.`,
      suggestion: `Keep exactly one Requirement header named '${name}' in ${baseFile} before applying this delta.`,
    });
  };

  const addCollision = (operation: string, name: string): void => {
    add({
      code: 'spec.requirement_collision',
      object: objectOf(operation, name),
      severity: 'blocker',
      file,
      problem:
        operation === 'ADDED'
          ? `ADDED requirement '${name}' already exists in ${baseFile} (capability '${capability}').`
          : `${operation} requirement '${name}' already exists in ${baseFile} (capability '${capability}').`,
      suggestion:
        operation === 'ADDED'
          ? `Remove the ADDED requirement or change it to MODIFIED to update the existing requirement.`
          : `Choose a new name for '${name}' that does not exist in ${baseFile}.`,
    });
  };

  for (const pair of operations.renamed) {
    renamedByFrom.set(pair.from, pair.to);
    const fromCount = counts.get(pair.from) ?? 0;
    if (fromCount === 0) {
      addMissing('RENAMED FROM', pair.from);
    } else if (fromCount > 1) {
      addDuplicated('RENAMED FROM', pair.from, fromCount);
    }
    const toCount = counts.get(pair.to) ?? 0;
    if (toCount > 0) {
      addCollision('RENAMED TO', pair.to);
    }
    if (fromCount > 0 && toCount === 0) {
      counts.delete(pair.from);
      counts.set(pair.to, 1);
    }
  }

  for (const name of operations.modified) {
    if (renamedByFrom.has(name)) {
      const newName = renamedByFrom.get(name)!;
      add({
        code: 'spec.modified_old_name',
        object: objectOf('MODIFIED', name),
        severity: 'blocker',
        file,
        problem: `MODIFIED requirement '${name}' uses the old name of a requirement renamed to '${newName}' in this change.`,
        suggestion: `Rename the MODIFIED Requirement header to '${newName}' so it refers to the new requirement name.`,
      });
      continue;
    }
    const count = counts.get(name) ?? 0;
    if (count === 0) addMissing('MODIFIED', name);
    else if (count > 1) addDuplicated('MODIFIED', name, count);
  }

  for (const name of operations.removed) {
    const count = counts.get(name) ?? 0;
    if (count === 0) addMissing('REMOVED', name);
    else if (count > 1) addDuplicated('REMOVED', name, count);
  }

  for (const name of operations.added) {
    if ((counts.get(name) ?? 0) > 0) addCollision('ADDED', name);
  }
}

export function runChecks(input: ChecksInput): FindingRecord[] {
  const changeDir = changeDirOf(input.rootDir, input.changeName);
  const findings = new Map<string, FindingRecord>();
  const add = (finding: CheckFindingInput): void => {
    const record = makeCheckFinding(finding);
    if (!findings.has(record.key)) findings.set(record.key, record);
  };

  for (const issue of input.validationIssues ?? []) {
    if (!isRecord(issue)) continue;
    const level = typeof issue.level === 'string' ? issue.level.trim().toUpperCase() : '';
    const message = typeof issue.message === 'string' ? issue.message.trim() : '';
    if (level !== 'ERROR' && level !== 'WARNING') continue;
    const file = issueFile(changeDir, issue.path);
    const severity: Severity = level === 'ERROR' ? 'blocker' : 'major';
    const code: CheckCode = level === 'ERROR' ? 'validate.error' : 'validate.warning';
    const issuePath = typeof issue.path === 'string' ? issue.path : '';
    add({
      code,
      object: JSON.stringify([level, issuePath, message]),
      severity,
      file,
      problem: `OpenSpec validation reported ${level === 'ERROR' ? 'an error' : 'a warning'} in ${file}: ${message}`,
      suggestion:
        level === 'ERROR'
          ? 'Fix the reported validation error and run OpenSpec validation again.'
          : 'Review the warning and fix it if it applies to this change.',
    });
  }

  const applyState = input.applyState ?? null;
  if (applyState !== null) {
    if (applyState.state.trim().toLowerCase() === 'blocked') {
      add({
        code: 'apply.blocked',
        object: 'blocked',
        severity: 'blocker',
        file: 'tasks.md',
        problem: 'OpenSpec instructions apply reports state "blocked", so the change is not ready to implement.',
        suggestion: 'Complete the missing or invalid artifacts reported by OpenSpec and check instructions apply again.',
      });
    }
    const total =
      applyState.progress && typeof applyState.progress.total === 'number'
        ? applyState.progress.total
        : applyState.totalTasks;
    if (typeof total === 'number' && total <= 0) {
      add({
        code: 'tasks.empty',
        object: 'zero',
        severity: 'blocker',
        file: 'tasks.md',
        problem: 'The change has no tasks to implement.',
        suggestion: 'Add at least one checkbox task to tasks.md.',
      });
    }
  }

  const proposal = readTextFile(path.join(changeDir, 'proposal.md'));
  const declared = parseProposalCapabilities(proposal);
  const declaredSet = new Set(declared);
  const deltas = listDeltaCapabilities(changeDir);
  const deltaSet = new Set(deltas);
  const skipSpecs = declaresSkipSpecs(changeDir);

  for (const capability of declared) {
    if (deltaSet.has(capability)) continue;
    add({
      code: 'capability.missing_spec',
      object: capability,
      severity: 'major',
      file: 'proposal.md',
      problem: `The proposal declares capability '${capability}' but the change has no delta spec at specs/${capability}/spec.md.`,
      suggestion: `Add specs/${capability}/spec.md or remove '${capability}' from the proposal's capability list.`,
    });
  }

  for (const capability of deltas) {
    if (declaredSet.has(capability)) continue;
    add({
      code: 'capability.undeclared_spec',
      object: capability,
      severity: 'major',
      file: `specs/${capability}/spec.md`,
      problem: `The change has a delta spec for capability '${capability}', but the proposal does not list it under New Capabilities or Modified Capabilities.`,
      suggestion: `List '${capability}' in the proposal's capability section or remove its delta spec.`,
    });
  }

  if (skipSpecs && deltas.length > 0) {
    add({
      code: 'spec.skip_specs_conflict',
      object: 'skip_specs',
      severity: 'major',
      file: '.openspec.yaml',
      problem: `The change declares skip_specs: true in .openspec.yaml but also has delta specs (${deltas.join(', ')}).`,
      suggestion: 'Remove skip_specs from .openspec.yaml or delete the delta specs under specs/.',
    });
  }

  for (const capability of deltas) {
    const deltaText = readDeltaSpec(changeDir, capability);
    if (deltaText === null) continue;
    const baseText = readTextFile(
      path.join(input.rootDir, 'openspec', 'specs', capability, 'spec.md'),
    );
    deltaFindings(capability, deltaText, baseText, add);
  }

  for (const shared of sharedCapabilities(input.rootDir, input.changeName)) {
    for (const other of shared.changes) {
      add({
        code: 'capability.shared_change',
        object: JSON.stringify([shared.capability, other]),
        severity: 'nit',
        file: `specs/${shared.capability}/spec.md`,
        problem: `Another active change '${other}' also has a delta for capability '${shared.capability}'.`,
        suggestion: `Coordinate with '${other}' or archive it first so both changes do not modify the same capability at once.`,
      });
    }
  }

  addFindingsSymlinks(changeDir, add);

  return [...findings.values()];
}
