import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mountWorker } from 'orca/testing';
import * as workerModule from '../../src/worker.ts';
import { Store } from '../../src/core/store.ts';
import { makeTempDir, removeDir, withEnv } from '../helpers/temp.ts';
import {
  installFakeReviewer,
  readReviewerLog,
} from '../helpers/fake-reviewer.ts';
import type { FakeReviewerConfig } from '../helpers/fake-reviewer.ts';
import {
  commitAll,
  initTestRepo,
  planHashOf,
  setupWorkerFixture,
} from '../helpers/worker-fixture.ts';
import type { WorkerFixture } from '../helpers/worker-fixture.ts';
import { waitFor, workspaceContext, workspaceRow } from '../helpers/orca.ts';
import { isRequestFailure } from '../../src/protocol.ts';
import type {
  DriftCapabilityView,
  DriftChangeView,
  RequestFailure,
} from '../../src/protocol.ts';

const SPEC_DEMO = '# Spec\n\n## Requirements\n\n### Requirement: Existing\nThe system SHALL exist.\n';

function isCapabilityView(value: unknown): value is DriftCapabilityView {
  return (
    value !== null &&
    typeof value === 'object' &&
    !isRequestFailure(value) &&
    (value as { kind?: unknown }).kind === 'capability'
  );
}

function isChangeView(value: unknown): value is DriftChangeView {
  return (
    value !== null &&
    typeof value === 'object' &&
    !isRequestFailure(value) &&
    (value as { kind?: unknown }).kind === 'change'
  );
}

function errorOf(value: unknown): RequestFailure {
  assert.ok(isRequestFailure(value));
  return value;
}

async function withWorker<T>(
  fixture: WorkerFixture,
  hostOptions: Parameters<WorkerFixture['host']>[0],
  fn: (worker: Awaited<ReturnType<typeof mountWorker>>, host: ReturnType<WorkerFixture['host']>) => Promise<T>,
): Promise<T> {
  return await withEnv(fixture.env, async () => {
    const host = fixture.host(hostOptions);
    const worker = await mountWorker(workerModule, { host });
    try {
      return await fn(worker, host);
    } finally {
      await worker.deactivate();
    }
  });
}

async function setupClaude(
  fixture: WorkerFixture,
  config: FakeReviewerConfig,
): Promise<{ logPath: string; targetPath: string }> {
  const logPath = path.join(
    fixture.root,
    `reviewer-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`,
  );
  const handle = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
    ...config,
  });
  return { logPath, targetPath: handle.targetPath };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function pidsFromFile(file: string): Promise<number[]> {
  const text = await readFile(file, 'utf8');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => Number.parseInt(line, 10))
    .filter((value) => Number.isInteger(value) && value > 0);
}

async function waitForPidFiles(dir: string, prefix: string, count = 1): Promise<string[]> {
  await waitFor(
    async () => {
      try {
        const names = await readdir(dir);
        return names.filter((name) => name.startsWith(prefix) && name.endsWith('.txt')).length >= count;
      } catch {
        return false;
      }
    },
    { timeoutMs: 8000, intervalMs: 25 },
  );
  const names = await readdir(dir);
  return names
    .filter((name) => name.startsWith(prefix) && name.endsWith('.txt'))
    .map((name) => path.join(dir, name));
}

