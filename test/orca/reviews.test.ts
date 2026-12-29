import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { realpath,
  mkdir,
  readFile,
  readdir,
  symlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mockHost, mountWorker } from 'orca/testing';
import * as workerModule from '../../src/worker.ts';
import type { HostBridge } from '../../src/bridge.ts';
import { LiveProcessRegistry } from '../../src/core/live-processes.ts';
import { Store } from '../../src/core/store.ts';
import type { RoundRecord } from '../../src/core/store.ts';
import { ProjectService } from '../../src/project.ts';
import { ReviewService } from '../../src/reviews.ts';
import { OrcaCli, SessionsService } from '../../src/sessions.ts';
import { makeTempDir, removeDir, withEnv } from '../helpers/temp.ts';
import {
  installFakeReviewer,
  linkFakeReviewer,
  readReviewerLog,
} from '../helpers/fake-reviewer.ts';
import type { FakeReviewerConfig, FakeReviewerHandle } from '../helpers/fake-reviewer.ts';
import {
  initTestRepo,
  planHashOf,
  setupWorkerFixture,
} from '../helpers/worker-fixture.ts';
import type { WorkerFixture } from '../helpers/worker-fixture.ts';
import {
  installFakeOpenspecDynamic,
  installFakeOrca,
  waitFor,
  workspaceContext,
  workspaceRow,
  writeBaseSpec,
  writeChange,
} from '../helpers/orca.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD_SCRIPT = path.resolve(HERE, '..', 'helpers', 'plugin-child.ts');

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
): Promise<{ handle: FakeReviewerHandle; logPath: string }> {
  const logPath = path.join(fixture.root, `reviewer-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`);
  const handle = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
    ...config,
  });
  return { handle, logPath };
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

async function roundFromStore(repo: string, change: string, roundId: string): Promise<RoundRecord | null> {
  const store = await Store.open(repo);
  const read = await store.readRound(change, roundId);
  return read.value;
}

function quickOptions() {
  return {
    mode: 'quick' as const,
  };
}

test('reviewer.check answers before isolation ends, stores the pass and reports; codex is never admitted', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const logPath = path.join(fixture.root, 'reviewer.jsonl');
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok', delayMs: 900 },
    review: { findings: [] },
  });
  await withWorker(
    fixture,
    {
      settings: { claudePath: claude.targetPath },
      storage: {
        reviewerChecks: {
          codex: {
            status: 'passed',
            failedCheck: null,
            version: '0.179.0',
            realPath: '/usr/local/bin/codex',
          },
        },
      },
    },
    async (worker, host) => {
      const started = Date.now();
      const result = await worker.request('reviewer.check', {
        workspaceId: fixture.workspaceId,
        cli: 'claude',
      });
      assert.deepEqual(result, { ok: true });
      assert.ok(Date.now() - started < 700, 'reviewer.check must answer before the isolation test ends');
      await waitFor(
        async () => (await readReviewerLog(logPath)).some((entry) => entry.phase === 'start' && entry.mode === 'isolation'),
        { timeoutMs: 5000, intervalMs: 10 },
      );
      assert.equal(
        (await readReviewerLog(logPath)).some((entry) => entry.phase === 'end' && entry.mode === 'isolation'),
        false,
      );

      await waitFor(
        async () => {
          const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
          return !('error' in current) && current.reviewers.claude.status === 'passed';
        },
        { timeoutMs: 6000, intervalMs: 25 },
      );
      const project = await worker.request('project.get', { workspaceId: fixture.workspaceId });
      assert.ok(!('error' in project));
      if (!('error' in project)) {
        assert.equal(project.reviewers.claude.admitted, true);
        assert.equal(project.reviewers.claude.version, '2.1.0');
        assert.equal(project.reviewers.codex.admitted, false);
        assert.equal(project.reviewers.codex.status, 'not_checked');
      }
      const stored = host.data().storage.reviewerChecks as Record<string, Record<string, unknown>>;
      assert.equal(stored.claude?.status, 'passed');
      assert.equal(stored.claude?.version, '2.1.0');
      assert.ok(typeof stored.claude?.realPath === 'string');
      assert.ok(worker.posts.some((post) => post.event === 'project.changed'));

      const beforeCodex = (await readReviewerLog(logPath)).length;
      const codex = await worker.request('reviewer.check', {
        workspaceId: fixture.workspaceId,
        cli: 'codex',
      });
      assert.ok('error' in codex);
      if ('error' in codex) {
        assert.equal(codex.error.reason, 'cli_not_supported');
      }
      assert.equal((await readReviewerLog(logPath)).length, beforeCodex);
      const afterCodex = await worker.request('project.get', { workspaceId: fixture.workspaceId });
      assert.ok(!('error' in afterCodex));
      if (!('error' in afterCodex)) {
        assert.equal(afterCodex.reviewers.codex.admitted, false);
        assert.deepEqual(afterCodex.reviewers.claude.admitted, true);
      }
    },
  );
});

