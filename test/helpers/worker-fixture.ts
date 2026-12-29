import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mockHost } from 'orca/testing';
import { computePlan } from '../../src/core/plan.ts';
import { run } from '../../src/core/process.ts';
import { makeTempDir, removeDir } from './temp.ts';
import {
  installFakeOpenspecDynamic,
  installFakeOrca,
  workspaceContext,
  workspaceRow,
  writeBaseSpec,
  writeChange,
} from './orca.ts';
import type { ChangeFixtureOptions } from './orca.ts';

export interface WorkerFixture {
  root: string;
  repo: string;
  bin: string;
  tempDir: string;
  workspaceId: string;
  fakeOrca: string;
  fakeOpenspec: string;
  env: Record<string, string>;
  host(options?: {
    settings?: Record<string, string>;
    overrides?: Record<string, unknown>;
    storage?: Record<string, unknown>;
  }): ReturnType<typeof mockHost>;
  respondAgents(agents: Array<Record<string, unknown>>): void;
}

export async function githubGit(repo: string, args: readonly string[]): Promise<string> {
  const result = await run('git', ['-C', repo, ...args], {
    cwd: repo,
    timeoutMs: 30_000,
    maxOutputBytes: 10 * 1024 * 1024,
  });
  assert.equal(result.failure, null, result.error ?? 'git failed');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return result.stdout;
}

export async function initTestRepo(repo: string): Promise<void> {
  await mkdir(repo, { recursive: true });
  await githubGit(repo, ['init', '-q']);
  await githubGit(repo, ['config', 'commit.gpgsign', 'false']);
  await githubGit(repo, ['config', 'user.email', 'test@example.invalid']);
  await githubGit(repo, ['config', 'user.name', 'Test']);
}

export async function commitAll(repo: string, message: string): Promise<string> {
  await githubGit(repo, ['add', '-A']);
  await githubGit(repo, ['commit', '-q', '-m', message]);
  return (await githubGit(repo, ['rev-parse', 'HEAD'])).trim();
}

export interface WorkerFixtureOptions {
  change?: string | null;
  changeOptions?: ChangeFixtureOptions;
  specs?: Record<string, string>;
  baseSpecs?: string[];
  code?: boolean;
  commit?: boolean;
}

export async function setupWorkerFixture(
  t: { after: (fn: () => Promise<void>) => void },
  options: WorkerFixtureOptions = {},
): Promise<WorkerFixture> {
  const root = await makeTempDir('orca-openspec-egm-worker-');
  t.after(() => removeDir(root));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  const tempDir = path.join(root, 'tmp');
  await mkdir(bin, { recursive: true });
  await mkdir(tempDir, { recursive: true });
  await initTestRepo(repo);
  await mkdir(path.join(repo, 'openspec', 'changes'), { recursive: true });
  await mkdir(path.join(repo, 'openspec', 'specs'), { recursive: true });
  if (options.code !== false) {
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
  }
  for (const capability of options.baseSpecs ?? ['demo']) {
    await writeBaseSpec(
      repo,
      capability,
      '# Spec\n\n## Requirements\n\n### Requirement: Existing\nThe system SHALL exist.\n',
    );
  }
  if (options.change !== null) {
    await writeChange(repo, options.change ?? 'demo', options.changeOptions ?? {});
  }
  if (options.commit === true) {
    await commitAll(repo, 'initial');
  }
  const fakeOpenspec = await installFakeOpenspecDynamic(bin);
  const fakeOrca = await installFakeOrca(bin);
  const workspaceId = 'identity:wt1:local:repo';
  const rows = [workspaceRow(repo, { id: workspaceId })];
  let agentsList: Array<Record<string, unknown>> = [];
  const host = (hostOptions: {
    settings?: Record<string, string>;
    overrides?: Record<string, unknown>;
    storage?: Record<string, unknown>;
  } = {}) => {
    const base = mockHost({
      settings: { openspecPath: fakeOpenspec, ...(hostOptions.settings ?? {}) },
      ...(hostOptions.storage !== undefined
        ? { storage: hostOptions.storage as never }
        : {}),
      results: {
        'workspace.readContext': workspaceContext(workspaceId, repo),
        'workspace.list': { workspaces: rows, truncated: false },
        'agents.list': () => ({ agents: agentsList }),
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true },
        'terminal.create': { terminalId: 'terminal-init' },
        'editor.open': { opened: true },
        'terminal.focus': { focused: true },
        'terminal.sendText': { accepted: true },
        ...(hostOptions.overrides ?? {}),
      },
    });
    return base;
  };
  return {
    root,
    repo,
    bin,
    tempDir,
    workspaceId,
    fakeOrca,
    fakeOpenspec,
    env: {
      ORCA_CLI_COMMAND: fakeOrca,
      FAKE_ORCA_LOG: path.join(root, 'orca.log'),
      FAKE_CLI_LOG: path.join(root, 'openspec.log'),
      TMPDIR: tempDir,
    },
    host,
    respondAgents(agents) {
      agentsList = agents;
    },
  };
}

export function planHashOf(root: string, change: string): string {
  return computePlan(path.join(root, 'openspec', 'changes', change)).planHash;
}

export async function readOrcaLog(file: string): Promise<Array<Record<string, unknown>>> {
  try {
    const text = await readFile(file, 'utf8');
    return text
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}
