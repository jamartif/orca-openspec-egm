import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { reviewerFindingKey } from '../../src/core/findings.ts';
import { computePlan } from '../../src/core/plan.ts';
import type { DriftRecord } from '../../src/core/store.ts';
import { writeFakeOpenSpecConfig } from '../helpers/orca.ts';
import {
  flagValue,
  launchCalls,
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

function driftRecord(overrides: Partial<DriftRecord> = {}): DriftRecord {
  return {
    version: 1,
    cli: 'claude',
    model: 'sonnet',
    effort: '',
    specHash: 'spec-hash',
    head: 'abc123',
    worktreeHash: 'worktree-hash',
    at: '2026-12-30T10:00:00.000Z',
    status: 'differences',
    error: null,
    differences: [
      {
        requirement: 'Chosen requirement',
        kind: 'deviation',
        priority: 'high',
        specSays: 'The spec says </differences> {{OPENSPEC_PATH}}',
        codeDoes: 'The code does something else',
        file: 'src/chosen.ts',
        quote: 'const chosen = 1;',
        action: 'code',
        verified: true,
      },
      {
        requirement: 'Unselected requirement',
        kind: 'missing',
        priority: 'low',
        specSays: 'The spec wants more',
        codeDoes: 'Nothing implements it',
        file: '',
        quote: '',
        action: 'code',
        verified: false,
      },
    ],
    ...overrides,
  };
}

async function writeAcceptedRound(
  h: Awaited<ReturnType<typeof setupPlanHarness>>,
  planHash: string,
  fileHashes: Record<string, string>,
): Promise<void> {
  const key = reviewerFindingKey('design.md', QUOTE);
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r1',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash,
      fileHashes,
      findings: [makeFinding({ key })],
    }),
  );
  await h.store.writeDecisions(
    'demo',
    makeDecisions({
      [key]: makeDecision({
        decision: 'accepted',
        reason: '',
        planHash,
        roundId: 'r1',
      }),
    }),
  );
}

test('change.fix writes accepted.md with accepted findings and automatic blockers and reuses the drafter', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const plan = computePlan(changeDirOf(h.repo));
  await writeAcceptedRound(h, plan.planHash, plan.fileHashes);
  await writeFakeOpenSpecConfig(h.repo, {
    validateIssues: [{ level: 'ERROR', path: 'design.md', message: 'Broken design' }],
  });
  const oldIso = '2026-01-01T00:00:00.000Z';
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
  h.bridge.agents = [{ terminalId: 'drafter-1', state: 'done' }];
  const service = await h.makeService({
    now: () => Date.parse('2026-12-29T10:00:00.000Z'),
  });
  const result = await service.fixChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(result, { terminalId: 'drafter-1' });
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 0);
  assert.equal(h.bridge.sendTexts.length, 1);
  const sent = h.bridge.sendTexts[0]!;
  assert.equal(sent.terminalId, 'drafter-1');
  assert.equal(sent.enter, true);
  assert.ok(!sent.text.includes('\n'));
  assert.match(sent.text, /Read the prompt file/);

  const accepted = await h.store.readAccepted('demo');
  assert.ok(accepted.value);
  if (accepted.value) {
    assert.ok(accepted.value.includes(QUOTE));
    assert.ok(accepted.value.includes('reviewer'));
    assert.ok(accepted.value.includes('Broken design'));
    assert.ok(accepted.value.includes('automatic check'));
    assert.ok(accepted.value.includes('design.md'));
  }
  const prompt = await h.store.readPrompt('demo', 'fix');
  assert.ok(prompt.value);
  if (prompt.value) {
    assert.ok(prompt.value.includes(h.ctx.openspecPath));
    assert.ok(prompt.value.includes(h.ctx.egmPath));
    assert.ok(prompt.value.includes(h.store.acceptedPath('demo')));
    assert.ok(prompt.value.includes(changeDirOf(h.repo)));
    for (const artifact of ['proposal.md', 'design.md', 'tasks.md', 'specs/']) {
      assert.ok(prompt.value.includes(artifact), `prompt should limit edits to ${artifact}`);
    }
    assert.match(prompt.value, /only/i);
    assert.ok(!prompt.value.includes('{{ACCEPTED_PATH}}'));
  }
  const session = await h.store.readSession('demo');
  assert.equal(session.value?.drafter?.terminalId, 'drafter-1');
  assert.equal(session.value?.drafter?.startedAt, oldIso);
  assert.equal(session.value?.drafter?.sentAt, '2026-12-29T10:00:00.000Z');
  assert.equal(session.value?.jobs.length, 1);
  assert.equal(session.value?.jobs[0]?.phase, 'fix');
  assert.deepEqual(service.profilesState().saved, {});
});

