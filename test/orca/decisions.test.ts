import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkFindingKey, reviewerFindingKey } from '../../src/core/findings.ts';
import { computePlan } from '../../src/core/plan.ts';
import { approvePlan, decideFinding, loadChangeState } from '../../src/decisions.ts';
import { withEnv } from '../helpers/temp.ts';
import { waitFor, writeFakeOpenSpecConfig } from '../helpers/orca.ts';
import {
  REVIEWER_A,
  REVIEWER_B,
  makeDecision,
  makeDecisions,
  makeFinding,
  makeRound,
  setupPlanHarness,
} from '../helpers/plan-actions.ts';

const OLD = '2026-01-01T00:00:00.000Z';
const QUOTE = 'Demo decision.';

function changeDirOf(repo: string, change = 'demo'): string {
  return path.join(repo, 'openspec', 'changes', change);
}

test('finding.decide accepts, dismisses with a reason, undoes and stores the decision fields', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan = computePlan(changeDirOf(h.repo));
  const key = reviewerFindingKey('design.md', QUOTE);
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

  const missingReason = await decideFinding(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    key,
    decision: 'dismissed',
    reason: '   ',
  });
  assert.deepEqual(missingReason, {
    error: { code: 'invalid_params', reason: 'decision_reason_required' },
  });
  assert.equal((await h.store.readDecisions('demo')).value, null);

  const dismissed = await decideFinding(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    key,
    decision: 'dismissed',
    reason: 'Style choice',
  });
  assert.deepEqual(dismissed, { ok: true });
  const stored = (await h.store.readDecisions('demo')).value;
  const record = stored?.decisions[key];
  assert.ok(record);
  assert.equal(record.decision, 'dismissed');
  assert.equal(record.reason, 'Style choice');
  assert.equal(record.severity, 'major');
  assert.deepEqual(record.reviewers, [REVIEWER_A]);
  assert.equal(record.planHash, plan.planHash);
  assert.equal(record.roundId, 'r1');
  assert.ok(!Number.isNaN(Date.parse(record.at)));

  const undo = await decideFinding(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    key,
    decision: null,
  });
  assert.deepEqual(undo, { ok: true });
  assert.deepEqual((await h.store.readDecisions('demo')).value?.decisions, {});

  const accepted = await decideFinding(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    key,
    decision: 'accepted',
  });
  assert.deepEqual(accepted, { ok: true });
  assert.equal((await h.store.readDecisions('demo')).value?.decisions[key]?.decision, 'accepted');

  const wrongHash = await decideFinding(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: 'not-the-plan',
    key,
    decision: 'accepted',
  });
  assert.deepEqual(wrongHash, { error: { code: 'conflict', reason: 'plan_changed' } });

  const missingFinding = await decideFinding(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    key: reviewerFindingKey('design.md', 'not there'),
    decision: 'accepted',
  });
  assert.deepEqual(missingFinding, { error: { code: 'conflict', reason: 'finding_not_found' } });
});

test('automatic blockers cannot be dismissed and a running round refuses decisions', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  await writeFakeOpenSpecConfig(h.repo, {
    validateIssues: [{ level: 'ERROR', path: 'design.md', message: 'Broken' }],
  });
  const plan = computePlan(changeDirOf(h.repo));
  const blockerKey = checkFindingKey(
    'validate.error',
    JSON.stringify(['ERROR', 'design.md', 'Broken']),
  );

  const blocked = await decideFinding(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    key: blockerKey,
    decision: 'dismissed',
    reason: 'Ignore it',
  });
  assert.deepEqual(blocked, { error: { code: 'conflict', reason: 'finding_not_dismissable' } });
  assert.equal((await h.store.readDecisions('demo')).value, null);

  const state = await loadChangeState(h.ctx, 'demo');
  assert.equal(state.ok, true);
  if (state.ok) {
    const blocker = state.state.findings.findings.find((item) => item.finding.key === blockerKey);
    assert.equal(blocker?.status, 'accepted');
    assert.equal(blocker?.autoAccepted, true);
    assert.equal(state.state.findings.hasAutoBlockers, true);
  }

  const key = blockerKey;
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'running',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash: plan.planHash,
      fileHashes: plan.fileHashes,
      status: 'running',
      finishedAt: null,
      reviewers: [{ ...(makeRound({
        id: 'tmp',
        startedAt: OLD,
        planHash: plan.planHash,
        fileHashes: plan.fileHashes,
      }).reviewers[0]!), status: 'running' }],
    }),
  );
  const duringRound = await decideFinding(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    key,
    decision: 'accepted',
  });
  assert.deepEqual(duringRound, { error: { code: 'conflict', reason: 'round_running' } });
  const approveDuringRound = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    unreviewed: true,
  });
  assert.deepEqual(approveDuringRound, { error: { code: 'conflict', reason: 'round_running' } });
});