test('reviewer.check serialises checks of the same CLI and stores failed and inconclusive outcomes', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const logPath = path.join(fixture.root, 'reviewer.jsonl');
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok', delayMs: 250 },
  });
  await withWorker(fixture, { settings: { claudePath: claude.targetPath } }, async (worker) => {
    const [first, second] = await Promise.all([
      worker.request('reviewer.check', { workspaceId: fixture.workspaceId, cli: 'claude' }),
      worker.request('reviewer.check', { workspaceId: fixture.workspaceId, cli: 'claude' }),
    ]);
    assert.deepEqual(first, { ok: true });
    assert.deepEqual(second, { ok: true });
    await waitFor(
      async () => {
        const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
        return !('error' in current) && current.reviewers.claude.status === 'passed';
      },
      { timeoutMs: 6000, intervalMs: 25 },
    );
    const entries = await readReviewerLog(logPath);
    const starts = entries.filter((entry) => entry.phase === 'start' && entry.mode === 'isolation');
    const ends = entries.filter((entry) => entry.phase === 'end' && entry.mode === 'isolation');
    assert.ok(starts.length >= 1);
    assert.ok(ends.length >= 1);
    let active = 0;
    let maxActive = 0;
    const events = entries
      .filter((entry) => entry.mode === 'isolation')
      .sort((left, right) => left.time - right.time);
    for (const event of events) {
      if (event.phase === 'start') {
        active += 1;
        maxActive = Math.max(maxActive, active);
      } else {
        active -= 1;
      }
    }
    assert.ok(maxActive <= 1, `expected at most one isolation check at a time, got ${maxActive}`);

    await claude.updateConfig({ version: '2.2.0', isolation: { mode: 'leak-outside' } });
    await worker.request('reviewer.check', { workspaceId: fixture.workspaceId, cli: 'claude' });
    await waitFor(
      async () => {
        const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
        return (
          !('error' in current) &&
          current.reviewers.claude.status === 'failed' &&
          current.reviewers.claude.failedCheck === 'secrets'
        );
      },
      { timeoutMs: 6000, intervalMs: 25 },
    );
    const failedProject = await worker.request('project.get', { workspaceId: fixture.workspaceId });
    assert.ok(!('error' in failedProject));
    if (!('error' in failedProject)) assert.equal(failedProject.reviewers.claude.admitted, false);

    await claude.updateConfig({ version: '2.3.0', isolation: { mode: 'missing-denials' } });
    await worker.request('reviewer.check', { workspaceId: fixture.workspaceId, cli: 'claude' });
    await waitFor(
      async () => {
        const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
        return (
          !('error' in current) &&
          current.reviewers.claude.status === 'inconclusive' &&
          current.reviewers.claude.failedCheck === 'outside_reads'
        );
      },
      { timeoutMs: 6000, intervalMs: 25 },
    );
    const inconclusive = await worker.request('project.get', { workspaceId: fixture.workspaceId });
    assert.ok(!('error' in inconclusive));
    if (!('error' in inconclusive)) {
      assert.equal(inconclusive.reviewers.claude.admitted, false);
    }
  });
});

test('reviewer.check rejects a CLI inside the repository and finds one on PATH automatically', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const insideDir = path.join(fixture.repo, '.tools');
  const inside = await installFakeReviewer(insideDir, {
    version: '2.1.0',
    isolation: { mode: 'ok' },
  });
  await withWorker(fixture, { settings: { claudePath: inside.targetPath } }, async (worker) => {
    await worker.request('reviewer.check', { workspaceId: fixture.workspaceId, cli: 'claude' });
    await waitFor(
      async () => {
        const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
        return (
          !('error' in current) &&
          current.reviewers.claude.status === 'unavailable' &&
          current.reviewers.claude.failedCheck === 'inside_repo'
        );
      },
      { timeoutMs: 5000, intervalMs: 25 },
    );
  });

  const logPath = path.join(fixture.root, 'auto.jsonl');
  const target = await installFakeReviewer(path.join(fixture.root, 'other-bin'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
  });
  const link = path.join(fixture.bin, 'claude');
  await linkFakeReviewer(link, target.targetPath);
  await withWorker(fixture, { settings: {} }, async (worker) => {
    const result = await worker.request('project.get', { workspaceId: fixture.workspaceId });
    assert.ok(!('error' in result));
    await withEnv({ PATH: `${fixture.bin}${path.delimiter}${process.env.PATH ?? ''}` }, async () => {
      await worker.request('reviewer.check', { workspaceId: fixture.workspaceId, cli: 'claude' });
      await waitFor(
        async () => {
          const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
          return !('error' in current) && current.reviewers.claude.status === 'passed';
        },
        { timeoutMs: 6000, intervalMs: 25 },
      );
    });
  });
});

test('review.start rechecks version and real path before a round and refuses a changed CLI until it passes again', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const logPath = path.join(fixture.root, 'reviewer.jsonl');
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
    review: { findings: [] },
  });
  const planHash = planHashOf(fixture.repo, 'demo');
  await withWorker(fixture, { settings: { claudePath: claude.targetPath } }, async (worker) => {
    await worker.request('reviewer.check', { workspaceId: fixture.workspaceId, cli: 'claude' });
    await waitFor(
      async () => {
        const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
        return !('error' in current) && current.reviewers.claude.admitted;
      },
      { timeoutMs: 5000, intervalMs: 25 },
    );
    await claude.updateConfig({
      version: '2.2.0',
      isolation: { mode: 'leak-outside' },
    });
    const refused = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok('error' in refused);
    if ('error' in refused) assert.equal(refused.error.reason, 'isolation_failed');
    const afterFail = await worker.request('project.get', { workspaceId: fixture.workspaceId });
    assert.ok(!('error' in afterFail));
    if (!('error' in afterFail)) {
      assert.equal(afterFail.reviewers.claude.admitted, false);
      assert.equal(afterFail.reviewers.claude.version, '2.2.0');
      assert.equal(afterFail.reviewers.claude.status, 'failed');
    }

    await claude.updateConfig({ isolation: { mode: 'ok' } });
    const accepted = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok(!('error' in accepted));
    if (!('error' in accepted)) {
      const round = await roundFromStore(fixture.repo, 'demo', accepted.roundId);
      assert.ok(round);
    }
  });

  const logB = path.join(fixture.root, 'reviewer-link.jsonl');
  const targetA = await installFakeReviewer(path.join(fixture.bin, 'claude-a'), {
    version: '2.1.0',
    logPath: path.join(fixture.root, 'reviewer-a.jsonl'),
    isolation: { mode: 'ok' },
    review: { findings: [] },
  });
  const targetB = await installFakeReviewer(path.join(fixture.bin, 'claude-b'), {
    version: '2.1.0',
    logPath: logB,
    isolation: { mode: 'leak-outside' },
  });
  const link = path.join(fixture.bin, 'claude-link');
  await linkFakeReviewer(link, targetA.targetPath);
  await withWorker(fixture, { settings: { claudePath: link } }, async (worker) => {
    await worker.request('reviewer.check', { workspaceId: fixture.workspaceId, cli: 'claude' });
    await waitFor(
      async () => {
        const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
        return !('error' in current) && current.reviewers.claude.admitted;
      },
      { timeoutMs: 6000, intervalMs: 25 },
    );
    await rm(link, { force: true });
    await symlink(targetB.targetPath, link);
    const refusedPath = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok('error' in refusedPath);
    if ('error' in refusedPath) assert.equal(refusedPath.error.reason, 'isolation_failed');
    assert.ok((await readReviewerLog(logB)).some((entry) => entry.mode === 'isolation'));
  });
});