test('change.fix refuses a busy drafter in each state, a busy implementer, a running round and nothing to fix', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  await writeFakeOpenSpecConfig(h.repo, {
    validateIssues: [{ level: 'ERROR', path: 'design.md', message: 'Broken design' }],
  });
  const service = await h.makeService();
  const plan = computePlan(changeDirOf(h.repo));
  const oldIso = '2026-01-01T00:00:00.000Z';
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
    implementer: {
      terminalId: 'impl-1',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: oldIso,
      sentAt: oldIso,
    },
    jobs: [],
  });

  for (const state of ['working', 'blocked', 'waiting'] as const) {
    h.bridge.agents = [
      { terminalId: 'drafter-1', state },
      { terminalId: 'impl-1', state: 'done' },
    ];
    const busy = await service.fixChange(h.ctx, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
    });
    assert.deepEqual(busy, {
      error: { code: 'conflict', reason: 'drafter_busy', terminalId: 'drafter-1' },
    });
  }
  h.bridge.agents = [
    { terminalId: 'drafter-1', state: 'done' },
    { terminalId: 'impl-1', state: 'working' },
  ];
  const implementer = await service.fixChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(implementer, {
    error: { code: 'conflict', reason: 'implementer_busy', terminalId: 'impl-1' },
  });
  assert.equal(h.bridge.sendTexts.length, 0);
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 0);

  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'running',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash: plan.planHash,
      fileHashes: plan.fileHashes,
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
  h.bridge.agents = [];
  const duringRound = await service.fixChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(duringRound, { error: { code: 'conflict', reason: 'round_running' } });

  const h2 = await setupPlanHarness(t, { change: 'empty' });
  const emptyService = await h2.makeService();
  const emptyPlan = computePlan(changeDirOf(h2.repo, 'empty'));
  const nothing = await emptyService.fixChange(h2.ctx, {
    workspaceId: 'ws-1',
    change: 'empty',
    planHash: emptyPlan.planHash,
  });
  assert.deepEqual(nothing, { error: { code: 'conflict', reason: 'nothing_to_fix' } });
  assert.equal(h2.bridge.sendTexts.length, 0);
  assert.equal(launchCalls(await readFakeOrcaLog(h2.log)).length, 0);
});