test('dismissals are inherited and accepted findings survive unrelated edits', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan1 = computePlan(changeDirOf(h.repo));
  const key = reviewerFindingKey('design.md', QUOTE);
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r1',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash: plan1.planHash,
      fileHashes: plan1.fileHashes,
      findings: [makeFinding({ key, severity: 'major' })],
    }),
  );
  assert.deepEqual(
    await decideFinding(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan1.planHash,
      key,
      decision: 'dismissed',
      reason: 'Style choice',
    }),
    { ok: true },
  );

  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r2',
      startedAt: '2026-12-29T11:00:00.000Z',
      planHash: plan1.planHash,
      fileHashes: plan1.fileHashes,
      findings: [makeFinding({ key, severity: 'major' })],
    }),
  );
  let loaded = await loadChangeState(h.ctx, 'demo');
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    const current = loaded.state.findings.findings.find((item) => item.finding.key === key);
    assert.equal(current?.status, 'dismissed');
    assert.equal(current?.decision?.reason, 'Style choice');
    assert.equal(loaded.state.findings.pending, 0);
  }

  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r3',
      startedAt: '2026-12-29T12:00:00.000Z',
      planHash: plan1.planHash,
      fileHashes: plan1.fileHashes,
      findings: [makeFinding({ key, severity: 'blocker' })],
    }),
  );
  loaded = await loadChangeState(h.ctx, 'demo');
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    const current = loaded.state.findings.findings.find((item) => item.finding.key === key);
    assert.equal(current?.status, 'pending');
    assert.equal(current?.decision, null);
    assert.equal(current?.previousDecision?.reason, 'Style choice');
  }

  const designPath = path.join(changeDirOf(h.repo), 'design.md');
  const acceptedKey = reviewerFindingKey('design.md', QUOTE);
  assert.deepEqual(
    await decideFinding(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan1.planHash,
      key: acceptedKey,
      decision: 'accepted',
    }),
    { ok: true },
  );
  await writeFile(designPath, '# Design\n\nDemo decision.\n\nAnother line.\n', 'utf8');
  const plan2 = computePlan(changeDirOf(h.repo));
  loaded = await loadChangeState(h.ctx, 'demo');
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    const current = loaded.state.findings.findings.find((item) => item.finding.key === acceptedKey);
    assert.equal(current?.status, 'accepted');
    assert.equal(current?.carried, true);
    assert.equal(loaded.state.findings.accepted, 1);
  }
  const refused = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan2.planHash,
    unreviewed: false,
  });
  assert.deepEqual(refused, { error: { code: 'conflict', reason: 'accepted_findings' } });
});

test('a later round with another reviewer or a new quote behaves as specified', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan = computePlan(changeDirOf(h.repo));
  const key = reviewerFindingKey('design.md', QUOTE);
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r1',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash: plan.planHash,
      fileHashes: plan.fileHashes,
      findings: [makeFinding({ key, severity: 'major' })],
    }),
  );
  assert.deepEqual(
    await decideFinding(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
      key,
      decision: 'dismissed',
      reason: 'Dismissed before',
    }),
    { ok: true },
  );
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r2',
      startedAt: '2026-12-29T11:00:00.000Z',
      planHash: plan.planHash,
      fileHashes: plan.fileHashes,
      findings: [
        makeFinding({
          key,
          severity: 'major',
          reports: [{ reviewer: REVIEWER_B, problem: 'Another voice', suggestion: 'Look' }],
        }),
      ],
    }),
  );
  let loaded = await loadChangeState(h.ctx, 'demo');
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    const current = loaded.state.findings.findings.find((item) => item.finding.key === key);
    assert.equal(current?.status, 'pending');
    assert.equal(current?.previousDecision?.reason, 'Dismissed before');
  }

  const newKey = reviewerFindingKey('design.md', 'Different sentence in the plan.');
  await writeFile(
    path.join(changeDirOf(h.repo), 'design.md'),
    '# Design\n\nDemo decision.\n\nDifferent sentence in the plan.\n',
    'utf8',
  );
  const plan2 = computePlan(changeDirOf(h.repo));
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r3',
      startedAt: '2026-12-29T12:00:00.000Z',
      planHash: plan2.planHash,
      fileHashes: plan2.fileHashes,
      findings: [
        makeFinding({
          key: newKey,
          quote: 'Different sentence in the plan.',
          severity: 'nit',
        }),
      ],
    }),
  );
  loaded = await loadChangeState(h.ctx, 'demo');
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    assert.equal(loaded.state.findings.findings.length, 1);
    assert.equal(loaded.state.findings.findings[0]?.finding.key, newKey);
    assert.equal(loaded.state.findings.findings[0]?.status, 'pending');
    assert.equal(loaded.state.findings.findings[0]?.previousDecision, null);
  }
});