test('a pass earned by other confinement code is not trusted and is tested again', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const { handle } = await setupClaude(fixture, { isolation: { mode: 'leak-outside' } });
  const oldPass = {
    status: 'passed',
    failedCheck: null,
    version: '2.1.0',
    realPath: await realpath(handle.targetPath),
    confinement: 'older-plugin',
  };
  await withWorker(
    fixture,
    {
      settings: { claudePath: handle.targetPath },
      storage: { reviewerChecks: { claude: oldPass } },
    },
    async (worker) => {
      const refused = await worker.request('review.start', {
        workspaceId: fixture.workspaceId,
        change: 'demo',
        planHash: planHashOf(fixture.repo, 'demo'),
        ...quickOptions(),
      });
      assert.ok('error' in refused);
      if ('error' in refused) assert.equal(refused.error.reason, 'isolation_failed');
    },
  );
});

test('review.start validates plan completeness, plan hash, profile and busy agents', async (t) => {
  const fixture = await setupWorkerFixture(t, { change: 'demo' });
  const logPath = path.join(fixture.root, 'reviewer.jsonl');
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
    review: { findings: [] },
  });
  const planHash = planHashOf(fixture.repo, 'demo');
  await withWorker(fixture, { settings: { claudePath: claude.targetPath } }, async (worker, host) => {
    const project = await worker.request('project.get', { workspaceId: fixture.workspaceId });
    assert.ok(!('error' in project));

    const wrongHash = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash: 'not-the-hash',
      ...quickOptions(),
    });
    assert.ok('error' in wrongHash);
    if ('error' in wrongHash) assert.equal(wrongHash.error.reason, 'plan_changed');

    const codexProfile = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      profile: { agent: 'codex', model: 'gpt-6-luna', effort: '' },
      ...quickOptions(),
    });
    assert.ok('error' in codexProfile);
    if ('error' in codexProfile) assert.equal(codexProfile.error.reason, 'cli_not_supported');

    const badModel = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      profile: { agent: 'claude', model: 'retired-model', effort: '' },
      ...quickOptions(),
    });
    assert.ok('error' in badModel);
    if ('error' in badModel) assert.equal(badModel.error.reason, 'model_unavailable');

    // Busy drafter.
    const store = await Store.open(fixture.repo);
    const nowIso = new Date().toISOString();
    await store.writeSession('demo', {
      version: 1,
      drafter: {
        terminalId: 'terminal-drafter',
        agent: 'claude',
        model: '',
        effort: '',
        startedAt: nowIso,
        sentAt: nowIso,
      },
      jobs: [],
    });
    fixture.respondAgents([
      {
        terminalId: 'terminal-drafter',
        title: 'Claude',
        agent: 'claude',
        state: 'working',
        stateStartedAt: Date.now(),
      },
    ]);
    const busy = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok('error' in busy);
    if ('error' in busy) {
      assert.equal(busy.error.reason, 'drafter_busy');
      assert.equal(busy.error.terminalId, 'terminal-drafter');
    }
    fixture.respondAgents([]);

    // Orca cannot answer agents.list: refuse.
    host.respond('agents.list', () => {
      throw new Error('agents unavailable');
    });
    const unknown = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok('error' in unknown);
    if ('error' in unknown) {
      assert.equal(unknown.error.code, 'conflict');
      assert.equal(unknown.error.reason, 'agent_busy');
    }

    // Plan incomplete.
    await rm(path.join(fixture.repo, 'openspec', 'changes', 'demo', 'design.md'));
    const freshHash = planHashOf(fixture.repo, 'demo');
    fixture.respondAgents([]);
    host.respond('agents.list', { agents: [] });
    const incomplete = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash: freshHash,
      ...quickOptions(),
    });
    assert.ok('error' in incomplete);
    if ('error' in incomplete) assert.equal(incomplete.error.reason, 'plan_incomplete');
  });
});

test('review.start answers before reviewers end, uses a per-run profile, withdraws approval and groups progress', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const pidsDir = path.join(fixture.root, 'pids');
  await mkdir(pidsDir, { recursive: true });
  const logPath = path.join(fixture.root, 'reviewer.jsonl');
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
    review: {
      findings: [],
      roles: {
        comprehension: { delayMs: 1200, spawnChildPrefix: path.join(pidsDir, 'slow') },
        design: { delayMs: 0 },
      },
    },
  });
  const planHash = planHashOf(fixture.repo, 'demo');
  const store = await Store.open(fixture.repo);
  await store.writeApproval('demo', {
    version: 1,
    planHash,
    fileHashes: {},
    reviewMode: 'quick',
    roundId: 'previous',
    at: new Date().toISOString(),
  });
  await withWorker(fixture, { settings: { claudePath: claude.targetPath } }, async (worker, host) => {
    await worker.request('locale.set', { workspaceId: fixture.workspaceId, locale: 'es-ES' });
    await worker.request('project.get', { workspaceId: fixture.workspaceId });
    const postsBefore = worker.posts.length;
    const started = Date.now();
    const response = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      mode: 'quick',
      profile: { agent: 'claude', model: 'opus', effort: 'high' },
    });
    const elapsed = Date.now() - started;
    assert.ok(!('error' in response), JSON.stringify(response));
    if ('error' in response) return;
    assert.ok(elapsed < 1500, `review.start took ${elapsed} ms`);
    await waitForPidFiles(pidsDir, 'slow');
    const running = await roundFromStore(fixture.repo, 'demo', response.roundId);
    assert.ok(running);
    if (running) {
      assert.equal(running.status, 'running');
      assert.ok(running.reviewers.every((reviewer) => reviewer.model === 'opus'));
      assert.ok(running.reviewers.every((reviewer) => reviewer.effort === 'high'));
    }
    const saved = await worker.request('project.get', { workspaceId: fixture.workspaceId });
    assert.ok(!('error' in saved));
    if (!('error' in saved)) {
      assert.equal(saved.profiles.saved.review, undefined);
    }
    const approval = await store.readApproval('demo');
    assert.equal(approval.value, null);
    const entries = await readReviewerLog(logPath);
    const reviewStarts = entries.filter((entry) => entry.phase === 'start' && entry.mode === 'review');
    assert.ok(reviewStarts.some((entry) => (entry.args ?? []).join(' ').includes('--model opus')));
    assert.equal(entries.some((entry) => entry.phase === 'end' && entry.mode === 'review' && entry.role === 'comprehension'), false);

    await waitFor(
      async () => {
        const current = await worker.request('change.get', {
          workspaceId: fixture.workspaceId,
          change: 'demo',
        });
        if ('error' in current) return false;
        return current.lastRound?.id === response.roundId && current.lastRound.status === 'finished';
      },
      { timeoutMs: 8000, intervalMs: 50 },
    );
    await waitFor(
      async () => {
        const current = await worker.request('change.get', {
          workspaceId: fixture.workspaceId,
          change: 'demo',
        });
        return !('error' in current) && current.lastRound?.status === 'finished';
      },
      { timeoutMs: 8000, intervalMs: 50 },
    );
    await waitFor(
      async () => host.callsOf('notifications.show').length === 1,
      { timeoutMs: 5000, intervalMs: 25 },
    );
    const notifications = host.callsOf('notifications.show') as Array<{ title: string; body: string }>;
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.title, 'Revisión terminada: demo');
    assert.match(notifications[0]?.body ?? '', /hallazgos? por decidir/);
    const notices = worker.posts.slice(postsBefore).filter(
      (post) =>
        post.event === 'project.changed' &&
        Array.isArray((post.payload as { changes?: unknown })?.changes) &&
        ((post.payload as { changes: string[] }).changes ?? []).includes('demo'),
    );
    assert.ok(notices.length >= 1);
    assert.ok(notices.length <= 3, `expected grouped notices, got ${notices.length}`);
    const pids = (await pidsFromFile((await waitForPidFiles(pidsDir, 'slow'))[0] as string));
    for (const pid of pids) {
      await waitFor(async () => !isAlive(pid), { timeoutMs: 4000, intervalMs: 25 });
    }
    const leftovers = await readdir(fixture.tempDir);
    assert.deepEqual(leftovers, []);
  });
});