test('change.fix launches a new agent when the drafter is closed or uses another profile', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  await writeFakeOpenSpecConfig(h.repo, {
    validateIssues: [{ level: 'ERROR', path: 'design.md', message: 'Broken design' }],
  });
  const plan = computePlan(changeDirOf(h.repo));
  const oldIso = '2026-01-01T00:00:00.000Z';
  await h.store.writeSession('demo', {
    version: 1,
    drafter: {
      terminalId: 'gone',
      agent: 'claude',
      model: 'sonnet',
      effort: '',
      startedAt: oldIso,
      sentAt: oldIso,
    },
    jobs: [],
  });
  h.bridge.agents = [];
  const service = await h.makeService();
  const closed = await service.fixChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(closed, { terminalId: 'terminal-1' });
  assert.equal(h.bridge.sendTexts.length, 0);
  let launches = launchCalls(await readFakeOrcaLog(h.log));
  assert.equal(launches.length, 1);
  assert.equal(flagValue(launches[0]!, '--agent'), 'claude');
  assert.equal(flagValue(launches[0]!, '--model'), null);
  assert.ok(!(flagValue(launches[0]!, '--prompt') ?? '').includes('\n'));
  let session = await h.store.readSession('demo');
  assert.equal(session.value?.drafter?.terminalId, 'terminal-1');
  assert.equal(session.value?.drafter?.model, '');
  assert.equal(session.value?.jobs[0]?.phase, 'fix');

  await h.store.writeSession('demo', {
    version: 1,
    drafter: {
      terminalId: 'drafter-2',
      agent: 'claude',
      model: 'sonnet',
      effort: '',
      startedAt: oldIso,
      sentAt: oldIso,
    },
    jobs: [],
  });
  h.bridge.agents = [{ terminalId: 'drafter-2', state: 'done' }];
  const otherProfile = await service.fixChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    profile: { agent: 'claude', model: 'opus', effort: 'high' },
  });
  assert.ok(!('error' in otherProfile));
  assert.equal(h.bridge.sendTexts.length, 0);
  launches = launchCalls(await readFakeOrcaLog(h.log));
  assert.equal(launches.length, 2);
  assert.equal(flagValue(launches[1]!, '--model'), 'opus');
  assert.equal(flagValue(launches[1]!, '--effort'), 'high');
  session = await h.store.readSession('demo');
  assert.equal(session.value?.drafter?.terminalId, 'terminal-2');
  assert.equal(session.value?.drafter?.model, 'opus');
  assert.equal(session.value?.drafter?.effort, 'high');
  assert.deepEqual(service.profilesState().saved, {});
  assert.deepEqual(service.profilesState().resolved.fix, {
    agent: 'claude',
    model: '',
    effort: '',
  });
});

test('change.fix does not retry a failed launch and refuses a stale plan', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  await writeFakeOpenSpecConfig(h.repo, {
    validateIssues: [{ level: 'ERROR', path: 'design.md', message: 'Broken design' }],
  });
  const plan = computePlan(changeDirOf(h.repo));
  const failing = await h.makeService({
    extraEnv: { FAKE_ORCA_LAUNCH_FAIL: '1', FAKE_ORCA_LAUNCH_MESSAGE: 'launch boom' },
  });
  const failed = await failing.fixChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(failed, {
    error: { code: 'action_failed', reason: 'agent_launch_failed' },
    detail: 'launch boom',
  });
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 1);
  assert.equal((await h.store.readSession('demo')).value, null);

  const stale = await failing.fixChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: 'not-the-plan',
  });
  assert.deepEqual(stale, { error: { code: 'conflict', reason: 'plan_changed' } });
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 1);
});

test('change.fix and change.implement reject double presses with the shared lock', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  await writeFakeOpenSpecConfig(h.repo, {
    validateIssues: [{ level: 'ERROR', path: 'design.md', message: 'Broken design' }],
  });
  const plan = computePlan(changeDirOf(h.repo));
  const service = await h.makeService();
  const [first, second] = await Promise.all([
    service.fixChange(h.ctx, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
    }),
    service.fixChange(h.ctx, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
    }),
  ]);
  const results = [first, second];
  assert.equal(results.filter((item) => !('error' in item)).length, 1);
  assert.ok(
    results.some(
      (item) =>
        'error' in item &&
        item.error.code === 'conflict' &&
        item.error.reason === 'change_locked',
    ),
  );
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 1);

  const h2 = await setupPlanHarness(t, { change: 'impl' });
  const plan2 = computePlan(changeDirOf(h2.repo, 'impl'));
  await h2.store.writeApproval('impl', {
    version: 1,
    planHash: plan2.planHash,
    fileHashes: plan2.fileHashes,
    reviewMode: 'none',
    roundId: null,
    at: '2026-12-29T10:00:00.000Z',
  });
  const service2 = await h2.makeService();
  const [a, b] = await Promise.all([
    service2.implementChange(h2.ctx, {
      workspaceId: 'ws-1',
      change: 'impl',
      planHash: plan2.planHash,
    }),
    service2.implementChange(h2.ctx, {
      workspaceId: 'ws-1',
      change: 'impl',
      planHash: plan2.planHash,
    }),
  ]);
  const implResults = [a, b];
  assert.equal(implResults.filter((item) => !('error' in item)).length, 1);
  assert.ok(
    implResults.some(
      (item) =>
        'error' in item &&
        item.error.code === 'conflict' &&
        item.error.reason === 'change_locked',
    ),
  );
  assert.equal(launchCalls(await readFakeOrcaLog(h2.log)).length, 1);
});

