import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { archiveChange } from '../../src/archive.ts';
import { buildChildPath, findExecutable } from '../../src/core/openspec.ts';
import { computePlan } from '../../src/core/plan.ts';
import { run } from '../../src/core/process.ts';
import { Store } from '../../src/core/store.ts';
import type { DriftRecord } from '../../src/core/store.ts';
import { SessionsService } from '../../src/sessions.ts';
import { makeTempDir, removeDir, writeText } from '../helpers/temp.ts';
import {
  initGitRepo,
  writeBaseSpec,
  writeChange,
  writeFakeOpenSpecConfig,
} from '../helpers/orca.ts';
import {
  FakeHostBridge,
  makeApproval,
  makeDecision,
  makeDecisions,
  makeFinding,
  makeRound,
  readFakeOrcaLog,
  setupPlanHarness,
} from '../helpers/plan-actions.ts';

const OLD = '2026-01-01T00:00:00.000Z';
const QUOTE = 'Demo decision.';

function changeDirOf(repo: string, change = 'demo'): string {
  return path.join(repo, 'openspec', 'changes', change);
}

async function markTasksDone(repo: string, change = 'demo'): Promise<void> {
  await writeFile(
    path.join(changeDirOf(repo, change), 'tasks.md'),
    '# Tasks\n\n## 1. Work\n\n- [x] 1.1 Do the work.\n',
    'utf8',
  );
}