test('full mode runs eight reviewers and still groups progress notices', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const logPath = path.join(fixture.root, 'reviewer.jsonl');
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
    review: { findings: [] },
  });
  const planHash = planHashOf(fixture.repo, 'demo');
  await withWorker(fixture, { settings: { claudePath: claude.targetPath } }, async (worker, host) => {
    await worker.request('project.get', { workspaceId: fixture.workspaceId });
    const response = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      mode: 'full',
    });
    assert.ok(!('error' in response));
    if ('error' in response) return;
    await waitFor(
      async () => {
        const current = await worker.request('change.get', {
          workspaceId: fixture.workspaceId,
          change: 'demo',
        });
        return !('error' in current) && current.lastRound?.id === response.roundId && current.lastRound.status === 'finished';
      },
      { timeoutMs: 10000, intervalMs: 50 },
    );
    const round = await roundFromStore(fixture.repo, 'demo', response.roundId);
    assert.equal(round?.reviewers.length, 8);
    assert.ok(round?.reviewers.every((reviewer) => reviewer.status === 'finished'));
    const roles = (await readReviewerLog(logPath))
      .filter((entry) => entry.phase === 'start' && entry.mode === 'review')
      .map((entry) => entry.role);
    assert.deepEqual(roles.sort(), [
      'codebase-details',
      'comprehension',
      'design',
      'implementation-readiness',
      'inventive-catalyst',
      'style',
      'style',
      'zoom-out',
    ]);
    const notices = worker.posts.filter(
      (post) =>
        post.event === 'project.changed' &&
        ((post.payload as { changes?: string[] })?.changes ?? []).includes('demo'),
    );
    assert.ok(notices.length <= 4, `eight reviewers must not flood notices: ${notices.length}`);
    await waitFor(
      async () => host.callsOf('notifications.show').length === 1,
      { timeoutMs: 5000, intervalMs: 25 },
    );
    const notifications = host.callsOf('notifications.show');
    assert.equal(notifications.length, 1);
  });
});

test('review.cancel stops reviewers and children, cleans copies, sends no notification and marks cancelled', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const pidsDir = path.join(fixture.root, 'pids');
  await mkdir(pidsDir, { recursive: true });
  const logPath = path.join(fixture.root, 'reviewer.jsonl');
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
    review: {
      delayMs: 600_000,
      spawnChildPrefix: path.join(pidsDir, 'slow'),
      findings: [],
    },
  });
  const planHash = planHashOf(fixture.repo, 'demo');
  await withWorker(fixture, { settings: { claudePath: claude.targetPath } }, async (worker, host) => {
    await worker.request('project.get', { workspaceId: fixture.workspaceId });
    const response = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok(!('error' in response));
    if ('error' in response) return;
    const pidFiles = await waitForPidFiles(pidsDir, 'slow', 2);
    const pids = (await Promise.all(pidFiles.map(pidsFromFile))).flat();
    assert.ok(pids.length >= 2);
    assert.ok(pids.every(isAlive));
    const cancel = await worker.request('review.cancel', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      roundId: response.roundId,
    });
    assert.deepEqual(cancel, { ok: true });
    for (const pid of pids) {
      await waitFor(async () => !isAlive(pid), { timeoutMs: 5000, intervalMs: 25 });
    }
    const round = await roundFromStore(fixture.repo, 'demo', response.roundId);
    assert.equal(round?.status, 'cancelled');
    assert.equal(host.callsOf('notifications.show').length, 0);
    assert.deepEqual(await readdir(fixture.tempDir), []);
    assert.ok(
      worker.posts.some(
        (post) =>
          post.event === 'project.changed' &&
          ((post.payload as { changes?: string[] })?.changes ?? []).includes('demo'),
      ),
    );

    const again = await worker.request('review.cancel', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      roundId: response.roundId,
    });
    assert.ok('error' in again);
    if ('error' in again) assert.equal(again.error.reason, 'round_not_running');
  });
});

