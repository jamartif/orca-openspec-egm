import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mockHost, mountWorker } from 'orca/testing';
import * as workerModule from '../../src/worker.ts';
import { findExecutable } from '../../src/core/openspec.ts';
import { run } from '../../src/core/process.ts';
import { makeTempDir, removeDir } from '../helpers/temp.ts';
import {
  initGitRepo,
  waitFor,
  workspaceContext,
  workspaceRow,
  writeChange,
} from '../helpers/orca.ts';

test('measurement: with 20 active changes one edit is reflected within 5 seconds using real OpenSpec', { timeout: 120_000 }, async (t) => {
  const root = await makeTempDir('orca-openspec-egm-measure-');
  t.after(() => removeDir(root));
  const repo = path.join(root, 'repo');
  await mkdir(repo, { recursive: true });
  await initGitRepo(repo);
  const configured = process.env.OPENSPEC_BIN?.trim() ?? '';
  const found = await findExecutable('openspec', {
    configuredPath: configured.length > 0 ? path.resolve(configured) : undefined,
    repoRoot: repo,
  });
  if (!found.ok) {
    if (process.env.CI) throw new Error(`OpenSpec CLI required in CI: ${found.error.message}`);
    t.skip(`OpenSpec CLI not found, skipping measurement: ${found.error.message}`);
    return;
  }
  const executable = found.value.path;
  const init = await run(
    executable,
    ['init', '--tools', 'none', '--no-animation', '--language', 'English', '.'],
    { cwd: repo, timeoutMs: 30_000, maxOutputBytes: 10 * 1024 * 1024 },
  );
  assert.equal(init.failure, null, init.error);
  assert.equal(init.code, 0, init.stderr || init.stdout);
  await mkdir(path.join(repo, 'openspec', 'changes'), { recursive: true });
  for (let index = 0; index < 20; index += 1) {
    await writeChange(repo, `change-${String(index).padStart(2, '0')}`);
  }
  const workspaceId = 'identity:wt1:local:measure';
  const row = workspaceRow(repo, { id: workspaceId });
  const host = mockHost({
    settings: { openspecPath: executable },
    results: {
      'workspace.readContext': workspaceContext(workspaceId, repo),
      'workspace.list': { workspaces: [row], truncated: false },
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true },
    },
  });
  const worker = await mountWorker(workerModule, { host });
  try {
    const started = performance.now();
    const initial = await worker.request('project.get', { workspaceId });
    const initialMs = performance.now() - started;
    assert.ok(!('error' in initial));
    if ('error' in initial) return;
    assert.equal(initial.changes.length, 20);
    t.diagnostic(`initial refresh of 20 changes: ${initialMs.toFixed(0)} ms`);

    const changeDir = path.join(repo, 'openspec', 'changes', 'change-00');
    const editStarted = performance.now();
    await writeFile(
      path.join(changeDir, 'tasks.md'),
      '# Tasks\n\n## 1. Work\n\n- [x] 1.1 Do the work.\n',
      'utf8',
    );
    await waitFor(
      async () => {
        const current = await worker.request('project.get', { workspaceId });
        if ('error' in current) return false;
        const change = current.changes.find((item) => item.name === 'change-00');
        return change !== undefined && change.progress.completed === 1;
      },
      { timeoutMs: 10_000, intervalMs: 20 },
    );
    const reflectedMs = performance.now() - editStarted;
    t.diagnostic(`edit reflected in ${reflectedMs.toFixed(0)} ms`);
    assert.ok(reflectedMs <= 5_000, `edit took ${reflectedMs.toFixed(0)} ms`);
  } finally {
    await worker.deactivate();
  }
});