test('accepted unverified findings stay accepted and corrected quotes stop counting', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan1 = computePlan(changeDirOf(h.repo));
  const quote = 'A quote that is not in the plan';
  const key = reviewerFindingKey('proposal.md', quote);
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r1',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash: plan1.planHash,
      fileHashes: plan1.fileHashes,
      findings: [
        makeFinding({
          key,
          file: 'proposal.md',
          quote,
          verified: false,
          severity: 'major',
        }),
      ],
    }),
  );
  assert.deepEqual(
    await decideFinding(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan1.planHash,
      key,
      decision: 'accepted',
      reason: 'Might be real',
    }),
    { ok: true },
  );
  await writeFile(
    path.join(changeDirOf(h.repo), 'proposal.md'),
    `${await readFile(path.join(changeDirOf(h.repo), 'proposal.md'), 'utf8')}\nNote.\n`,
    'utf8',
  );
  const plan2 = computePlan(changeDirOf(h.repo));
  let loaded = await loadChangeState(h.ctx, 'demo');
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    const current = loaded.state.findings.findings.find((item) => item.finding.key === key);
    assert.equal(current?.status, 'accepted');
    assert.equal(current?.carried, true);
    assert.equal(current?.finding.verified, false);
  }
  assert.deepEqual(
    await decideFinding(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan2.planHash,
      key,
      decision: null,
    }),
    { ok: true },
  );

  // A verified accepted finding stops counting once its quote disappears.
  const verifiedKey = reviewerFindingKey('design.md', QUOTE);
  await writeFile(
    path.join(changeDirOf(h.repo), 'design.md'),
    '# Design\n\nDemo decision.\n\nRemove me soon.\n',
    'utf8',
  );
  const plan3 = computePlan(changeDirOf(h.repo));
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r2',
      startedAt: '2026-12-29T11:00:00.000Z',
      planHash: plan3.planHash,
      fileHashes: plan3.fileHashes,
      findings: [makeFinding({ key: verifiedKey, severity: 'major' })],
    }),
  );
  assert.deepEqual(
    await decideFinding(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan3.planHash,
      key: verifiedKey,
      decision: 'accepted',
    }),
    { ok: true },
  );
  await writeFile(
    path.join(changeDirOf(h.repo), 'design.md'),
    '# Design\n\nThe quoted text is gone.\n',
    'utf8',
  );
  loaded = await loadChangeState(h.ctx, 'demo');
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    assert.equal(loaded.state.findings.findings.length, 0);
    assert.equal(loaded.state.findings.accepted, 0);
  }
});

test('changing a decision on an approved plan withdraws the approval', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan = computePlan(changeDirOf(h.repo));
  const key = reviewerFindingKey('design.md', QUOTE);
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
        severity: 'major',
        reviewers: [REVIEWER_A],
        planHash: plan.planHash,
        roundId: 'r1',
      }),
    }),
  );
  await h.store.writeApproval('demo', {
    version: 1,
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
    reviewMode: 'full',
    roundId: 'r1',
    at: '2026-12-29T10:05:00.000Z',
  });
  assert.deepEqual(
    await decideFinding(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
      key,
      decision: 'accepted',
    }),
    { ok: true },
  );
  assert.equal((await h.store.readApproval('demo')).value, null);

  await h.store.writeApproval('demo', {
    version: 1,
    planHash: plan.planHash,
    fileHashes: plan.fileHashes,
    reviewMode: 'full',
    roundId: 'r1',
    at: '2026-12-29T10:05:00.000Z',
  });
  assert.deepEqual(
    await decideFinding(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
      key,
      decision: null,
    }),
    { ok: true },
  );
  assert.equal((await h.store.readApproval('demo')).value, null);
});