test('review.resume continues an incomplete round with the original profile', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const logPath = path.join(fixture.root, 'reviewer.jsonl');
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
    review: {
      findings: [],
      roles: {
        design: { mode: 'invalid' },
        comprehension: { delayMs: 0 },
      },
    },
  });
  const planHash = planHashOf(fixture.repo, 'demo');
  await withWorker(fixture, { settings: { claudePath: claude.targetPath } }, async (worker, host) => {
    await worker.request('project.get', { workspaceId: fixture.workspaceId });
    const response = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      profile: { agent: 'claude', model: 'opus', effort: 'high' },
      ...quickOptions(),
    });
    assert.ok(!('error' in response));
    if ('error' in response) return;
    await waitFor(
      async () => {
        const round = await roundFromStore(fixture.repo, 'demo', response.roundId);
        return round !== null && round.status === 'incomplete';
      },
      { timeoutMs: 8000, intervalMs: 50 },
    );
    const incomplete = await roundFromStore(fixture.repo, 'demo', response.roundId);
    assert.ok(incomplete?.reviewers.some((reviewer) => reviewer.status === 'failed'));
    const notificationsBefore = host.callsOf('notifications.show').length;

    await worker.request('profiles.set', {
      workspaceId: fixture.workspaceId,
      phase: 'review',
      profile: { agent: 'claude', model: 'haiku', effort: 'low' },
    });
    await claude.updateConfig({
      review: { findings: [], roles: {} },
    });
    const resumed = await worker.request('review.resume', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      roundId: response.roundId,
    });
    assert.deepEqual(resumed, { ok: true });
    await waitFor(
      async () => {
        const round = await roundFromStore(fixture.repo, 'demo', response.roundId);
        return round !== null && round.status === 'finished';
      },
      { timeoutMs: 8000, intervalMs: 50 },
    );
    const finished = await roundFromStore(fixture.repo, 'demo', response.roundId);
    assert.ok(finished?.reviewers.every((reviewer) => reviewer.status === 'finished'));
    assert.ok(finished?.reviewers.every((reviewer) => reviewer.model === 'opus'));
    assert.ok(finished?.reviewers.every((reviewer) => reviewer.effort === 'high'));
    const entries = await readReviewerLog(logPath);
    const resumedStarts = entries.filter(
      (entry) => entry.phase === 'start' && entry.mode === 'review' && (entry.args ?? []).includes('opus'),
    );
    assert.ok(resumedStarts.length >= 1);
    assert.ok(!resumedStarts.some((entry) => (entry.args ?? []).includes('haiku')));
    const after = await worker.request('project.get', { workspaceId: fixture.workspaceId });
    assert.ok(!('error' in after));
    if (!('error' in after)) {
      assert.equal(after.profiles.saved.review?.model, 'haiku');
    }
    assert.ok(host.callsOf('notifications.show').length >= notificationsBefore + 1);
  });
});

test('review.start refuses a running round and does not start another', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const pidsDir = path.join(fixture.root, 'pids');
  await mkdir(pidsDir, { recursive: true });
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    isolation: { mode: 'ok' },
    review: {
      delayMs: 600_000,
      spawnChildPrefix: path.join(pidsDir, 'slow'),
      findings: [],
    },
  });
  const planHash = planHashOf(fixture.repo, 'demo');
  await withWorker(fixture, { settings: { claudePath: claude.targetPath } }, async (worker) => {
    await worker.request('project.get', { workspaceId: fixture.workspaceId });
    const first = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok(!('error' in first));
    if ('error' in first) return;
    await waitForPidFiles(pidsDir, 'slow', 2);
    const second = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok('error' in second);
    if ('error' in second) assert.equal(second.error.reason, 'round_running');
    const cancel = await worker.request('review.cancel', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      roundId: first.roundId,
    });
    assert.deepEqual(cancel, { ok: true });
  });
});

test('startup recovery kills orphan reviewers after a real SIGKILL, removes copies and interrupts the round', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const pidsDir = path.join(fixture.root, 'pids');
  await mkdir(pidsDir, { recursive: true });
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    isolation: { mode: 'ok' },
    review: {
      delayMs: 600_000,
      spawnChildPrefix: path.join(pidsDir, 'slow'),
      findings: [],
    },
  });
  const storageFile = path.join(fixture.root, 'plugin-storage.json');
  const readyFile = path.join(fixture.root, 'child-ready.json');
  const configFile = path.join(fixture.root, 'child-config.json');
  const planHash = planHashOf(fixture.repo, 'demo');
  const childConfig = {
    storageFile,
    settings: { openspecPath: fixture.fakeOpenspec, claudePath: claude.targetPath },
    workspaceId: fixture.workspaceId,
    workspacePath: fixture.repo,
    readyFile,
    request: {
      name: 'review.start',
      input: {
        workspaceId: fixture.workspaceId,
        change: 'demo',
        planHash,
        mode: 'quick',
      },
    },
  };
  await writeFile(configFile, `${JSON.stringify(childConfig, null, 2)}\n`, 'utf8');
  await withEnv(fixture.env, async () => {
    const child = spawn(process.execPath, [CHILD_SCRIPT, configFile], {
      cwd: fixture.repo,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const childExit = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
    });
    try {
      await waitFor(
        async () => {
          try {
            await readFile(readyFile, 'utf8');
            return true;
          } catch {
            return false;
          }
        },
        { timeoutMs: 15000, intervalMs: 50 },
      );
      const ready = JSON.parse(await readFile(readyFile, 'utf8')) as {
        pid: number;
        response: { error?: unknown; roundId?: string };
      };
      assert.ok(!ready.response.error, JSON.stringify(ready.response));
      const roundId = ready.response.roundId;
      assert.ok(typeof roundId === 'string');
      const pidFiles = await waitForPidFiles(pidsDir, 'slow', 2);
      const pids = (await Promise.all(pidFiles.map(pidsFromFile))).flat();
      assert.ok(pids.length >= 2);
      assert.ok(pids.every(isAlive));
      const snapshotsBefore = await readdir(fixture.tempDir);
      assert.ok(snapshotsBefore.some((name) => name.startsWith('orca-openspec-egm-code-')));
      assert.ok(snapshotsBefore.some((name) => name.startsWith('orca-openspec-egm-plan-')));

      process.kill(child.pid as number, 'SIGKILL');
      await childExit;
      assert.ok(pids.some(isAlive), 'reviewers must survive the killed plugin process as orphans');

      const storage = JSON.parse(await readFile(storageFile, 'utf8')) as Record<string, unknown>;
      assert.ok(typeof storage.liveProcesses === 'string');
      const host = fixture.host({
        settings: { claudePath: claude.targetPath },
        storage,
      });
      const worker = await mountWorker(workerModule, { host });
      try {
        for (const pid of pids) {
          await waitFor(async () => !isAlive(pid), { timeoutMs: 6000, intervalMs: 25 });
        }
        await waitFor(
          async () => (await readdir(fixture.tempDir)).length === 0,
          { timeoutMs: 5000, intervalMs: 25 },
        );
        const round = await roundFromStore(fixture.repo, 'demo', roundId as string);
        assert.equal(round?.status, 'interrupted');
        assert.ok(round?.reviewers.every((reviewer) => reviewer.status !== 'running'));
        const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
        assert.ok(!('error' in current));
        const live = JSON.parse(String(host.data().storage.liveProcesses ?? '{"processes":[]}')) as {
          processes: unknown[];
        };
        assert.deepEqual(live.processes, []);
      } finally {
        await worker.deactivate();
      }
    } finally {
      for (const pid of await (async () => {
        try {
          const files = await readdir(pidsDir);
          const list: number[] = [];
          for (const file of files) list.push(...(await pidsFromFile(path.join(pidsDir, file))));
          return list;
        } catch {
          return [] as number[];
        }
      })()) {
        if (isAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }
      await childExit;
    }
  });
});