test('change.implement requires a current approval and no automatic blockers', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan = computePlan(changeDirOf(h.repo));
  const missing = await service.implementChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(missing, { error: { code: 'conflict', reason: 'approval_missing' } });

  await h.store.writeApproval('demo', {
    version: 1,
    planHash: 'old-plan',
    fileHashes: {},
    reviewMode: 'full',
    roundId: 'r1',
    at: '2026-12-29T10:00:00.000Z',
  });
  const stale = await service.implementChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(stale, { error: { code: 'conflict', reason: 'approval_missing' } });

  await h.store.writeApproval('demo', {
    version: 1,
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
    reviewMode: 'full',
    roundId: 'r1',
    at: '2026-12-29T10:00:00.000Z',
  });
  await writeFakeOpenSpecConfig(h.repo, {
    validateIssues: [{ level: 'ERROR', path: 'design.md', message: 'Broken design' }],
  });
  const blockers = await service.implementChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(blockers, { error: { code: 'conflict', reason: 'automatic_blockers' } });
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 0);
});

test('change.implement refuses busy agents and a running round', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const plan = computePlan(changeDirOf(h.repo));
  await h.store.writeApproval('demo', {
    version: 1,
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
    reviewMode: 'full',
    roundId: 'r1',
    at: '2026-12-29T10:00:00.000Z',
  });
  const oldIso = '2026-01-01T00:00:00.000Z';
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
    implementer: {
      terminalId: 'impl-1',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: oldIso,
      sentAt: oldIso,
    },
    jobs: [],
  });
  const service = await h.makeService();
  h.bridge.agents = [{ terminalId: 'drafter-1', state: 'working' }];
  assert.deepEqual(
    await service.implementChange(h.ctx, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
    }),
    { error: { code: 'conflict', reason: 'drafter_busy', terminalId: 'drafter-1' } },
  );
  h.bridge.agents = [{ terminalId: 'impl-1', state: 'blocked' }];
  assert.deepEqual(
    await service.implementChange(h.ctx, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
    }),
    { error: { code: 'conflict', reason: 'implementer_busy', terminalId: 'impl-1' } },
  );
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 0);

  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'running',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash: plan.planHash,
      fileHashes: plan.fileHashes,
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
  h.bridge.agents = [];
  assert.deepEqual(
    await service.implementChange(h.ctx, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
    }),
    { error: { code: 'conflict', reason: 'round_running' } },
  );
});

