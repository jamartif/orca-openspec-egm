import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeStage,
  countStatusBar,
  countsInStatusBar,
} from '../../src/core/stage.ts';
import type { StageInput } from '../../src/core/stage.ts';

const completeArtifacts = [
  { id: 'proposal', status: 'done' },
  { id: 'specs', status: 'done' },
  { id: 'design', status: 'done' },
  { id: 'tasks', status: 'done' },
];

function base(overrides: Partial<StageInput> = {}): StageInput {
  return {
    artifacts: completeArtifacts,
    roundRunning: false,
    hasFinishedRound: true,
    resumableRoundId: null,
    pendingFindings: 0,
    acceptedFindings: 0,
    approvalCurrent: false,
    automaticBlockers: 0,
    tasks: { total: 3, completed: 0 },
    agents: { drafter: 'done', implementer: 'done' },
    ...overrides,
  };
}

// Row 1: Borrador / Redacción
test('row drafting: an artifact not done or skipped', () => {
  for (const id of ['proposal', 'specs', 'design', 'tasks']) {
    const artifacts = completeArtifacts.map((artifact) =>
      artifact.id === id ? { ...artifact, status: 'ready' } : artifact,
    );
    const result = computeStage(base({ artifacts, roundRunning: true }));
    assert.equal(result.stage, 'drafting');
    assert.equal(result.action, 'continue_draft');
  }
  const missing = computeStage(
    base({ artifacts: [{ id: 'proposal', status: 'done' }] }),
  );
  assert.equal(missing.stage, 'drafting');
  const map = computeStage(
    base({
      artifacts: { proposal: 'done', specs: 'done', design: 'done', tasks: 'done' },
    }),
  );
  assert.notEqual(map.stage, 'drafting');
});

test('row drafting accepts specs skipped when the rest is done', () => {
  const result = computeStage(
    base({
      artifacts: completeArtifacts.map((artifact) =>
        artifact.id === 'specs' ? { ...artifact, status: 'skipped' } : artifact,
      ),
    }),
  );
  assert.equal(result.stage, 'to_approve');
});

// Row 2: Revisando
test('row reviewing: a round is running', () => {
  const result = computeStage(
    base({
      roundRunning: true,
      hasFinishedRound: false,
      pendingFindings: 1,
      acceptedFindings: 1,
      approvalCurrent: true,
      tasks: { total: 3, completed: 3 },
    }),
  );
  assert.equal(result.stage, 'reviewing');
  assert.equal(result.action, 'view_progress');
});

// Row 3: Listo para archivar
test('row ready_to_archive: current approval and all tasks marked', () => {
  const result = computeStage(
    base({
      approvalCurrent: true,
      tasks: { total: 3, completed: 3 },
    }),
  );
  assert.equal(result.stage, 'ready_to_archive');
  assert.equal(result.action, 'archive');
  assert.deepEqual(result.warnings, []);
});

// Row 4: Implementando
test('row implementing: current approval with some task marked', () => {
  const result = computeStage(
    base({
      approvalCurrent: true,
      tasks: { total: 3, completed: 1 },
    }),
  );
  assert.equal(result.stage, 'implementing');
  assert.equal(result.action, 'continue_implement');
});

test('row implementing: current approval and implementer working', () => {
  const result = computeStage(
    base({
      approvalCurrent: true,
      tasks: { total: 3, completed: 0 },
      agents: { drafter: 'done', implementer: 'working' },
    }),
  );
  assert.equal(result.stage, 'implementing');
  assert.equal(result.action, 'focus_terminal');
});

// Row 5: Aprobado
test('row approved: current approval without started tasks', () => {
  const result = computeStage(base({ approvalCurrent: true }));
  assert.equal(result.stage, 'approved');
  assert.equal(result.action, 'implement');
});

// Row 6: Por corregir (approval suspended by an automatic blocker)
test('row to_fix: current approval suspended by an automatic blocker', () => {
  const result = computeStage(
    base({
      approvalCurrent: true,
      automaticBlockers: 1,
      pendingFindings: 2,
      acceptedFindings: 0,
      tasks: { total: 3, completed: 3 },
    }),
  );
  assert.equal(result.stage, 'to_fix');
  assert.equal(result.action, 'fix');
  assert.deepEqual(result.warnings, ['approval_suspended']);
});