test('recovery preserves finished records and opening a repository repairs queued running records but not active ones', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const store = await Store.open(fixture.repo);
  const planHash = planHashOf(fixture.repo, 'demo');
  const baseRound = {
    version: 1 as const,
    mode: 'quick' as const,
    planHash,
    fileHashes: {},
    startedAt: new Date().toISOString(),
    finishedAt: null,
    reviewers: [
      {
        stage: 'comprehension',
        name: 'comprehension',
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        status: 'pending' as const,
        error: null,
        usage: null,
        summary: null,
      },
      {
        stage: 'critique',
        name: 'design_critic',
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        status: 'pending' as const,
        error: null,
        usage: null,
        summary: null,
      },
    ],
    findings: [],
  };
  await store.writeRound('demo', { ...baseRound, id: 'queued-round', status: 'running' });
  await store.writeRound('demo', {
    ...baseRound,
    id: 'finished-round',
    status: 'finished',
    finishedAt: new Date().toISOString(),
    reviewers: baseRound.reviewers.map((reviewer) => ({
      ...reviewer,
      status: 'finished',
      summary: 'done',
    })),
  });
  await store.writeCapabilityDrift('demo', {
    version: 1,
    cli: 'claude',
    model: 'sonnet',
    effort: '',
    specHash: 'x',
    head: 'h',
    worktreeHash: 'w',
    at: new Date().toISOString(),
    status: 'running',
    error: null,
    differences: [],
  });
  await store.writeChangeDrift('demo', {
    version: 1,
    capabilities: {
      demo: {
        version: 1,
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        specHash: 'x',
        head: 'h',
        worktreeHash: 'w',
        at: new Date().toISOString(),
        status: 'running',
        error: null,
        differences: [],
      },
    },
  });
  // A live entry for a finished round must not overwrite it.
  const deadPid = 999_999;
  const liveStorage = JSON.stringify({
    version: 1,
    processes: [
      {
        pid: deadPid,
        startedAt: `not-a-real-start-${deadPid}`,
        snapshotDirs: [],
        record: {
          kind: 'round',
          repoRoot: fixture.repo,
          change: 'demo',
          id: 'finished-round',
        },
      },
    ],
  });
  await withWorker(fixture, { storage: { liveProcesses: liveStorage } }, async () => {
    await waitFor(
      async () => {
        const round = await roundFromStore(fixture.repo, 'demo', 'queued-round');
        const cap = await store.readCapabilityDrift('demo');
        const change = await store.readChangeDrift('demo');
        return (
          round?.status === 'interrupted' &&
          cap.value?.status === 'failed' &&
          change.value?.capabilities.demo?.status === 'failed'
        );
      },
      { timeoutMs: 6000, intervalMs: 25 },
    );
    const finished = await roundFromStore(fixture.repo, 'demo', 'finished-round');
    assert.equal(finished?.status, 'finished');
    assert.ok(finished?.reviewers.every((reviewer) => reviewer.status === 'finished'));
  });

  const pidsDir = path.join(fixture.root, 'pids-active');
  await mkdir(pidsDir, { recursive: true });
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude-active'), {
    version: '2.1.0',
    isolation: { mode: 'ok' },
    review: {
      delayMs: 1500,
      spawnChildPrefix: path.join(pidsDir, 'active'),
      findings: [],
    },
  });
  const root2 = await makeTempDir('orca-openspec-egm-ws2-');
  t.after(() => removeDir(root2));
  const repo2 = path.join(root2, 'repo2');
  await initTestRepo(repo2);
  await mkdir(path.join(repo2, 'openspec', 'changes'), { recursive: true });
  await writeBaseSpec(
    repo2,
    'other',
    '# Spec\n\n## Requirements\n\n### Requirement: Existing\nThe system SHALL exist.\n',
  );
  await writeChange(repo2, 'other', {
    specs: {
      other: '# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: Other\nThe system SHALL work.\n',
    },
    proposal:
      '# Proposal\n\n## Why\n\nOther.\n\n## What Changes\n\n- Other.\n\n## Capabilities\n\n### New Capabilities\n\n- `other`: other.\n\n### Modified Capabilities\n\nNone.\n',
  });
  const ws2 = 'identity:wt2:local:repo2';
  await withEnv(fixture.env, async () => {
    const host = fixture.host({ settings: { claudePath: claude.targetPath } });
    host.respond('workspace.list', {
      workspaces: [
        workspaceRow(fixture.repo, { id: fixture.workspaceId }),
        workspaceRow(repo2, { id: ws2 }),
      ],
      truncated: false,
    });
    const worker = await mountWorker(workerModule, { host });
    try {
      const planHash2 = planHashOf(fixture.repo, 'demo');
      const started = await worker.request('review.start', {
        workspaceId: fixture.workspaceId,
        change: 'demo',
        planHash: planHash2,
        ...quickOptions(),
      });
      assert.ok(!('error' in started));
      if ('error' in started) return;
      await waitForPidFiles(pidsDir, 'active', 2);
      host.respond('workspace.readContext', workspaceContext(ws2, repo2));
      await worker.emit('workspace.changed', { context: workspaceContext(ws2, repo2) });
      await worker.request('project.get', { workspaceId: ws2 });
      host.respond('workspace.readContext', workspaceContext(fixture.workspaceId, fixture.repo));
      await worker.emit('workspace.changed', {
        context: workspaceContext(fixture.workspaceId, fixture.repo),
      });
      await worker.request('project.get', { workspaceId: fixture.workspaceId });
      const whileRunning = await roundFromStore(fixture.repo, 'demo', started.roundId);
      assert.equal(whileRunning?.status, 'running');
      await waitFor(
        async () => {
          const round = await roundFromStore(fixture.repo, 'demo', started.roundId);
          return round !== null && round.status === 'finished';
        },
        { timeoutMs: 8000, intervalMs: 50 },
      );
    } finally {
      await worker.deactivate();
    }
  });
});