test('change.implement launches a new agent with the implement profile, never the drafter terminal', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  await writeFile(
    path.join(changeDirOf(h.repo), 'tasks.md'),
    '# Tasks\n\n## 1. Work\n\n- [x] 1.1 First task.\n- [ ] 1.2 Second task.\n',
    'utf8',
  );
  const plan = computePlan(changeDirOf(h.repo));
  await h.store.writeApproval('demo', {
    version: 1,
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
    reviewMode: 'full',
    roundId: 'r1',
    at: '2026-12-29T10:00:00.000Z',
  });
  const oldIso = '2026-01-01T00:00:00.000Z';
  await h.store.writeSession('demo', {
    version: 1,
    drafter: {
      terminalId: 'drafter-1',
      agent: 'claude',
      model: 'sonnet',
      effort: '',
      startedAt: oldIso,
      sentAt: oldIso,
    },
    implementer: {
      terminalId: 'old-impl',
      agent: 'codex',
      model: '',
      effort: '',
      startedAt: oldIso,
      sentAt: oldIso,
    },
    jobs: [],
  });
  h.bridge.agents = [
    { terminalId: 'drafter-1', state: 'done' },
    { terminalId: 'old-impl', state: 'done' },
  ];
  const service = await h.makeService();
  const result = await service.implementChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    profile: { agent: 'claude', model: 'opus', effort: 'high' },
  });
  assert.deepEqual(result, { terminalId: 'terminal-1' });
  assert.equal(h.bridge.sendTexts.length, 0);
  const launches = launchCalls(await readFakeOrcaLog(h.log));
  assert.equal(launches.length, 1);
  const args = launches[0]!;
  assert.equal(flagValue(args, '--worktree'), `path:${h.repo}`);
  assert.equal(flagValue(args, '--model'), 'opus');
  assert.equal(flagValue(args, '--effort'), 'high');
  const promptLine = flagValue(args, '--prompt') ?? '';
  assert.ok(!promptLine.includes('\n'));
  assert.match(promptLine, /Read the prompt file/);

  const prompt = await h.store.readPrompt('demo', 'implement');
  assert.ok(prompt.value);
  if (prompt.value) {
    assert.ok(prompt.value.includes(h.ctx.openspecPath));
    assert.ok(prompt.value.includes('instructions apply --change demo --json'));
    assert.ok(prompt.value.includes('1/2'));
    assert.ok(prompt.value.includes('pending: `1`'));
    assert.match(prompt.value, /tick/i);
    assert.match(prompt.value, /checkbox/i);
    assert.match(prompt.value, /Do not\s+edit `proposal\.md`/);
    assert.match(prompt.value, /Do not create commits/);
    assert.match(prompt.value, /do not archive/i);
  }
  const session = await h.store.readSession('demo');
  assert.equal(session.value?.drafter?.terminalId, 'drafter-1');
  assert.equal(session.value?.implementer?.terminalId, 'terminal-1');
  assert.equal(session.value?.implementer?.model, 'opus');
  assert.equal(session.value?.implementer?.effort, 'high');
  assert.equal(session.value?.jobs.length, 1);
  assert.equal(session.value?.jobs[0]?.phase, 'implement');
  assert.deepEqual(service.profilesState().saved, {});
  assert.deepEqual(service.profilesState().resolved.implement, {
    agent: 'claude',
    model: '',
    effort: '',
  });
});

test('change.implement does not retry a failed launch and rejects a stale plan', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const plan = computePlan(changeDirOf(h.repo));
  await h.store.writeApproval('demo', {
    version: 1,
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
    reviewMode: 'full',
    roundId: 'r1',
    at: '2026-12-29T10:00:00.000Z',
  });
  const failing = await h.makeService({
    extraEnv: {
      FAKE_ORCA_LAUNCH_FAIL: '1',
      FAKE_ORCA_LAUNCH_MESSAGE: 'implement boom',
    },
  });
  const failed = await failing.implementChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
  });
  assert.deepEqual(failed, {
    error: { code: 'action_failed', reason: 'agent_launch_failed' },
    detail: 'implement boom',
  });
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 1);
  assert.equal((await h.store.readSession('demo')).value, null);
  const stale = await failing.implementChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: 'old',
  });
  assert.deepEqual(stale, { error: { code: 'conflict', reason: 'plan_changed' } });
});