test('an approval suspended by automatic blockers is to_fix before to_review', () => {
  const result = computeStage(
    base({
      approvalCurrent: true,
      automaticBlockers: 2,
      hasFinishedRound: false,
    }),
  );
  assert.equal(result.stage, 'to_fix');
});

// Row 7: Por revisar
test('row to_review: no finished round for the current plan', () => {
  const result = computeStage(
    base({
      hasFinishedRound: false,
      pendingFindings: 3,
      acceptedFindings: 1,
    }),
  );
  assert.equal(result.stage, 'to_review');
  assert.equal(result.action, 'review');
});

test('row to_review: resumable interrupted or incomplete round', () => {
  const result = computeStage(
    base({ hasFinishedRound: false, resumableRoundId: 'round-1' }),
  );
  assert.equal(result.stage, 'to_review');
  assert.equal(result.action, 'resume_review');
});

// Row 8: Por decidir
test('row to_decide: pending findings count', () => {
  const result = computeStage(base({ pendingFindings: 2 }));
  assert.equal(result.stage, 'to_decide');
  assert.equal(result.action, 'view_findings');
});

// Row 9: Por corregir (accepted findings)
test('row to_fix: accepted current findings', () => {
  const result = computeStage(base({ acceptedFindings: 1 }));
  assert.equal(result.stage, 'to_fix');
  assert.equal(result.action, 'fix');
});

test('row to_fix: automatic blockers count as accepted current findings', () => {
  const result = computeStage(
    base({ automaticBlockers: 1, acceptedFindings: 0 }),
  );
  assert.equal(result.stage, 'to_fix');
});

// Row 10: Por aprobar
test('row to_approve: the rest', () => {
  const result = computeStage(base());
  assert.equal(result.stage, 'to_approve');
  assert.equal(result.action, 'approve');
  assert.deepEqual(result.warnings, []);
});

test('task marked without current approval warns and uses the review stage', () => {
  const result = computeStage(
    base({
      hasFinishedRound: false,
      approvalCurrent: false,
      tasks: { total: 3, completed: 1 },
    }),
  );
  assert.equal(result.stage, 'to_review');
  assert.deepEqual(result.warnings, ['implementation_without_approval']);

  const decided = computeStage(
    base({
      hasFinishedRound: false,
      approvalCurrent: false,
      tasks: { total: 3, completed: 0 },
      agents: { drafter: 'done', implementer: 'working' },
    }),
  );
  assert.equal(decided.stage, 'to_review');
  assert.equal(decided.action, 'focus_terminal');
  assert.deepEqual(decided.warnings, ['implementation_without_approval']);
});

test('a busy agent changes the main action to its terminal', () => {
  for (const state of ['working', 'blocked', 'waiting']) {
    const drafter = computeStage(
      base({ agents: { drafter: state, implementer: 'done' } }),
    );
    assert.equal(drafter.stage, 'to_approve');
    assert.equal(drafter.action, 'focus_terminal');

    const implementer = computeStage(
      base({ agents: { drafter: 'done', implementer: state } }),
    );
    assert.equal(implementer.action, 'focus_terminal');
  }
  const drafting = computeStage(
    base({
      artifacts: [{ id: 'proposal', status: 'draft' }],
      agents: { drafter: 'done' },
    }),
  );
  assert.equal(drafting.stage, 'drafting');
  assert.equal(drafting.action, 'continue_draft');
});

test('status bar counts only to_decide and to_approve', () => {
  assert.equal(countsInStatusBar('to_decide'), true);
  assert.equal(countsInStatusBar('to_approve'), true);
  assert.equal(countsInStatusBar('to_fix'), false);
  assert.equal(countsInStatusBar('to_review'), false);
  assert.equal(countsInStatusBar('approved'), false);
  assert.equal(
    countStatusBar([
      'drafting',
      'reviewing',
      'ready_to_archive',
      'implementing',
      'approved',
      'to_fix',
      'to_review',
      'to_decide',
      'to_approve',
    ]),
    2,
  );
});