test('drift.start compares chosen capabilities, uses a per-run Compare profile, sends one final notification in the stored language and reports results', async (t) => {
  const fixture = await setupWorkerFixture(t, {
    change: null,
    baseSpecs: ['alpha', 'beta', 'gamma'],
    commit: true,
  });
  const { logPath, targetPath } = await setupClaude(fixture, {
    drift: {
      capabilities: {
        alpha: {
          differences: [
            {
              requirement: 'Value is exported',
              kind: 'deviation',
              priority: 'high',
              specSays: 'The module exports the value 1.',
              codeDoes: 'It exports a different value.',
              file: 'src/app.ts',
              quote: 'export const value = 1;',
              action: 'code',
            },
          ],
        },
        beta: { delayMs: 600, differences: [] },
      },
    },
  });
  await withWorker(
    fixture,
    { settings: { claudePath: targetPath }, storage: { locale: 'es' } },
    async (worker, host) => {
      await worker.request('project.get', { workspaceId: fixture.workspaceId });
      const missing = await worker.request('drift.get', {
        workspaceId: fixture.workspaceId,
        capability: 'gamma',
      });
      assert.equal(missing, null);

      const startedAt = Date.now();
      const started = await worker.request('drift.start', {
        workspaceId: fixture.workspaceId,
        capabilities: ['alpha', 'beta'],
        profile: { agent: 'claude', model: 'opus', effort: 'high' },
      });
      assert.deepEqual(started, { ok: true });
      assert.ok(Date.now() - startedAt < 1500);
      await waitFor(
        async () => {
          const entries = await readReviewerLog(logPath);
          return entries.some(
            (entry) => entry.phase === 'start' && entry.mode === 'drift' && entry.capability === 'beta',
          );
        },
        { timeoutMs: 5000, intervalMs: 25 },
      );
      assert.equal(
        (await readReviewerLog(logPath)).some(
          (entry) => entry.phase === 'end' && entry.mode === 'drift' && entry.capability === 'beta',
        ),
        false,
      );
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const repeated = await worker.request('drift.start', {
          workspaceId: fixture.workspaceId,
          capabilities: ['beta'],
        });
        assert.ok('error' in repeated);
        if ('error' in repeated) assert.equal(repeated.error.reason, 'comparison_running');
      }
      await waitFor(
        async () => host.callsOf('notifications.show').length === 1,
        { timeoutMs: 8000, intervalMs: 25 },
      );
      const notifications = host.callsOf('notifications.show') as Array<{
        title: string;
        body: string;
      }>;
      assert.equal(notifications[0]?.title, 'Comparación terminada: alpha, beta');
      assert.equal(notifications[0]?.body, '1 diferencia');

      const alphaRaw = await worker.request('drift.get', {
        workspaceId: fixture.workspaceId,
        capability: 'alpha',
      });
      assert.ok(isCapabilityView(alphaRaw));
      if (isCapabilityView(alphaRaw)) {
        assert.equal(alphaRaw.capability, 'alpha');
        assert.equal(alphaRaw.status, 'differences');
        assert.equal(alphaRaw.cli, 'claude');
        assert.equal(alphaRaw.model, 'opus');
        assert.equal(alphaRaw.effort, 'high');
        assert.equal(alphaRaw.outdated, false);
        assert.equal(alphaRaw.differences.length, 1);
        assert.equal(alphaRaw.differences[0]?.verified, true);
      }
      const betaRaw = await worker.request('drift.get', {
        workspaceId: fixture.workspaceId,
        capability: 'beta',
      });
      assert.ok(isCapabilityView(betaRaw));
      if (isCapabilityView(betaRaw)) {
        assert.equal(betaRaw.status, 'match');
        assert.equal(betaRaw.differences.length, 0);
        assert.equal(betaRaw.outdated, false);
      }
      const project = await worker.request('project.get', { workspaceId: fixture.workspaceId });
      assert.ok(!('error' in project));
      if (!('error' in project)) {
        assert.equal(project.profiles.saved.drift, undefined);
        const summaryAlpha = project.capabilities.find((item) => item.name === 'alpha');
        assert.equal(summaryAlpha?.comparison?.status, 'differences');
        assert.equal(summaryAlpha?.comparison?.differenceCount, 1);
        assert.equal(summaryAlpha?.comparison?.outdated, false);
        const summaryBeta = project.capabilities.find((item) => item.name === 'beta');
        assert.equal(summaryBeta?.comparison?.status, 'match');
        assert.equal(summaryBeta?.comparison?.outdated, false);
        const summaryGamma = project.capabilities.find((item) => item.name === 'gamma');
        assert.equal(summaryGamma?.comparison, null);
      }
      const entries = await readReviewerLog(logPath);
      const driftStarts = entries.filter((entry) => entry.phase === 'start' && entry.mode === 'drift');
      assert.equal(driftStarts.length, 2);
      for (const entry of driftStarts) {
        assert.ok(entry.stdin?.includes('SpecMode: current'));
        assert.ok((entry.args ?? []).includes('--model'));
        assert.ok((entry.args ?? []).includes('opus'));
        assert.ok((entry.args ?? []).includes('high'));
      }

      // The spec changed without a commit: outdated is computed from the spec hash.
      await writeFile(
        path.join(fixture.repo, 'openspec', 'specs', 'alpha', 'spec.md'),
        '# Spec\n\n## Requirements\n\n### Requirement: Existing\nThe system SHALL change.\n',
        'utf8',
      );
      const afterSpec = await worker.request('drift.get', {
        workspaceId: fixture.workspaceId,
        capability: 'alpha',
      });
      assert.ok(isCapabilityView(afterSpec));
      if (isCapabilityView(afterSpec)) assert.equal(afterSpec.outdated, true);
      const projectAfterSpec = await worker.request('project.get', {
        workspaceId: fixture.workspaceId,
      });
      assert.ok(!('error' in projectAfterSpec));
      if (!('error' in projectAfterSpec)) {
        assert.equal(
          projectAfterSpec.capabilities.find((item) => item.name === 'alpha')?.comparison?.outdated,
          true,
        );
        assert.equal(
          projectAfterSpec.capabilities.find((item) => item.name === 'beta')?.comparison?.outdated,
          false,
        );
      }

      // Restore the spec and compare again with the default Compare profile (sonnet).
      await writeFile(
        path.join(fixture.repo, 'openspec', 'specs', 'alpha', 'spec.md'),
        SPEC_DEMO,
        'utf8',
      );
      const second = await worker.request('drift.start', {
        workspaceId: fixture.workspaceId,
        capabilities: ['alpha'],
      });
      assert.deepEqual(second, { ok: true });
      await waitFor(
        async () => host.callsOf('notifications.show').length === 2,
        { timeoutMs: 8000, intervalMs: 25 },
      );
      const fresh = await worker.request('drift.get', {
        workspaceId: fixture.workspaceId,
        capability: 'alpha',
      });
      assert.ok(isCapabilityView(fresh));
      if (isCapabilityView(fresh)) {
        assert.equal(fresh.outdated, false);
        assert.equal(fresh.model, 'sonnet');
      }

      // An uncommitted code edit changes the worktree hash.
      await writeFile(
        path.join(fixture.repo, 'src', 'app.ts'),
        'export const value = 1;\n// edited\n',
        'utf8',
      );
      const afterEdit = await worker.request('drift.get', {
        workspaceId: fixture.workspaceId,
        capability: 'alpha',
      });
      assert.ok(isCapabilityView(afterEdit));
      if (isCapabilityView(afterEdit)) assert.equal(afterEdit.outdated, true);

      // A later commit also makes it outdated; this must show in drift.get and project.get.
      await commitAll(fixture.repo, 'second commit');
      const afterCommit = await worker.request('drift.get', {
        workspaceId: fixture.workspaceId,
        capability: 'alpha',
      });
      assert.ok(isCapabilityView(afterCommit));
      if (isCapabilityView(afterCommit)) {
        assert.equal(afterCommit.outdated, true);
        assert.equal(afterCommit.status, 'differences');
      }
      const projectAfterCommit = await worker.request('project.get', {
        workspaceId: fixture.workspaceId,
      });
      assert.ok(!('error' in projectAfterCommit));
      if (!('error' in projectAfterCommit)) {
        const summary = projectAfterCommit.capabilities.find((item) => item.name === 'alpha');
        assert.equal(summary?.comparison?.outdated, true);
        assert.equal(summary?.comparison?.differenceCount, 1);
      }
    },
  );
});