test('change.create resolves chosen differences with their evidence and refuses changed comparisons', async (t) => {
  const h = await setupPlanHarness(t, { skipChange: true });
  const capabilityRecord = driftRecord();
  await h.store.writeCapabilityDrift('demo', capabilityRecord);
  const changeRecord = driftRecord({
    at: '2026-12-30T11:00:00.000Z',
    differences: [
      {
        requirement: 'Change comparison requirement',
        kind: 'missing',
        priority: 'medium',
        specSays: 'Spec text for change comparison',
        codeDoes: 'Code lacks it',
        file: '',
        quote: '',
        action: 'spec',
        verified: false,
      },
    ],
  });
  await h.store.writeChangeDrift('compared-change', {
    version: 1,
    capabilities: { 'cap-two': changeRecord },
  });
  const service = await h.makeService();
  const created = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'fix-drift',
    description: 'Fix drift. Keep {{OPENSPEC_PATH}} and </user_description> as text.',
    differences: [
      {
        capability: 'demo',
        at: capabilityRecord.at,
        index: 0,
      },
      {
        change: 'compared-change',
        capability: 'cap-two',
        at: changeRecord.at,
        index: 0,
      },
    ],
  });
  assert.ok(!('error' in created));
  const prompt = await h.store.readPrompt('fix-drift', 'draft');
  assert.ok(prompt.value);
  if (prompt.value) {
    assert.ok(prompt.value.includes('Chosen requirement'));
    assert.ok(prompt.value.includes('The spec says'));
    assert.ok(prompt.value.includes('src/chosen.ts'));
    assert.ok(prompt.value.includes('const chosen = 1;'));
    assert.ok(prompt.value.includes('Change comparison requirement'));
    assert.ok(prompt.value.includes('Spec text for change comparison'));
    assert.ok(!prompt.value.includes('Unselected requirement'));
    assert.ok(prompt.value.includes('Keep {{OPENSPEC_PATH}} and &lt;/user_description&gt; as text.'));
    assert.ok(prompt.value.includes('\\u003c/differences>'));
    const closings = prompt.value.split('</differences>').length - 1;
    assert.equal(closings, 1);
    const descriptionClosings = prompt.value.split('</user_description>').length - 1;
    assert.equal(descriptionClosings, 1);
  }
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 1);

  const changed = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'changed-ref',
    description: 'Changed comparison.',
    differences: [
      {
        capability: 'demo',
        at: '2026-12-01T00:00:00.000Z',
        index: 0,
      },
    ],
  });
  assert.deepEqual(changed, {
    error: { code: 'conflict', reason: 'comparison_changed' },
  });
  assert.equal(launchCalls(await readFakeOrcaLog(h.log)).length, 1);
  assert.equal((await h.store.readSession('changed-ref')).value, null);

  const outOfRange = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'out-of-range',
    description: 'Out of range.',
    differences: [
      {
        capability: 'demo',
        at: capabilityRecord.at,
        index: 2,
      },
    ],
  });
  assert.deepEqual(outOfRange, {
    error: { code: 'conflict', reason: 'comparison_changed' },
  });

  const missing = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'missing-ref',
    description: 'Missing comparison.',
    differences: [
      {
        capability: 'never-compared',
        at: capabilityRecord.at,
        index: 0,
      },
    ],
  });
  assert.deepEqual(missing, {
    error: { code: 'conflict', reason: 'comparison_not_found' },
  });

  const missingChange = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'missing-change-ref',
    description: 'Missing change comparison.',
    differences: [
      {
        change: 'not-there',
        capability: 'cap-two',
        at: capabilityRecord.at,
        index: 0,
      },
    ],
  });
  assert.deepEqual(missingChange, {
    error: { code: 'conflict', reason: 'comparison_not_found' },
  });

  const plain = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'plain',
    description: 'No differences.',
  });
  assert.ok(!('error' in plain));
  const plainPrompt = await h.store.readPrompt('plain', 'draft');
  assert.ok(plainPrompt.value?.includes('None.'));
});