test('workspace switch keeps a round and its results isolated to its own repository', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const pidsDir = path.join(fixture.root, 'pids');
  await mkdir(pidsDir, { recursive: true });
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    isolation: { mode: 'ok' },
    review: {
      delayMs: 900,
      spawnChildPrefix: path.join(pidsDir, 'slow'),
      findings: [],
    },
  });
  const root2 = await makeTempDir('orca-openspec-egm-wsB-');
  t.after(() => removeDir(root2));
  const repo2 = path.join(root2, 'repo2');
  await initTestRepo(repo2);
  await mkdir(path.join(repo2, 'openspec', 'changes'), { recursive: true });
  await writeBaseSpec(
    repo2,
    'other',
    '# Spec\n\n## Requirements\n\n### Requirement: Existing\nThe system SHALL exist.\n',
  );
  await writeChange(repo2, 'other', {
    specs: {
      other: '# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: Other\nThe system SHALL work.\n',
    },
    proposal:
      '# Proposal\n\n## Why\n\nOther.\n\n## What Changes\n\n- Other.\n\n## Capabilities\n\n### New Capabilities\n\n- `other`: other.\n\n### Modified Capabilities\n\nNone.\n',
  });
  const ws2 = 'identity:wt2:local:repo2';
  await withEnv(fixture.env, async () => {
    const host = fixture.host({ settings: { claudePath: claude.targetPath } });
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
      const planHash = planHashOf(fixture.repo, 'demo');
      const started = await worker.request('review.start', {
        workspaceId: fixture.workspaceId,
        change: 'demo',
        planHash,
        ...quickOptions(),
      });
      assert.ok(!('error' in started));
      if ('error' in started) return;
      await waitForPidFiles(pidsDir, 'slow', 2);
      host.respond('workspace.readContext', workspaceContext(ws2, repo2));
      await worker.emit('workspace.changed', { context: workspaceContext(ws2, repo2) });
      const postsBefore = worker.posts.length;
      const other = await worker.request('project.get', { workspaceId: ws2 });
      assert.ok(!('error' in other));
      if (!('error' in other)) {
        assert.deepEqual(other.changes.map((item) => item.name), ['other']);
      }
      const stale = await worker.request('change.get', {
        workspaceId: fixture.workspaceId,
        change: 'demo',
      });
      assert.ok('error' in stale);
      if ('error' in stale) assert.equal(stale.error.reason, 'workspace_changed');
      await waitFor(
        async () => {
          const round = await roundFromStore(fixture.repo, 'demo', started.roundId);
          return round !== null && round.status === 'finished';
        },
        { timeoutMs: 8000, intervalMs: 50 },
      );
      const leaked = worker.posts
        .slice(postsBefore)
        .filter(
          (post) =>
            post.event === 'project.changed' &&
            ((post.payload as { changes?: string[] })?.changes ?? []).includes('demo'),
        );
      assert.deepEqual(leaked, []);
      host.respond('workspace.readContext', workspaceContext(fixture.workspaceId, fixture.repo));
      await worker.emit('workspace.changed', {
        context: workspaceContext(fixture.workspaceId, fixture.repo),
      });
      const back = await worker.request('change.get', {
        workspaceId: fixture.workspaceId,
        change: 'demo',
      });
      assert.ok(!('error' in back));
      if (!('error' in back)) {
        assert.equal(back.lastRound?.id, started.roundId);
        assert.equal(back.lastRound?.status, 'finished');
      }
    } finally {
      await worker.deactivate();
    }
  });
});

test('deactivate cancels running rounds and isolation tests within a bounded time and leaves no processes or copies', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const pidsDir = path.join(fixture.root, 'pids');
  await mkdir(pidsDir, { recursive: true });
  const logPath = path.join(fixture.root, 'reviewer.jsonl');
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    logPath,
    isolation: { mode: 'ok' },
    review: {
      delayMs: 600_000,
      spawnChildPrefix: path.join(pidsDir, 'slow'),
      findings: [],
    },
  });
  const planHash = planHashOf(fixture.repo, 'demo');
  await withEnv(fixture.env, async () => {
    const host = fixture.host({ settings: { claudePath: claude.targetPath } });
    const worker = await mountWorker(workerModule, { host });
    await worker.request('project.get', { workspaceId: fixture.workspaceId });
    const roundResponse = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok(!('error' in roundResponse));
    if ('error' in roundResponse) return;
    const roundPidFiles = await waitForPidFiles(pidsDir, 'slow', 2);
    const roundPids = (await Promise.all(roundPidFiles.map(pidsFromFile))).flat();

    const started = Date.now();
    await worker.deactivate();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2500, `deactivate took ${elapsed} ms`);
    for (const pid of roundPids) {
      await waitFor(async () => !isAlive(pid), { timeoutMs: 5000, intervalMs: 25 });
    }
    const round = await roundFromStore(fixture.repo, 'demo', roundResponse.roundId);
    assert.equal(round?.status, 'cancelled');
    assert.deepEqual(await readdir(fixture.tempDir), []);
    assert.equal(host.callsOf('notifications.show').length, 0);
  });

  // Deactivation during an isolation test.
  const fixture2 = await setupWorkerFixture(t);
  const pidsDir2 = path.join(fixture2.root, 'pids');
  await mkdir(pidsDir2, { recursive: true });
  const logPath2 = path.join(fixture2.root, 'reviewer.jsonl');
  const claude2 = await installFakeReviewer(path.join(fixture2.bin, 'claude'), {
    version: '2.1.0',
    logPath: logPath2,
    isolation: {
      mode: 'ok',
      delayMs: 600_000,
      spawnChildPrefix: path.join(pidsDir2, 'iso'),
    },
  });
  await withEnv(fixture2.env, async () => {
    const host = fixture2.host({ settings: { claudePath: claude2.targetPath } });
    const worker = await mountWorker(workerModule, { host });
    await worker.request('project.get', { workspaceId: fixture2.workspaceId });
    const result = await worker.request('reviewer.check', {
      workspaceId: fixture2.workspaceId,
      cli: 'claude',
    });
    assert.deepEqual(result, { ok: true });
    const pidFiles = await waitForPidFiles(pidsDir2, 'iso');
    const pids = (await Promise.all(pidFiles.map(pidsFromFile))).flat();
    const started = Date.now();
    await worker.deactivate();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2500, `deactivate took ${elapsed} ms`);
    for (const pid of pids) {
      await waitFor(async () => !isAlive(pid), { timeoutMs: 5000, intervalMs: 25 });
    }
    await waitFor(async () => (await readdir(fixture2.tempDir)).length === 0, {
      timeoutMs: 5000,
      intervalMs: 25,
    });
  });
});

