import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function installFakeOrca(dir: string): Promise<string> {
  const source = fileURLToPath(new URL('./fake-orca.mjs', import.meta.url));
  await mkdir(dir, { recursive: true });
  const destination = path.join(dir, 'orca');
  await copyFile(source, destination);
  await chmod(destination, 0o755);
  return destination;
}

export async function installFakeOpenspecDynamic(dir: string): Promise<string> {
  const source = fileURLToPath(new URL('./fake-openspec-dynamic.mjs', import.meta.url));
  await mkdir(dir, { recursive: true });
  const destination = path.join(dir, 'openspec');
  await copyFile(source, destination);
  await chmod(destination, 0o755);
  return destination;
}

export async function initGitRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
  await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
}

export interface ChangeFixtureOptions {
  proposal?: string;
  design?: string;
  tasks?: string;
  skipSpecs?: boolean;
  specs?: Record<string, string>;
}

export const DEFAULT_PROPOSAL = `# Proposal

## Why

Demo change.

## What Changes

- Update demo behavior.

## Capabilities

### New Capabilities

- \`demo\`: demo capability.

### Modified Capabilities

None.
`;

export const DEFAULT_DESIGN = `# Design

## Decisions

### D1. Demo

Demo decision.
`;

export const DEFAULT_TASKS = `# Tasks

## 1. Work

- [ ] 1.1 Do the work.
`;

export const DEFAULT_SPEC = `# Spec Delta

## ADDED Requirements

### Requirement: Demo
The system SHALL demonstrate behavior.

#### Scenario: Works
- **WHEN** demo runs
- **THEN** it works
`;

export async function writeChange(
  repo: string,
  name: string,
  options: ChangeFixtureOptions = {},
): Promise<string> {
  const changeDir = path.join(repo, 'openspec', 'changes', name);
  await mkdir(changeDir, { recursive: true });
  const metadata = options.skipSpecs
    ? 'schema: spec-driven\nskip_specs: true\n'
    : 'schema: spec-driven\n';
  await writeFile(path.join(changeDir, '.openspec.yaml'), metadata, 'utf8');
  await writeFile(
    path.join(changeDir, 'proposal.md'),
    options.proposal ?? DEFAULT_PROPOSAL,
    'utf8',
  );
  await writeFile(
    path.join(changeDir, 'design.md'),
    options.design ?? DEFAULT_DESIGN,
    'utf8',
  );
  await writeFile(path.join(changeDir, 'tasks.md'), options.tasks ?? DEFAULT_TASKS, 'utf8');
  const specs = options.skipSpecs ? (options.specs ?? {}) : (options.specs ?? { demo: DEFAULT_SPEC });
  for (const [capability, content] of Object.entries(specs)) {
    const specPath = path.join(changeDir, 'specs', capability, 'spec.md');
    await mkdir(path.dirname(specPath), { recursive: true });
    await writeFile(specPath, content, 'utf8');
  }
  return changeDir;
}

export async function writeBaseSpec(
  repo: string,
  capability: string,
  content = DEFAULT_SPEC,
): Promise<void> {
  const file = path.join(repo, 'openspec', 'specs', capability, 'spec.md');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

export async function writeFakeOpenSpecConfig(
  repo: string,
  config: Record<string, unknown>,
): Promise<void> {
  const file = path.join(repo, 'openspec', '.fake-openspec.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

export async function waitFor(
  condition: () => Promise<boolean> | boolean,
  options: WaitOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const intervalMs = options.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Condition not met within ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export function workspaceRow(repo: string, options: {
  id?: string;
  hostId?: string | null;
  kind?: 'worktree' | 'folder';
} = {}) {
  return {
    id: options.id ?? 'identity:wt1:local:repo',
    kind: options.kind ?? 'worktree',
    name: 'repo',
    project: 'repo',
    projectId: 'project-1',
    path: repo,
    branch: 'main',
    hostId: options.hostId === undefined ? 'local' : options.hostId,
  };
}

export function workspaceContext(id: string, repo: string) {
  return {
    workspaceId: id,
    branch: 'main',
    displayName: path.basename(repo),
    terminals: [],
  };
}