test('drift.start for a change compares the change delta specs, does not block archiving and change.get reports outdated', async (t) => {
  const fixture = await setupWorkerFixture(t, { change: 'demo', commit: true });
  await writeFile(
    path.join(fixture.repo, 'openspec', 'changes', 'demo', 'tasks.md'),
    '# Tasks\n\n## 1. Work\n\n- [x] 1.1 Do the work.\n',
    'utf8',
  );
  const store = await Store.open(fixture.repo);
  const planHash = planHashOf(fixture.repo, 'demo');
  await store.writeApproval('demo', {
    version: 1,
    planHash,
    fileHashes: {},
    reviewMode: 'full',
    roundId: 'round-1',
    at: new Date().toISOString(),
  });
  const { logPath, targetPath } = await setupClaude(fixture, {
    drift: {
      capabilities: {
        demo: {
          differences: [
            {
              requirement: 'Demo',
              kind: 'deviation',
              priority: 'medium',
              specSays: 'The system SHALL demonstrate behavior.',
              codeDoes: 'The code exports a value.',
              file: 'src/app.ts',
              quote: 'export const value = 1;',
              action: 'code',
            },
          ],
        },
      },
    },
  });
  await withWorker(fixture, { settings: { claudePath: targetPath } }, async (worker, host) => {
    const before = await worker.request('change.get', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
    });
    assert.ok(!('error' in before));
    if (!('error' in before)) {
      assert.equal(before.summary.stage, 'ready_to_archive');
    }
    const started = await worker.request('drift.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      profile: { agent: 'claude', model: 'opus', effort: 'high' },
    });
    assert.deepEqual(started, { ok: true });
    await waitFor(
      async () => host.callsOf('notifications.show').length === 1,
      { timeoutMs: 8000, intervalMs: 25 },
    );
    const notification = host.callsOf('notifications.show')[0] as {
      title: string;
      body: string;
    };
    assert.equal(notification.title, 'Comparison finished: demo');
    assert.equal(notification.body, '1 difference');

    const entries = await readReviewerLog(logPath);
    const drift = entries.find((entry) => entry.phase === 'start' && entry.mode === 'drift');
    assert.ok(drift);
    assert.ok(drift?.stdin?.includes('SpecMode: change-delta'));
    assert.ok(drift?.stdin?.includes('DeltaGuidance:'));
    assert.ok((drift?.args ?? []).includes('--model'));
    assert.ok((drift?.args ?? []).includes('opus'));

    const result = await worker.request('drift.get', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
    });
    assert.ok(isChangeView(result));
    if (isChangeView(result)) {
      assert.equal(result.change, 'demo');
      assert.equal(result.outdated, false);
      assert.ok(result.at);
      assert.equal(result.capabilities.demo?.status, 'differences');
      assert.equal(result.capabilities.demo?.model, 'opus');
      assert.equal(result.capabilities.demo?.outdated, false);
      assert.equal(result.capabilities.demo?.differences[0]?.verified, true);
    }
    const detail = await worker.request('change.get', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
    });
    assert.ok(!('error' in detail));
    if (!('error' in detail)) {
      assert.equal(detail.summary.stage, 'ready_to_archive');
      assert.ok(detail.approval);
      assert.equal(detail.drift?.outdated, false);
      assert.equal(detail.drift?.capabilities.demo?.status, 'differences');
    }
    const profiles = await worker.request('project.get', { workspaceId: fixture.workspaceId });
    assert.ok(!('error' in profiles));
    if (!('error' in profiles)) {
      assert.equal(profiles.profiles.saved.drift, undefined);
    }

    await writeFile(
      path.join(fixture.repo, 'src', 'other.ts'),
      'export const other = 2;\n',
      'utf8',
    );
    await commitAll(fixture.repo, 'later commit');
    const afterCommit = await worker.request('drift.get', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
    });
    assert.ok(isChangeView(afterCommit));
    if (isChangeView(afterCommit)) assert.equal(afterCommit.outdated, true);
    const detailAfter = await worker.request('change.get', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
    });
    assert.ok(!('error' in detailAfter));
    if (!('error' in detailAfter)) {
      assert.equal(detailAfter.drift?.outdated, true);
      assert.equal(detailAfter.summary.stage, 'ready_to_archive');
      assert.ok(detailAfter.approval);
    }
  });
});