test('plan.approve records the review mode, date and hashes and stays valid when tasks are ticked', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan = computePlan(changeDirOf(h.repo));
  const key = reviewerFindingKey('design.md', QUOTE);
  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r1',
      mode: 'full',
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
  const approved = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    unreviewed: false,
  });
  assert.deepEqual(approved, { ok: true });
  const approval = (await h.store.readApproval('demo')).value;
  assert.ok(approval);
  if (approval) {
    assert.equal(approval.planHash, plan.planHash);
    assert.deepEqual(approval.fileHashes, plan.fileHashes);
    assert.equal(approval.reviewMode, 'full');
    assert.equal(approval.roundId, 'r1');
    assert.ok(!Number.isNaN(Date.parse(approval.at)));
  }

  await writeFile(
    path.join(changeDirOf(h.repo), 'tasks.md'),
    '# Tasks\n\n## 1. Work\n\n- [x] 1.1 Do the work.\n',
    'utf8',
  );
  const afterTick = computePlan(changeDirOf(h.repo));
  assert.equal(afterTick.planHash, plan.planHash);
  assert.deepEqual((await h.store.readApproval('demo')).value, approval);

  await writeFile(
    path.join(changeDirOf(h.repo), 'specs', 'demo', 'spec.md'),
    '# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: Demo\nThe system SHALL change.\n',
    'utf8',
  );
  const afterEdit = computePlan(changeDirOf(h.repo));
  assert.notEqual(afterEdit.planHash, plan.planHash);
  assert.notEqual((await h.store.readApproval('demo')).value?.planHash, afterEdit.planHash);
});

test('plan.approve refuses pending, accepted, automatic, incomplete and unreviewed plans', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan = computePlan(changeDirOf(h.repo));
  const key = reviewerFindingKey('design.md', QUOTE);

  const unreviewed = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    unreviewed: false,
  });
  assert.deepEqual(unreviewed, {
    error: { code: 'conflict', reason: 'unreviewed_confirmation_required' },
  });
  assert.equal((await h.store.readApproval('demo')).value, null);
  assert.deepEqual(
    await approvePlan(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
      unreviewed: true,
    }),
    { ok: true },
  );
  const none = (await h.store.readApproval('demo')).value;
  assert.equal(none?.reviewMode, 'none');
  assert.equal(none?.roundId, null);

  await h.store.writeRound(
    'demo',
    makeRound({
      id: 'r1',
      mode: 'quick',
      startedAt: '2026-12-29T10:00:00.000Z',
      planHash: plan.planHash,
      fileHashes: plan.fileHashes,
      findings: [makeFinding({ key })],
    }),
  );
  const pending = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    unreviewed: true,
  });
  assert.deepEqual(pending, { error: { code: 'conflict', reason: 'pending_findings' } });

  await h.store.writeDecisions(
    'demo',
    makeDecisions({
      [key]: makeDecision({
        decision: 'accepted',
        reason: '',
        planHash: plan.planHash,
        roundId: 'r1',
      }),
    }),
  );
  const accepted = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    unreviewed: true,
  });
  assert.deepEqual(accepted, { error: { code: 'conflict', reason: 'accepted_findings' } });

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
  await writeFakeOpenSpecConfig(h.repo, {
    validateIssues: [{ level: 'ERROR', path: 'design.md', message: 'Broken' }],
  });
  const autoBlockers = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    unreviewed: true,
  });
  assert.deepEqual(autoBlockers, { error: { code: 'conflict', reason: 'automatic_blockers' } });

  await writeFakeOpenSpecConfig(h.repo, {});
  const quick = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: plan.planHash,
    unreviewed: false,
  });
  assert.deepEqual(quick, { ok: true });
  assert.equal((await h.store.readApproval('demo')).value?.reviewMode, 'quick');
});