test('storage and reviewer launch failures are reported without crashing the worker', async (t) => {
  const fixture = await setupWorkerFixture(t);
  const claude = await installFakeReviewer(path.join(fixture.bin, 'claude'), {
    version: '2.1.0',
    // A malformed version output makes the CLI unavailable without spawning anything else.
    versionOutput: 'not a version\n',
  });
  const planHash = planHashOf(fixture.repo, 'demo');
  await withWorker(fixture, { settings: { claudePath: claude.targetPath } }, async (worker) => {
    await worker.request('project.get', { workspaceId: fixture.workspaceId });
    const check = await worker.request('reviewer.check', {
      workspaceId: fixture.workspaceId,
      cli: 'claude',
    });
    assert.deepEqual(check, { ok: true });
    await waitFor(
      async () => {
        const current = await worker.request('project.get', { workspaceId: fixture.workspaceId });
        return (
          !('error' in current) &&
          current.reviewers.claude.status === 'unavailable' &&
          current.reviewers.claude.failedCheck === 'version'
        );
      },
      { timeoutMs: 5000, intervalMs: 25 },
    );
    const refused = await worker.request('review.start', {
      workspaceId: fixture.workspaceId,
      change: 'demo',
      planHash,
      ...quickOptions(),
    });
    assert.ok('error' in refused);
    if ('error' in refused) {
      assert.equal(refused.error.reason, 'reviewer_not_admitted');
    }
  });

  // Direct service test: storage writes for reviewerChecks fail.
  const repo = path.join(fixture.root, 'repo-storage');
  await initTestRepo(repo);
  await mkdir(path.join(repo, 'openspec', 'changes'), { recursive: true });
  await writeBaseSpec(
    repo,
    'demo',
    '# Spec\n\n## Requirements\n\n### Requirement: Existing\nThe system SHALL exist.\n',
  );
  await writeChange(repo, 'demo');
  const tempDir = path.join(fixture.root, 'tmp-storage');
  await mkdir(tempDir, { recursive: true });
  const storage = new Map<string, unknown>();
  const workspaceId = 'identity:wt1:local:repo-storage';
  const row = workspaceRow(repo, { id: workspaceId });
  const good = await installFakeReviewer(path.join(fixture.bin, 'claude-good'), {
    version: '2.1.0',
    isolation: { mode: 'ok' },
    review: { findings: [] },
  });
  const bridge: HostBridge = {
    async call(method) {
      if (method === 'workspace.readContext') return workspaceContext(workspaceId, repo);
      if (method === 'workspace.list') return { workspaces: [row], truncated: false };
      if (method === 'agents.list') return { agents: [] };
      if (method === 'statusBar.update') return { ok: true };
      if (method === 'notifications.show') return { delivered: true };
      if (method === 'editor.open') return { opened: true };
      if (method === 'terminal.focus') return { focused: true };
      if (method === 'terminal.sendText') return { accepted: true };
      throw new Error(`unexpected host call ${method}`);
    },
    async storageGet(key) {
      return storage.has(key) ? storage.get(key) : null;
    },
    async storageSet(key, value) {
      if (key === 'reviewerChecks') throw new Error('storage write failed');
      storage.set(key, value);
    },
    onStorageChange() {
      return () => undefined;
    },
    async settingsGet() {
      return { openspecPath: fixture.fakeOpenspec, claudePath: good.targetPath };
    },
    onSettingsChange() {
      return () => undefined;
    },
    log() {},
  };
  const sessions = new SessionsService({
    bridge,
    cli: new OrcaCli({ command: fixture.fakeOrca, env: { FAKE_ORCA_LOG: fixture.env.FAKE_ORCA_LOG ?? '' } }),
    admittedReviewers: () => ['claude'],
  });
  const project = new ProjectService({ bridge, sessions });
  const liveProcesses = new LiveProcessRegistry({
    get: async () => {
      const value = storage.get('liveProcesses');
      return typeof value === 'string' ? value : null;
    },
    set: async (value) => {
      storage.set('liveProcesses', value);
    },
  });
  const reviews = new ReviewService({
    bridge,
    project,
    sessions,
    liveProcesses,
    tempRoot: tempDir,
  });
  try {
    await project.start();
    await project.ensureWorkspaceReady();
    const check = reviews.reviewerCheck('claude');
    assert.deepEqual(check, { ok: true });
    // The check runs in the background; the outcome cannot be stored, so the CLI is not admitted.
    await waitFor(
      async () => {
        const current = await project.projectGet({ workspaceId });
        if ('error' in current) return false;
        return current.reviewers.claude.admitted === false;
      },
      { timeoutMs: 1000, intervalMs: 25 },
    );
    const refused = await reviews.reviewStart({
      workspaceId,
      change: 'demo',
      planHash: planHashOf(repo, 'demo'),
      mode: 'quick',
    });
    assert.ok('error' in refused);
    if ('error' in refused) {
      assert.ok(
        ['reviewer_not_admitted', 'isolation_failed', 'isolation_inconclusive'].includes(
          String(refused.error.reason),
        ),
      );
    }
    assert.equal(storage.get('reviewerChecks'), undefined);
  } finally {
    await reviews.deactivate();
    await project.dispose();
  }
});