test('failed comparisons are never reported as matches, and invalid targets or profiles are refused', async (t) => {
  const fixture = await setupWorkerFixture(t, {
    change: null,
    baseSpecs: ['demo', 'other'],
  });
  const { logPath, targetPath } = await setupClaude(fixture, {
    drift: {
      capabilities: {
        demo: { mode: 'invalid' },
        other: { differences: [] },
      },
    },
  });
  await withWorker(fixture, { settings: { claudePath: targetPath } }, async (worker, host) => {
    await worker.request('project.get', { workspaceId: fixture.workspaceId });
    const empty = await worker.request('drift.start', {
      workspaceId: fixture.workspaceId,
      capabilities: [],
    });
    assert.ok('error' in empty);
    if ('error' in empty) assert.equal(empty.error.reason, 'no_capabilities');

    const both = await worker.request('drift.start', {
      workspaceId: fixture.workspaceId,
      capabilities: ['demo'],
      change: 'demo',
    });
    assert.ok('error' in both);
    if ('error' in both) assert.equal(both.error.reason, 'invalid_params');

    const codex = await worker.request('drift.start', {
      workspaceId: fixture.workspaceId,
      capabilities: ['demo'],
      profile: { agent: 'codex', model: 'gpt-6-luna', effort: '' },
    });
    assert.ok('error' in codex);
    if ('error' in codex) assert.equal(codex.error.reason, 'cli_not_supported');

    const missingChange = await worker.request('drift.start', {
      workspaceId: fixture.workspaceId,
      change: 'no-such-change',
    });
    assert.ok('error' in missingChange);
    if ('error' in missingChange) assert.equal(missingChange.error.reason, 'change_not_found');

    const started = await worker.request('drift.start', {
      workspaceId: fixture.workspaceId,
      capabilities: ['demo', 'other'],
    });
    assert.deepEqual(started, { ok: true });
    await waitFor(
      async () => {
        const result = await worker.request('drift.get', {
          workspaceId: fixture.workspaceId,
          capability: 'demo',
        });
        return isCapabilityView(result) && result.status === 'failed';
      },
      { timeoutMs: 8000, intervalMs: 25 },
    );
    const failed = await worker.request('drift.get', {
      workspaceId: fixture.workspaceId,
      capability: 'demo',
    });
    assert.ok(isCapabilityView(failed));
    if (isCapabilityView(failed)) {
      assert.equal(failed.status, 'failed');
      assert.notEqual(failed.status, 'match');
      assert.equal(failed.differences.length, 0);
      assert.match(failed.error ?? '', /invalid_response/);
    }
    const other = await worker.request('drift.get', {
      workspaceId: fixture.workspaceId,
      capability: 'other',
    });
    assert.ok(isCapabilityView(other));
    if (isCapabilityView(other)) assert.equal(other.status, 'match');
    await waitFor(
      async () => host.callsOf('notifications.show').length === 1,
      { timeoutMs: 5000, intervalMs: 25 },
    );
    const attempts = (await readReviewerLog(logPath)).filter(
      (entry) =>
        entry.phase === 'start' && entry.mode === 'drift' && entry.capability === 'demo',
    );
    assert.equal(attempts.length, 2);
  });
});