test('plan.approve refuses incomplete plans and failed validation with its detail', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();

  await writeFakeOpenSpecConfig(h.repo, {
    failCommand: 'validate',
    failMessage: 'validate boom',
  });
  const current = computePlan(changeDirOf(h.repo));
  const failed = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: current.planHash,
    unreviewed: true,
  });
  assert.deepEqual(failed, {
    error: { code: 'conflict', reason: 'validation_failed' },
    detail: 'validate boom',
  });
  assert.equal((await h.store.readApproval('demo')).value, null);

  await writeFakeOpenSpecConfig(h.repo, { validateValid: false });
  const invalid = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: current.planHash,
    unreviewed: true,
  });
  assert.deepEqual(invalid, { error: { code: 'conflict', reason: 'validation_failed' } });

  await writeFakeOpenSpecConfig(h.repo, {});
  // Remove a required artifact so status reports it as ready.
  await (await import('node:fs/promises')).rm(path.join(changeDirOf(h.repo), 'design.md'));
  const incomplete = computePlan(changeDirOf(h.repo));
  const incompleteResult = await approvePlan(h.ctx, service, {
    workspaceId: 'ws-1',
    change: 'demo',
    planHash: incomplete.planHash,
    unreviewed: true,
  });
  assert.deepEqual(incompleteResult, { error: { code: 'conflict', reason: 'plan_incomplete' } });
});

test('plan.approve notices a plan that changes while the checks run', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const plan = computePlan(changeDirOf(h.repo));
  await writeFakeOpenSpecConfig(h.repo, { trace: true, delayMs: 80 });
  const cliLog = path.join(h.root, 'openspec.log');
  await withEnv({ FAKE_CLI_LOG: cliLog }, async () => {
    const approval = approvePlan(h.ctx, service, {
      workspaceId: 'ws-1',
      change: 'demo',
      planHash: plan.planHash,
      unreviewed: true,
    });
    await waitFor(
      async () => {
        try {
          const text = await readFile(cliLog, 'utf8');
          return text
            .split('\n')
            .filter((line) => line.trim() !== '')
            .some((line) => {
              const entry = JSON.parse(line) as { phase?: string; args?: string[] };
              return entry.phase === 'start' && entry.args?.[0] === 'validate';
            });
        } catch {
          return false;
        }
      },
      { timeoutMs: 5_000 },
    );
    await writeFile(
      path.join(changeDirOf(h.repo), 'design.md'),
      '# Design\n\nDemo decision.\n\nChanged during checks.\n',
      'utf8',
    );
    const result = await approval;
    assert.deepEqual(result, { error: { code: 'conflict', reason: 'plan_changed' } });
  });
  assert.equal((await h.store.readApproval('demo')).value, null);
});

test('exposed lock and agent busy helpers are shared and idempotent', async (t) => {
  const h = await setupPlanHarness(t, { change: 'demo' });
  const service = await h.makeService();
  const release = service.tryLockChange(h.repo, 'demo');
  assert.ok(release);
  if (release) {
    assert.equal(service.tryLockChange(h.repo, 'demo'), null);
    release();
    release();
  }
  const again = service.tryLockChange(h.repo, 'demo');
  assert.ok(again);
  again?.();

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
    h.bridge.agents = [{ terminalId: 'drafter-1', state }];
    const busy = await service.agentBusy(h.ctx, 'demo');
    assert.deepEqual(busy, {
      error: { code: 'conflict', reason: 'drafter_busy', terminalId: 'drafter-1' },
    });
  }
  h.bridge.agents = [
    { terminalId: 'drafter-1', state: 'done' },
    { terminalId: 'impl-1', state: 'working' },
  ];
  assert.deepEqual(await service.agentBusy(h.ctx, 'demo'), {
    error: { code: 'conflict', reason: 'implementer_busy', terminalId: 'impl-1' },
  });
  h.bridge.agents = [
    { terminalId: 'drafter-1', state: 'done' },
    { terminalId: 'impl-1', state: 'done' },
  ];
  assert.equal(await service.agentBusy(h.ctx, 'demo'), null);
  h.bridge.failAgents = true;
  assert.deepEqual(await service.agentBusy(h.ctx, 'demo'), {
    error: { code: 'unavailable', reason: 'workspace_unavailable' },
  });
});
