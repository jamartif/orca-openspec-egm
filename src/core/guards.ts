import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';

export type GuardReason =
  | 'unsupported_platform'
  | 'config_unreadable'
  | 'config_ambiguous'
  | 'config_conflict'
  | 'duplicate_key'
  | 'unsupported_presets'
  | 'unsupported_store'
  | 'unsupported_schema'
  | 'unsupported_preset';

export interface GuardFailure {
  ok: false;
  reason: GuardReason;
  file: string | null;
  line: number | null;
}

export type GuardResult = { ok: true } | GuardFailure;

export interface TopLevelEntry {
  key: string;
  value: string | null;
  line: number;
}

export type TopLevelParseResult =
  | { ok: true; entries: TopLevelEntry[] }
  | GuardFailure;

interface ParsedScalar {
  value: string | null;
  nested: boolean;
}

type ScalarParse = ({ ok: true } & ParsedScalar) | { ok: false };

function failure(
  reason: GuardReason,
  file: string | null,
  line: number | null,
): GuardFailure {
  return { ok: false, reason, file, line };
}

function parseScalarValue(raw: string): ScalarParse {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.startsWith('#')) {
    return { ok: true, value: null, nested: true };
  }
  if (trimmed.startsWith('|') || trimmed.startsWith('>')) {
    if (/^[|>](?:[+-]?[1-9]?|[1-9][+-]?)(?:[ ]+#.*)?$/.test(trimmed)) {
      return { ok: true, value: null, nested: true };
    }
    return { ok: false };
  }
  if (trimmed.startsWith('"')) {
    const match = /^"([^"\\]*)"(?:[ ]+#.*)?$/.exec(trimmed);
    if (!match) return { ok: false };
    return { ok: true, value: match[1]!, nested: false };
  }
  if (trimmed.startsWith("'")) {
    const match = /^'([^']*)'(?:[ ]+#.*)?$/.exec(trimmed);
    if (!match) return { ok: false };
    return { ok: true, value: match[1]!, nested: false };
  }
  let value = trimmed;
  const comment = value.search(/[ ]+#/);
  if (comment >= 0) value = value.slice(0, comment).trimEnd();
  if (value === '') return { ok: true, value: null, nested: true };
  // Only a leading indicator changes how YAML reads a one-line plain scalar.
  if (/^["'{}\[\]&*!|>%@`,?]/.test(value)) return { ok: false };
  if (/^-(?: |$)/.test(value)) return { ok: false };
  if (/:(?: |$)/.test(value)) return { ok: false };
  return { ok: true, value, nested: false };
}

export function inspectTopLevelKeys(
  text: string,
  file: string,
): TopLevelParseResult {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = source.split(/\r\n?|\n/);
  const entries: TopLevelEntry[] = [];
  const seen = new Set<string>();
  let allowIndented = false;
  let hasKey = false;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const lineNumber = index + 1;
    if (line.includes('\uFEFF') || line.includes('\0')) {
      return failure('config_ambiguous', file, lineNumber);
    }
    const indent = /^[ \t]*/.exec(line)![0];
    if (indent.includes('\t')) {
      return failure('config_ambiguous', file, lineNumber);
    }
    if (line.trim() === '') continue;

    if (indent.length > 0) {
      if (!hasKey || !allowIndented) {
        return failure('config_ambiguous', file, lineNumber);
      }
      continue;
    }

    if (line.includes('\t')) {
      return failure('config_ambiguous', file, lineNumber);
    }
    if (line.startsWith('#')) continue;
    if (/^(?:---|\.\.\.)(?:[ ]+(?:#.*)?)?$/.test(line)) {
      return failure('config_ambiguous', file, lineNumber);
    }
    if (/^-(?: |$)/.test(line) || /^[\[{]/.test(line)) {
      return failure('config_ambiguous', file, lineNumber);
    }

    const keyMatch = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ ](.*))?$/.exec(line);
    if (!keyMatch) return failure('config_ambiguous', file, lineNumber);
    const key = keyMatch[1]!;
    if (seen.has(key)) return failure('duplicate_key', file, lineNumber);
    seen.add(key);

    const parsed = parseScalarValue(keyMatch[2] ?? '');
    if (!parsed.ok) return failure('config_ambiguous', file, lineNumber);
    entries.push({ key, value: parsed.value, line: lineNumber });
    allowIndented = parsed.nested;
    hasKey = true;
  }

  return { ok: true, entries };
}

function readTextFile(
  filePath: string,
  label: string,
): { ok: true; text: string } | GuardFailure {
  let bytes: Buffer;
  try {
    const stats = lstatSync(filePath);
    if (!stats.isFile() && !stats.isSymbolicLink()) {
      return failure('config_unreadable', label, null);
    }
    bytes = readFileSync(filePath);
  } catch {
    return failure('config_unreadable', label, null);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { ok: true, text };
  } catch {
    return failure('config_unreadable', label, null);
  }
}

export function checkPlatform(platform: string): GuardResult {
  if (platform === 'win32') {
    return failure('unsupported_platform', null, null);
  }
  return { ok: true };
}

export function inspectProjectConfigFile(
  filePath: string,
  label: string,
): GuardResult {
  const read = readTextFile(filePath, label);
  if (!read.ok) return read;
  const parsed = inspectTopLevelKeys(read.text, label);
  if (!parsed.ok) return parsed;
  for (const entry of parsed.entries) {
    if (entry.key === 'presets') {
      return failure('unsupported_presets', label, entry.line);
    }
    if (entry.key === 'store') {
      return failure('unsupported_store', label, entry.line);
    }
    if (entry.key === 'schema' && entry.value !== 'spec-driven') {
      return failure('unsupported_schema', label, entry.line);
    }
  }
  return { ok: true };
}

export function inspectChangeFile(
  filePath: string,
  label = '.openspec.yaml',
): GuardResult {
  const read = readTextFile(filePath, label);
  if (!read.ok) return read;
  const parsed = inspectTopLevelKeys(read.text, label);
  if (!parsed.ok) return parsed;
  for (const entry of parsed.entries) {
    if (entry.key === 'preset') {
      return failure('unsupported_preset', label, entry.line);
    }
  }
  return { ok: true };
}

export function inspectProjectConfig(
  rootDir: string,
  platform: string = process.platform,
): GuardResult {
  const platformCheck = checkPlatform(platform);
  if (!platformCheck.ok) return platformCheck;
  const yamlPath = join(rootDir, 'openspec', 'config.yaml');
  const ymlPath = join(rootDir, 'openspec', 'config.yml');
  const hasYaml = existsSync(yamlPath);
  const hasYml = existsSync(ymlPath);
  if (hasYaml && hasYml) {
    return failure('config_conflict', 'openspec/config.yaml', null);
  }
  if (!hasYaml && !hasYml) return { ok: true };
  if (hasYaml) return inspectProjectConfigFile(yamlPath, 'openspec/config.yaml');
  return inspectProjectConfigFile(ymlPath, 'openspec/config.yml');
}

export function inspectChangeConfig(
  changeDir: string,
  platform: string = process.platform,
): GuardResult {
  const platformCheck = checkPlatform(platform);
  if (!platformCheck.ok) return platformCheck;
  const filePath = join(changeDir, '.openspec.yaml');
  if (!existsSync(filePath)) return { ok: true };
  return inspectChangeFile(filePath, '.openspec.yaml');
}

export function inspectGuards(
  rootDir: string,
  changeName?: string,
  platform: string = process.platform,
): GuardResult {
  const platformCheck = checkPlatform(platform);
  if (!platformCheck.ok) return platformCheck;
  const project = inspectProjectConfig(rootDir, platform);
  if (!project.ok) return project;
  if (changeName === undefined) return { ok: true };
  const filePath = join(
    rootDir,
    'openspec',
    'changes',
    changeName,
    '.openspec.yaml',
  );
  if (!existsSync(filePath)) return { ok: true };
  return inspectChangeFile(
    filePath,
    `openspec/changes/${changeName}/.openspec.yaml`,
  );
}