test('deactivate cancels comparisons within a bounded time leaving no processes or copies', async (t) => {
  const fixture = await setupWorkerFixture(t, { change: null, baseSpecs: ['demo'] });
  const pidsDir = path.join(fixture.root, 'pids');
  await mkdir(pidsDir, { recursive: true });
  const { targetPath } = await setupClaude(fixture, {
    drift: {
      capabilities: {
        demo: {
          delayMs: 600_000,
          spawnChildPrefix: path.join(pidsDir, 'drift'),
          differences: [],
        },
      },
    },
  });
  await withEnv(fixture.env, async () => {
    const host = fixture.host({ settings: { claudePath: targetPath } });
    const worker = await mountWorker(workerModule, { host });
    try {
      await worker.request('project.get', { workspaceId: fixture.workspaceId });
      const started = await worker.request('drift.start', {
        workspaceId: fixture.workspaceId,
        capabilities: ['demo'],
      });
      assert.deepEqual(started, { ok: true });
      const pidFiles = await waitForPidFiles(pidsDir, 'drift');
      const pids = (await Promise.all(pidFiles.map(pidsFromFile))).flat();
      assert.ok(pids.every(isAlive));
      const began = Date.now();
      await worker.deactivate();
      const elapsed = Date.now() - began;
      assert.ok(elapsed < 2500, `deactivate took ${elapsed} ms`);
      for (const pid of pids) {
        await waitFor(async () => !isAlive(pid), { timeoutMs: 5000, intervalMs: 25 });
      }
      const store = await Store.open(fixture.repo);
      await waitFor(
        async () => {
          const record = await store.readCapabilityDrift('demo');
          return record.value?.status === 'failed';
        },
        { timeoutMs: 3000, intervalMs: 25 },
      );
      assert.deepEqual(await readdir(fixture.tempDir), []);
      assert.equal(host.callsOf('notifications.show').length, 0);
    } finally {
      await worker.deactivate();
    }
  });
});