function driftRecord(): DriftRecord {
  return {
    version: 1,
    cli: 'claude',
    model: 'sonnet',
    effort: '',
    specHash: 'spec-hash',
    head: 'abc123',
    worktreeHash: 'worktree-hash',
    at: '2026-12-30T10:00:00.000Z',
    status: 'match',
    error: null,
    differences: [],
  };
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await run('git', args, {
    cwd,
    timeoutMs: 30_000,
    maxOutputBytes: 10 * 1024 * 1024,
  });
  if (result.failure !== null || result.code !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${result.stderr || result.error || result.failure || String(result.code)}`,
    );
  }
  return result.stdout;
}

test('change.archive requires done tasks, a current approval, no blockers and idle agents', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  await markTasksDone(h.repo);
  const donePlan = computePlan(changeDirOf(h.repo));

  const noApproval = await archiveChange(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: donePlan.planHash,
  });
  assert.deepEqual(noApproval, { error: { code: 'conflict', reason: 'approval_missing' } });

  await h.store.writeApproval('demo', makeApproval({
    planHash: 'old-plan',
    fileHashes: {},
  }));
  const staleApproval = await archiveChange(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: donePlan.planHash,
  });
  assert.deepEqual(staleApproval, { error: { code: 'conflict', reason: 'approval_missing' } });

  await h.store.writeApproval('demo', makeApproval({
    planHash: donePlan.planHash,
    fileHashes: donePlan.fileHashes,
  }));
  await writeFile(
    path.join(changeDirOf(h.repo), 'tasks.md'),
    '# Tasks\n\n## 1. Work\n\n- [ ] 1.1 Do the work.\n',
    'utf8',
  );
  const pending = computePlan(changeDirOf(h.repo));
  const pendingTasks = await archiveChange(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: pending.planHash,
  });
  assert.deepEqual(pendingTasks, { error: { code: 'conflict', reason: 'tasks_pending' } });

  await markTasksDone(h.repo);
  const planDone = computePlan(changeDirOf(h.repo));
  await h.store.writeApproval('demo', makeApproval({
    planHash: planDone.planHash,
    fileHashes: planDone.fileHashes,
  }));
  await writeFakeOpenSpecConfig(h.repo, {
    validateIssues: [{ level: 'ERROR', path: 'design.md', message: 'Broken design' }],
  });
  const blockers = await archiveChange(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: planDone.planHash,
  });
  assert.deepEqual(blockers, { error: { code: 'conflict', reason: 'automatic_blockers' } });

  await writeFakeOpenSpecConfig(h.repo, {});
  await h.store.writeSession('demo', {
    version: 1,
    drafter: {
      terminalId: 'drafter-1',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: OLD,
      sentAt: OLD,
    },
    implementer: {
      terminalId: 'impl-1',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: OLD,
      sentAt: OLD,
    },
    jobs: [],
  });
  for (const state of ['working', 'blocked', 'waiting'] as const) {
    h.bridge.agents = [
      { terminalId: 'drafter-1', state },
      { terminalId: 'impl-1', state: 'done' },
    ];
    assert.deepEqual(
      await archiveChange(h.ctx, service, {
        workspaceId: 'ws-1',
        change: 'demo',
        planHash: planDone.planHash,
      }),
      { error: { code: 'conflict', reason: 'drafter_busy', terminalId: 'drafter-1' } },
    );
  }
  h.bridge.agents = [
    { terminalId: 'drafter-1', state: 'done' },
    { terminalId: 'impl-1', state: 'working' },
  ];
  assert.deepEqual(
    await archiveChange(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: planDone.planHash,
    }),
    { error: { code: 'conflict', reason: 'implementer_busy', terminalId: 'impl-1' } },
  );

  h.bridge.agents = [];
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'running',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash: planDone.planHash,
      fileHashes: planDone.fileHashes,
      status: 'running',
      finishedAt: null,
      reviewers: [
        {
          stage: 'critique',
          name: 'design_critic',
          cli: 'claude',
          model: '',
          effort: '',
          status: 'running',
          error: null,
          usage: null,
          summary: null,
        },
      ],
    }),
  );
  assert.deepEqual(
    await archiveChange(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: planDone.planHash,
    }),
    { error: { code: 'conflict', reason: 'round_running' } },
  );

  assert.ok(existsSync(changeDirOf(h.repo)));
  assert.ok((await h.store.readApproval('demo')).value !== null);
  assert.equal((await readFakeOrcaLog(h.log)).length, 0);
});

test('change.archive repeats checks, refuses failed validation and keeps the change active', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan = computePlan(changeDirOf(h.repo));
  await h.store.writeApproval('demo', makeApproval({
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
  }));
  await writeFakeOpenSpecConfig(h.repo, {
    failCommand: 'validate',
    failMessage: 'validate boom',
  });
  const failed = await archiveChange(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(failed, {
    error: { code: 'conflict', reason: 'validation_failed' },
    detail: 'validate boom',
  });
  assert.ok(existsSync(changeDirOf(h.repo)));
  assert.ok((await h.store.readApproval('demo')).value !== null);

  await writeFakeOpenSpecConfig(h.repo, {
    failCommand: 'archive',
    failMessage: 'archive says no',
  });
  await markTasksDone(h.repo);
  const donePlan = computePlan(changeDirOf(h.repo));
  await h.store.writeApproval('demo', makeApproval({
    planHash: donePlan.planHash,
    fileHashes: donePlan.fileHashes,
  }));
  const cliFailed = await archiveChange(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: donePlan.planHash,
  });
  assert.deepEqual(cliFailed, {
    error: { code: 'action_failed', reason: 'archive_failed' },
    detail: 'archive says no',
  });
  assert.ok(existsSync(changeDirOf(h.repo)));
  assert.ok((await h.store.readApproval('demo')).value !== null);
});

test('change.archive refuses when the live specification loses a modified requirement', async (t) => {
  const h = await setupPlanHarness(t, { change: 'modified' });
  const changeDir = changeDirOf(h.repo, 'modified');
  await writeBaseSpec(
    h.repo,
    'demo',
    `# Demo Specification

## Purpose

Demo.

## Requirements

### Requirement: Demo
The system SHALL demonstrate behavior.
`,
  );
  await writeFile(
    path.join(changeDir, 'specs', 'demo', 'spec.md'),
    `# Spec Delta

## MODIFIED Requirements

### Requirement: Demo
The system SHALL demonstrate changed behavior.
`,
    'utf8',
  );
  await markTasksDone(h.repo, 'modified');
  const plan = computePlan(changeDir);
  await h.store.writeApproval('modified', makeApproval({
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
  }));
  // After approval, another commit/agent removes the modified requirement.
  await writeFile(
    path.join(h.repo, 'openspec', 'specs', 'demo', 'spec.md'),
    '# Demo Specification\n\n## Requirements\n\n### Requirement: Other\nThe system SHALL do something else.\n',
    'utf8',
  );
  const service = await h.makeService();
  const result = await archiveChange(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'modified',
    planHash: plan.planHash,
  });
  assert.deepEqual(result, { error: { code: 'conflict', reason: 'automatic_blockers' } });
  assert.ok(existsSync(changeDir));
});

test('change.archive returns totals, deletes the change registry and leaves a new change with the same name clean', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  await markTasksDone(h.repo);
  const plan = computePlan(changeDirOf(h.repo));
  const oldIso = OLD;
  await h.store.writeApproval('demo', makeApproval({
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
  }));
  await h.store.writeSession('demo', {
    version: 1,
    drafter: {
      terminalId: 'drafter-1',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: oldIso,
      sentAt: oldIso,
    },
    jobs: [],
  });
  const key = 'r:["design.md","Demo decision."]';
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r1',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash: plan.planHash,
      fileHashes: plan.fileHashes,
      findings: [makeFinding({ key })],
    }),
  );
  await h.store.writeDecisions(
    'demo',
    makeDecisions({
      [key]: makeDecision({
        decision: 'dismissed',
        reason: 'Fine',
        planHash: plan.planHash,
        roundId: 'r1',
      }),
    }),
  );
  await h.store.writePrompt('demo', 'draft', 'draft prompt\n');
  await h.store.writeAccepted('demo', 'accepted findings\n');
  await h.store.writeChangeDrift('demo', {
    version: 1,
    capabilities: { demo: driftRecord() },
  });
  await h.store.writeChangeDrift('other', {
    version: 1,
    capabilities: { other: driftRecord() },
  });
  await h.store.writeCapabilityDrift('demo', driftRecord());
  await writeFile(path.join(h.repo, 'README.md'), '# Fixture\n', 'utf8');
  await git(h.repo, ['config', 'user.email', 'test@example.com']);
  await git(h.repo, ['config', 'user.name', 'Test User']);
  await git(h.repo, ['add', 'README.md']);
  await git(h.repo, ['commit', '-m', 'initial']);
  const commitsBefore = (await git(h.repo, ['rev-list', '--count', 'HEAD'])).trim();

  const service = await h.makeService();
  const result = await archiveChange(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.ok(!('error' in result));
  if (!('error' in result)) {
    assert.deepEqual(result.totals, { added: 1, modified: 0, removed: 0, renamed: 0 });
    assert.equal(result.archivedWithoutBreakdown, false);
  }
  assert.equal(existsSync(changeDirOf(h.repo)), false);
  assert.ok(existsSync(path.join(h.repo, 'openspec', 'changes', 'archive', '2026-12-29-demo')));
  assert.equal((await h.store.readApproval('demo')).value, null);
  assert.equal((await h.store.readSession('demo')).value, null);
  assert.equal((await h.store.readDecisions('demo')).value, null);
  assert.deepEqual((await h.store.listRounds('demo')).values, []);
  assert.equal((await h.store.readPrompt('demo', 'draft')).value, null);
  assert.equal((await h.store.readAccepted('demo')).value, null);
  assert.equal((await h.store.readChangeDrift('demo')).value, null);
  assert.equal((await h.store.readChangeDrift('other')).value?.version, 1);
  assert.equal((await h.store.readCapabilityDrift('demo')).value?.specHash, 'spec-hash');
  const commitsAfter = (await git(h.repo, ['rev-list', '--count', 'HEAD'])).trim();
  assert.equal(commitsAfter, commitsBefore);

  await writeChange(h.repo, 'demo');
  assert.equal((await h.store.readApproval('demo')).value, null);
  assert.equal((await h.store.readSession('demo')).value, null);
  assert.equal((await h.store.readDecisions('demo')).value, null);
  assert.deepEqual((await h.store.listRounds('demo')).values, []);
  assert.equal((await h.store.readChangeDrift('demo')).value, null);
});

test('change.archive reports absent totals for skip_specs changes and still deletes the record', async (t) => {
  const h = await setupPlanHarness(t, {
    change: 'skip-me',
    changeOptions: { skipSpecs: true },
  });
  await markTasksDone(h.repo, 'skip-me');
  const plan = computePlan(changeDirOf(h.repo, 'skip-me'));
  await h.store.writeApproval('skip-me', makeApproval({
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
  }));
  await h.store.writeSession('skip-me', {
    version: 1,
    drafter: {
      terminalId: 't1',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: OLD,
      sentAt: OLD,
    },
    jobs: [],
  });
  const service = await h.makeService();
  const result = await archiveChange(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'skip-me',
    planHash: plan.planHash,
  });
  assert.deepEqual(result, { totals: null, archivedWithoutBreakdown: true });
  assert.equal(existsSync(changeDirOf(h.repo, 'skip-me')), false);
  assert.equal((await h.store.readApproval('skip-me')).value, null);
  assert.equal((await h.store.readSession('skip-me')).value, null);
});

test('change.archive still reports success when deleting the record fails after archiving', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  await markTasksDone(h.repo);
  const plan = computePlan(changeDirOf(h.repo));
  await h.store.writeApproval('demo', makeApproval({
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
  }));
  const proxy = new Proxy(h.store, {
    get(target, property) {
      if (property === 'removeChange') {
        return async () => {
          throw new Error('registry locked');
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Store;
  const service = await h.makeService();
  const result = await archiveChange(
    { ...h.ctx, store: proxy },
    service,
    { workspaceId: 'ws-1', change: 'demo', planHash: plan.planHash },
  );
  assert.ok(!('error' in result));
  if (!('error' in result)) {
    assert.deepEqual(result.totals, { added: 1, modified: 0, removed: 0, renamed: 0 });
  }
  assert.equal(existsSync(changeDirOf(h.repo)), false);
  assert.ok((await h.store.readApproval('demo')).value !== null);
});

const REAL_CANDIDATES = [
  process.env.OPENSPEC_BIN,
].filter((value): value is string => typeof value === 'string' && value.trim() !== '');

test('change.archive with the real OpenSpec CLIs in a temporary repository', async (t) => {
  const project = await makeTempDir('orca-openspec-egm-archive-real-');
  t.after(() => removeDir(project));
  await mkdir(project, { recursive: true });

  const foundPaths: string[] = [];
  const errors: string[] = [];
  for (const candidate of REAL_CANDIDATES) {
    const found = await findExecutable('openspec', {
      configuredPath: path.resolve(candidate),
      repoRoot: project,
    });
    if (found.ok) {
      if (!foundPaths.includes(found.value.path)) foundPaths.push(found.value.path);
    } else {
      errors.push(found.error.message);
    }
  }
  if (foundPaths.length === 0) {
    const fromPath = await findExecutable('openspec', { repoRoot: project });
    if (fromPath.ok) foundPaths.push(fromPath.value.path);
  }
  if (foundPaths.length === 0) {
    if (process.env.CI) {
      throw new Error(`OpenSpec CLI is required in CI: ${errors.join('; ')}`);
    }
    t.skip(`OpenSpec CLI not found, skipping real archive test: ${errors.join('; ')}`);
    return;
  }

  for (const executable of foundPaths) {
    const repo = path.join(project, `repo-${path.basename(path.dirname(path.dirname(executable)))}-${String(foundPaths.indexOf(executable))}`);
    await initGitRepo(repo);
    await git(repo, ['config', 'user.email', 'test@example.com']);
    await git(repo, ['config', 'user.name', 'Test User']);
    await writeFile(path.join(repo, 'README.md'), '# Fixture\n', 'utf8');
    await git(repo, ['add', 'README.md']);
    await git(repo, ['commit', '-m', 'initial']);

    const cliRun = async (cwd: string, args: readonly string[]) => {
      const childPath = await buildChildPath(executable, { repoRoot: cwd });
      return await run(executable, args, {
        cwd,
        env: {
          PATH: childPath,
          OPENSPEC_TELEMETRY: '0',
          NO_COLOR: '1',
          CI: '1',
        },
      });
    };
    const init = await cliRun(repo, [
      'init',
      '--tools',
      'none',
      '--no-animation',
      '--language',
      'Spanish',
      '.',
    ]);
    assert.equal(init.failure, null, init.error);
    assert.equal(init.code, 0, init.stderr || init.stdout);

    const created = await cliRun(repo, [
      'new',
      'change',
      'archive-real',
      '--description',
      'Real archive',
      '--json',
    ]);
    assert.equal(created.code, 0, created.stderr || created.stdout);
    const changeDir = path.join(repo, 'openspec', 'changes', 'archive-real');
    await writeText(
      path.join(changeDir, 'proposal.md'),
      `# Proposal

## Why

Demo.

## What Changes

- Add demo capability.

## Capabilities

### New Capabilities

- \`demo\`: demo capability.

### Modified Capabilities

None.
`,
    );
    await writeText(
      path.join(changeDir, 'design.md'),
      '# Design\n\n## Decisions\n\n### D1. Demo\n\nDemo decision.\n',
    );
    await writeText(
      path.join(changeDir, 'tasks.md'),
      '# Tasks\n\n## 1. Work\n\n- [ ] 1.1 Do the work.\n',
    );
    await writeText(
      path.join(changeDir, 'specs', 'demo', 'spec.md'),
      `# Spec Delta

## ADDED Requirements

### Requirement: Demo
The system SHALL demonstrate behavior.

#### Scenario: Works
- **WHEN** demo runs
- **THEN** it works
`,
    );
    // Let the real CLI prove it parses the files, then mark the task done.
    await writeText(
      path.join(changeDir, 'tasks.md'),
      '# Tasks\n\n## 1. Work\n\n- [x] 1.1 Do the work.\n',
    );
    const store = await Store.open(repo);
    const plan = computePlan(changeDir);
    await store.writeApproval('archive-real', makeApproval({
      planHash: plan.planHash,
      fileHashes: plan.fileHashes,
    }));
    await store.writeSession('archive-real', {
      version: 1,
      drafter: {
        terminalId: 't1',
        agent: 'claude',
        model: '',
        effort: '',
        startedAt: OLD,
        sentAt: OLD,
      },
      jobs: [],
    });
    await store.writePrompt('archive-real', 'draft', 'draft\n');
    await store.writeChangeDrift('archive-real', {
      version: 1,
      capabilities: { demo: driftRecord() },
    });
    const bridge = new FakeHostBridge();
    const sessions = new SessionsService({ bridge });
    await sessions.load();
    const commitsBefore = (await git(repo, ['rev-list', '--count', 'HEAD'])).trim();
    const archived = await archiveChange(
      { workspaceId: 'ws', root: repo, store, openspecPath: executable, egmPath: path.join(repo, 'egm') },
      sessions,
      { workspaceId: 'ws', change: 'archive-real', planHash: plan.planHash },
    );
    assert.ok(!('error' in archived), JSON.stringify(archived));
    if (!('error' in archived)) {
      assert.equal(archived.archivedWithoutBreakdown, false);
      assert.equal(archived.totals?.added, 1);
    }
    assert.equal(existsSync(changeDir), false);
    assert.ok((await readFile(path.join(repo, 'openspec', 'specs', 'demo', 'spec.md'), 'utf8')).includes('Requirement: Demo'));
    assert.equal((await store.readApproval('archive-real')).value, null);
    assert.equal((await store.readSession('archive-real')).value, null);
    assert.equal((await store.readPrompt('archive-real', 'draft')).value, null);
    assert.equal((await store.readChangeDrift('archive-real')).value, null);
    assert.equal((await git(repo, ['rev-list', '--count', 'HEAD'])).trim(), commitsBefore);

    const skipCreated = await cliRun(repo, [
      'new',
      'change',
      'skip-real',
      '--description',
      'Real skip archive',
      '--json',
    ]);
    assert.equal(skipCreated.code, 0, skipCreated.stderr || skipCreated.stdout);
    const skipDir = path.join(repo, 'openspec', 'changes', 'skip-real');
    const metadataPath = path.join(skipDir, '.openspec.yaml');
    const metadata = await readFile(metadataPath, 'utf8');
    await writeText(metadataPath, `${metadata.trimEnd()}\nskip_specs: true\n`);
    await writeText(
      path.join(skipDir, 'proposal.md'),
      `# Proposal

## Why

Demo.

## What Changes

- Documentation only.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None.
`,
    );
    await writeText(
      path.join(skipDir, 'design.md'),
      '# Design\n\n## Decisions\n\n### D1. Demo\n\nDemo decision.\n',
    );
    await writeText(
      path.join(skipDir, 'tasks.md'),
      '# Tasks\n\n## 1. Work\n\n- [x] 1.1 Do the work.\n',
    );
    const skipPlan = computePlan(skipDir);
    await store.writeApproval('skip-real', makeApproval({
      planHash: skipPlan.planHash,
      fileHashes: skipPlan.fileHashes,
    }));
    await store.writeSession('skip-real', {
      version: 1,
      jobs: [],
    });
    const skipArchived = await archiveChange(
      { workspaceId: 'ws', root: repo, store, openspecPath: executable, egmPath: path.join(repo, 'egm') },
      sessions,
      { workspaceId: 'ws', change: 'skip-real', planHash: skipPlan.planHash },
    );
    assert.ok(!('error' in skipArchived), JSON.stringify(skipArchived));
    if (!('error' in skipArchived)) {
      assert.equal(skipArchived.archivedWithoutBreakdown, true);
      assert.equal(skipArchived.totals, null);
    }
    assert.equal(existsSync(skipDir), false);
    assert.equal((await store.readApproval('skip-real')).value, null);
    assert.equal((await store.readSession('skip-real')).value, null);
    assert.equal((await git(repo, ['rev-list', '--count', 'HEAD'])).trim(), commitsBefore);
  }
});