test('a comparison keeps running for its repository across a workspace switch without leaking results', async (t) => {
  const fixture = await setupWorkerFixture(t, { change: null, baseSpecs: ['demo'] });
  const { targetPath } = await setupClaude(fixture, {
    drift: {
      capabilities: {
        demo: { delayMs: 800, differences: [] },
      },
    },
  });
  const root2 = await makeRepo(t);
  const repo2 = path.join(root2, 'repo2');
  const ws2 = 'identity:wt2:local:repo2';
  await withEnv(fixture.env, async () => {
    const host = fixture.host({ settings: { claudePath: targetPath } });
    host.respond('workspace.list', {
      workspaces: [
        workspaceRow(fixture.repo, { id: fixture.workspaceId }),
        workspaceRow(repo2, { id: ws2 }),
      ],
      truncated: false,
    });
    const worker = await mountWorker(workerModule, { host });
    try {
      await worker.request('project.get', { workspaceId: fixture.workspaceId });
      const started = await worker.request('drift.start', {
        workspaceId: fixture.workspaceId,
        capabilities: ['demo'],
      });
      assert.deepEqual(started, { ok: true });
      host.respond('workspace.readContext', workspaceContext(ws2, repo2));
      await worker.emit('workspace.changed', { context: workspaceContext(ws2, repo2) });
      const postsBefore = worker.posts.length;
      const projectB = await worker.request('project.get', { workspaceId: ws2 });
      assert.ok(!('error' in projectB));
      if (!('error' in projectB)) {
        assert.deepEqual(projectB.capabilities.map((item) => item.name), ['other']);
        assert.equal(projectB.capabilities[0]?.comparison, null);
      }
      const stale = await worker.request('drift.get', {
        workspaceId: fixture.workspaceId,
        capability: 'demo',
      });
      assert.equal(errorOf(stale).error.reason, 'workspace_changed');
      const store = await Store.open(fixture.repo);
      await waitFor(
        async () => {
          const record = await store.readCapabilityDrift('demo');
          return record.value?.status === 'match';
        },
        { timeoutMs: 8000, intervalMs: 50 },
      );
      const leaked = worker.posts.slice(postsBefore).filter(
        (post) =>
          post.event === 'project.changed' &&
          ((post.payload as { capabilities?: string[] })?.capabilities ?? []).includes('demo'),
      );
      assert.deepEqual(leaked, []);
      host.respond('workspace.readContext', workspaceContext(fixture.workspaceId, fixture.repo));
      await worker.emit('workspace.changed', {
        context: workspaceContext(fixture.workspaceId, fixture.repo),
      });
      const result = await worker.request('drift.get', {
        workspaceId: fixture.workspaceId,
        capability: 'demo',
      });
      assert.ok(isCapabilityView(result));
      if (isCapabilityView(result)) assert.equal(result.status, 'match');
    } finally {
      await worker.deactivate();
    }
  });
});

async function makeRepo(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const root2 = await makeTempDir('orca-openspec-egm-compare-ws2-');
  t.after(() => removeDir(root2));
  const repo2 = path.join(root2, 'repo2');
  await initTestRepo(repo2);
  await mkdir(path.join(repo2, 'openspec', 'changes'), { recursive: true });
  await mkdir(path.join(repo2, 'openspec', 'specs', 'other'), { recursive: true });
  await writeFile(
    path.join(repo2, 'openspec', 'specs', 'other', 'spec.md'),
    '# Spec\n\n## Requirements\n\n### Requirement: Existing\nThe system SHALL exist.\n',
    'utf8',
  );
  await commitAll(repo2, 'other initial');
  return root2;
}
