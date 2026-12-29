import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPREHENSION_RESPONSE_SCHEMA,
  REVIEW_RESPONSE_SCHEMA,
  canDismissFinding,
  checkFindingKey,
  convergence,
  currentFindings,
  dismissalInherits,
  dismissalRequiresReason,
  findingKey,
  groupFindings,
  isCleanRound,
  makeCheckFinding,
  reviewerFindingKey,
  reviewerId,
  validateReviewResponse,
  verifyQuote,
} from '../../src/core/findings.ts';
import type {
  DecisionRecord,
  DecisionsRecord,
  FindingRecord,
  RoundRecord,
  ReviewerRecord,
  Severity,
} from '../../src/core/store.ts';

const REVIEWER_A = reviewerId('critique', 'design_critic');
const REVIEWER_B = reviewerId('comprehension', 'comprehension');
const PLAN_HASH_1 = 'hash-1';
const PLAN_HASH_2 = 'hash-2';

function reviewerRecord(
  stage = 'critique',
  name = 'design_critic',
  overrides: Partial<ReviewerRecord> = {},
): ReviewerRecord {
  return {
    stage,
    name,
    cli: 'claude',
    model: 'sonnet',
    effort: '',
    status: 'finished',
    error: null,
    usage: null,
    summary: 'Summary',
    ...overrides,
  };
}

function makeFindingRecord(overrides: Partial<FindingRecord> = {}): FindingRecord {
  return {
    key: reviewerFindingKey('proposal.md', 'quoted text'),
    source: 'reviewer',
    severity: 'major',
    file: 'proposal.md',
    quote: 'quoted text',
    verified: true,
    reports: [{ reviewer: REVIEWER_A, problem: 'Problem', suggestion: 'Suggestion' }],
    ...overrides,
  };
}

function makeRound(overrides: Partial<RoundRecord> & { id: string; startedAt: string }): RoundRecord {
  return {
    version: 1,
    mode: 'full',
    planHash: PLAN_HASH_1,
    fileHashes: { 'proposal.md': 'abc' },
    status: 'finished',
    finishedAt: overrides.startedAt,
    reviewers: [reviewerRecord()],
    findings: [],
    ...overrides,
  };
}

function makeDecision(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    decision: 'dismissed',
    reason: 'Already considered',
    severity: 'major',
    reviewers: [REVIEWER_A],
    planHash: PLAN_HASH_1,
    roundId: 'round-1',
    at: '2026-12-29T10:00:00.000Z',
    ...overrides,
  };
}

function decisionsOf(map: Record<string, DecisionRecord>): DecisionsRecord {
  return { version: 1, decisions: map };
}

function severityResult(severity: Severity): FindingRecord {
  return makeFindingRecord({ severity });
}

test('reviewer response schemas are exported and runtime validation matches them', () => {
  assert.deepEqual(REVIEW_RESPONSE_SCHEMA.required, ['summary', 'findings']);
  assert.deepEqual(COMPREHENSION_RESPONSE_SCHEMA.required, [
    'summary',
    'findings',
    'whatThisProposes',
    'howTheSystemWorks',
  ]);
  const findingProps = REVIEW_RESPONSE_SCHEMA.properties.findings.items.properties;
  assert.deepEqual(findingProps.severity.enum, ['blocker', 'major', 'nit']);

  const valid = {
    summary: 'Looks fine',
    findings: [
      {
        severity: 'blocker',
        file: 'tasks.md',
        quote: '1.1 task',
        problem: 'Missing detail',
        suggestion: 'Explain it',
      },
    ],
  };
  assert.deepEqual(validateReviewResponse(valid), { ok: true, value: valid });

  assert.deepEqual(validateReviewResponse({ summary: 'none', findings: [] }), {
    ok: true,
    value: { summary: 'none', findings: [] },
  });

  const invalidCases: unknown[] = [
    null,
    [],
    { findings: [] },
    { summary: 'x' },
    { summary: 1, findings: [] },
    { summary: 'x', findings: {} },
    { summary: 'x', findings: [null] },
    { summary: 'x', findings: [{ severity: 'critical', file: 'a', quote: 'q', problem: 'p', suggestion: 's' }] },
    { summary: 'x', findings: [{ severity: 'nit', file: '', quote: 'q', problem: 'p', suggestion: 's' }] },
    { summary: 'x', findings: [{ severity: 'nit', file: 'a', quote: '   ', problem: 'p', suggestion: 's' }] },
    { summary: 'x', findings: [{ severity: 'nit', file: 'a', quote: 'q', problem: 1, suggestion: 's' }] },
    { summary: 'x', findings: [{ severity: 'nit', file: 'a', quote: 'q', problem: 'p' }] },
    {
      summary: 'x',
      findings: [
        { severity: 'nit', file: 'a', quote: 'q', problem: 'p', suggestion: 's', extra: true },
      ],
    },
    { summary: 'x', findings: [], extra: true },
  ];
  for (const value of invalidCases) {
    const result = validateReviewResponse(value);
    assert.equal(result.ok, false, `expected invalid: ${JSON.stringify(value)}`);
  }

  const comprehension = {
    summary: 'Understood',
    findings: [],
    whatThisProposes: 'A plugin',
    howTheSystemWorks: 'It runs reviewers',
  };
  assert.equal(validateReviewResponse(comprehension).ok, false);
  assert.deepEqual(validateReviewResponse(comprehension, { comprehension: true }), {
    ok: true,
    value: comprehension,
  });
  assert.equal(validateReviewResponse({ summary: 'x', findings: [] }, { comprehension: true }).ok, false);
  assert.equal(
    validateReviewResponse({ ...comprehension, whatThisProposes: 1 }, { comprehension: true }).ok,
    false,
  );
  assert.equal(validateReviewResponse({ ...comprehension, extra: 1 }).ok, false);
});

test('quotes are verified with whitespace normalised and invented quotes are not', () => {
  const plan = '# Plan\n\nEl sistema   guarda\nel estado en Git.\n\nOtra línea.\n';

  assert.equal(verifyQuote('El sistema guarda el estado en Git.', plan), true);
  assert.equal(verifyQuote('El sistema\n\tguarda el estado\n en Git.', plan), true);
  assert.equal(verifyQuote('El sistema guarda el estado en disco.', plan), false);
  assert.equal(verifyQuote('   ', plan), false);
  assert.equal(verifyQuote('', plan), false);

  const grouped = groupFindings(
    [
      {
        reviewer: REVIEWER_A,
        severity: 'blocker',
        file: 'proposal.md',
        quote: 'El sistema guarda\nel estado en Git.',
        problem: 'Problem',
        suggestion: 'Suggestion',
      },
      {
        reviewer: REVIEWER_B,
        severity: 'major',
        file: 'proposal.md',
        quote: 'El sistema guarda el estado en Marte.',
        problem: 'Invented',
        suggestion: 'Check it',
      },
    ],
    plan,
  );
  const verified = grouped.find((finding) => finding.reports[0]?.reviewer === REVIEWER_A);
  const invented = grouped.find((finding) => finding.reports[0]?.reviewer === REVIEWER_B);
  assert.equal(verified?.verified, true);
  assert.equal(invented?.verified, false);
});

test('finding keys normalise whitespace for reviewers and use code plus object for checks', () => {
  assert.equal(reviewerId('comprehension', 'comprehension'), 'comprehension:comprehension');
  assert.equal(
    reviewerFindingKey('proposal.md', 'one   two\nthree'),
    reviewerFindingKey(' proposal.md ', 'one two three'),
  );
  assert.notEqual(reviewerFindingKey('proposal.md', 'quote'), reviewerFindingKey('design.md', 'quote'));
  assert.notEqual(reviewerFindingKey('proposal.md', 'quote'), reviewerFindingKey('proposal.md', 'other'));
  assert.equal(checkFindingKey('validate', 'issue   one'), checkFindingKey('validate', 'issue one'));
  assert.notEqual(checkFindingKey('validate', 'issue'), checkFindingKey('requirements', 'issue'));
  assert.notEqual(findingKey({ source: 'reviewer', file: 'a', quote: 'x' }), findingKey({ source: 'check', code: 'a', object: 'x' }));
  assert.equal(
    findingKey({ source: 'check', code: 'validate', object: 'issue' }),
    checkFindingKey('validate', 'issue'),
  );
});

test('grouping a round keeps the highest severity and every report', () => {
  const grouped = groupFindings(
    [
      {
        reviewer: REVIEWER_A,
        severity: 'nit',
        file: 'proposal.md',
        quote: 'same quote',
        problem: 'A problem',
        suggestion: 'A suggestion',
      },
      {
        reviewer: REVIEWER_B,
        severity: 'blocker',
        file: 'proposal.md',
        quote: 'same   quote\n',
        problem: 'B problem',
        suggestion: 'B suggestion',
      },
      {
        reviewer: REVIEWER_A,
        severity: 'nit',
        file: 'design.md',
        quote: 'other',
        problem: 'Other problem',
        suggestion: 'Other suggestion',
      },
    ],
    'prefix same quote suffix other',
  );

  assert.equal(grouped.length, 2);
  const merged = grouped.find((finding) => finding.key === reviewerFindingKey('proposal.md', 'same quote'));
  assert.equal(merged?.severity, 'blocker');
  assert.equal(merged?.verified, true);
  assert.deepEqual(merged?.reports, [
    { reviewer: REVIEWER_A, problem: 'A problem', suggestion: 'A suggestion' },
    { reviewer: REVIEWER_B, problem: 'B problem', suggestion: 'B suggestion' },
  ]);
  const single = grouped.find((finding) => finding.key === reviewerFindingKey('design.md', 'other'));
  assert.equal(single?.severity, 'nit');
});

test('automatic findings can lack a quote, are always verified and blockers cannot be dismissed', () => {
  const check = makeCheckFinding({
    code: 'validate-error',
    object: 'proposal missing',
    severity: 'blocker',
    file: 'proposal.md',
    problem: 'Validation failed',
  });
  assert.equal(check.source, 'check');
  assert.equal(check.key, checkFindingKey('validate-error', 'proposal missing'));
  assert.equal(check.quote, '');
  assert.equal(check.verified, true);
  assert.deepEqual(check.reports, [
    { reviewer: 'validate-error', problem: 'Validation failed', suggestion: '' },
  ]);
  assert.equal(canDismissFinding(check), false);
  assert.equal(dismissalInherits(check, makeDecision({ severity: 'blocker' })), false);
  assert.equal(dismissalRequiresReason('blocker'), true);
  assert.equal(dismissalRequiresReason('major'), true);
  assert.equal(dismissalRequiresReason('nit'), false);
  assert.equal(canDismissFinding({ source: 'check', severity: 'major' }), true);
  assert.equal(canDismissFinding({ source: 'reviewer', severity: 'blocker' }), true);

  const grouped = groupFindings([], '', [{ ...check, verified: false }]);
  assert.equal(grouped[0]?.verified, true);
});

test('automatic blockers are accepted without a person decision and automatic findings are not accumulated', () => {
  const blocker = makeCheckFinding({
    code: 'validate-error',
    object: 'missing proposal',
    severity: 'blocker',
    file: 'proposal.md',
    problem: 'Validation failed',
  });
  const dismissed = decisionsOf({
    [blocker.key]: makeDecision({
      decision: 'dismissed',
      severity: 'blocker',
      reviewers: ['validate-error'],
      reason: 'Ignored',
    }),
  });

  const withBlocker = currentFindings({
    planHash: PLAN_HASH_1,
    planText: '# Plan',
    rounds: [],
    decisions: dismissed,
    checks: [blocker],
  });
  assert.equal(withBlocker.pending, 0);
  assert.equal(withBlocker.accepted, 1);
  assert.equal(withBlocker.autoBlockers, 1);
  assert.equal(withBlocker.hasAutoBlockers, true);
  assert.equal(withBlocker.findings.length, 1);
  assert.equal(withBlocker.findings[0]?.status, 'accepted');
  assert.equal(withBlocker.findings[0]?.autoAccepted, true);

  const major = makeCheckFinding({
    code: 'validate-warning',
    object: 'warning',
    severity: 'major',
    file: 'tasks.md',
    problem: 'Warning',
  });
  const withMajor = currentFindings({
    planHash: PLAN_HASH_1,
    planText: '# Plan',
    rounds: [],
    checks: [major],
  });
  assert.equal(withMajor.pending, 1);
  assert.equal(withMajor.accepted, 0);
  assert.equal(withMajor.autoBlockers, 0);
  assert.equal(withMajor.findings[0]?.status, 'pending');

  const historicalRound = makeRound({
    id: 'round-1',
    startedAt: '2026-12-29T10:00:00.000Z',
    planHash: PLAN_HASH_1,
    findings: [blocker],
  });
  const ignored = currentFindings({
    planHash: PLAN_HASH_1,
    planText: '# Plan',
    rounds: [historicalRound],
    checks: [],
  });
  assert.equal(ignored.findings.length, 0);
  assert.equal(ignored.pending, 0);
  assert.equal(ignored.accepted, 0);
  assert.equal(ignored.autoBlockers, 0);
  assert.equal(ignored.hasAutoBlockers, false);
});

test('a shorter later round does not hide an undecided blocker from a full round', () => {
  const quote = 'This task is impossible';
  const fullRound = makeRound({
    id: 'full-round',
    startedAt: '2026-12-29T10:00:00.000Z',
    mode: 'full',
    planHash: PLAN_HASH_1,
    findings: [
      makeFindingRecord({
        key: reviewerFindingKey('tasks.md', quote),
        file: 'tasks.md',
        quote,
        severity: 'blocker',
        reports: [{ reviewer: REVIEWER_A, problem: 'Impossible', suggestion: 'Fix it' }],
      }),
    ],
  });
  const quickRound = makeRound({
    id: 'quick-round',
    startedAt: '2026-12-29T11:00:00.000Z',
    mode: 'quick',
    planHash: PLAN_HASH_1,
    reviewers: [reviewerRecord('comprehension', 'comprehension')],
    findings: [],
  });

  const result = currentFindings({
    planHash: PLAN_HASH_1,
    planText: `Plan\n${quote}\n`,
    rounds: [quickRound, fullRound],
  });
  assert.equal(result.pending, 1);
  assert.equal(result.accepted, 0);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]?.status, 'pending');
  assert.equal(result.findings[0]?.finding.severity, 'blocker');
});

test('dismissals are inherited by the same reviewer with equal or lower severity and show the reason', () => {
  const quote = 'The quote';
  const key = reviewerFindingKey('proposal.md', quote);
  const earlierRound = makeRound({ id: 'round-1', startedAt: '2026-12-29T10:00:00.000Z', planHash: PLAN_HASH_1 });
  const decision = makeDecision({
    decision: 'dismissed',
    reason: 'Style choice',
    severity: 'major',
    reviewers: [REVIEWER_A, REVIEWER_B],
    planHash: PLAN_HASH_1,
    roundId: 'round-1',
  });

  for (const severity of ['major', 'nit'] as const) {
    const currentRound = makeRound({
      id: `round-2-${severity}`,
      startedAt: '2026-12-29T11:00:00.000Z',
      planHash: PLAN_HASH_2,
      findings: [
        makeFindingRecord({
          key,
          file: 'proposal.md',
          quote,
          severity,
          reports: [{ reviewer: REVIEWER_A, problem: 'Again', suggestion: 'Again' }],
        }),
      ],
    });

    const result = currentFindings({
      planHash: PLAN_HASH_2,
      planText: `Plan ${quote} end`,
      rounds: [earlierRound, currentRound],
      decisions: { [key]: decision },
    });
    assert.equal(result.pending, 0);
    assert.equal(result.accepted, 0);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]?.status, 'dismissed', `severity ${severity}`);
    assert.equal(result.findings[0]?.decision?.reason, 'Style choice');
    assert.equal(result.findings[0]?.inherited, true);
    assert.equal(result.findings[0]?.previousDecision, null);
  }
});

test('a higher severity on the same quote is pending again and shows the previous reason', () => {
  const quote = 'The quote';
  const key = reviewerFindingKey('proposal.md', quote);
  const round = makeRound({
    id: 'round-2',
    startedAt: '2026-12-29T11:00:00.000Z',
    planHash: PLAN_HASH_1,
    findings: [
      makeFindingRecord({
        key,
        quote,
        severity: 'blocker',
        reports: [{ reviewer: REVIEWER_A, problem: 'Now serious', suggestion: 'Fix' }],
      }),
    ],
  });
  const decision = makeDecision({
    decision: 'dismissed',
    reason: 'Was only a nit',
    severity: 'nit',
    reviewers: [REVIEWER_A],
  });

  const result = currentFindings({
    planHash: PLAN_HASH_1,
    planText: `Plan ${quote}`,
    rounds: [round],
    decisions: decisionsOf({ [key]: decision }),
  });
  assert.equal(result.findings[0]?.status, 'pending');
  assert.equal(result.findings[0]?.decision, null);
  assert.equal(result.findings[0]?.previousDecision?.reason, 'Was only a nit');
  assert.equal(result.pending, 1);
  assert.equal(result.accepted, 0);
});

test('a different reviewer on the same quote is pending again and shows the previous reason', () => {
  const quote = 'The quote';
  const key = reviewerFindingKey('proposal.md', quote);
  const round = makeRound({
    id: 'round-2',
    startedAt: '2026-12-29T11:00:00.000Z',
    planHash: PLAN_HASH_1,
    findings: [
      makeFindingRecord({
        key,
        quote,
        severity: 'major',
        reports: [{ reviewer: REVIEWER_B, problem: 'New voice', suggestion: 'Look' }],
      }),
    ],
  });
  const decision = makeDecision({
    decision: 'dismissed',
    reason: 'Dismissed before',
    severity: 'major',
    reviewers: [REVIEWER_A],
  });

  const result = currentFindings({
    planHash: PLAN_HASH_1,
    planText: `Plan ${quote}`,
    rounds: [round],
    decisions: decisionsOf({ [key]: decision }),
  });
  assert.equal(result.findings[0]?.status, 'pending');
  assert.equal(result.findings[0]?.previousDecision?.reason, 'Dismissed before');
  assert.equal(result.pending, 1);
});

test('changing the quoted text produces a new finding instead of inheriting the dismissal', () => {
  const oldQuote = 'old sentence';
  const newQuote = 'new sentence';
  const oldKey = reviewerFindingKey('design.md', oldQuote);
  const newKey = reviewerFindingKey('design.md', newQuote);
  assert.notEqual(oldKey, newKey);

  const round = makeRound({
    id: 'round-2',
    startedAt: '2026-12-29T11:00:00.000Z',
    planHash: PLAN_HASH_2,
    findings: [
      makeFindingRecord({
        key: newKey,
        file: 'design.md',
        quote: newQuote,
        severity: 'nit',
        reports: [{ reviewer: REVIEWER_A, problem: 'New text', suggestion: 'Change' }],
      }),
    ],
  });
  const decision = makeDecision({
    decision: 'dismissed',
    reason: 'Old reason',
    severity: 'blocker',
    reviewers: [REVIEWER_A],
    planHash: PLAN_HASH_1,
  });

  const result = currentFindings({
    planHash: PLAN_HASH_2,
    planText: `Now the plan says ${newQuote}.`,
    rounds: [round],
    decisions: decisionsOf({ [oldKey]: decision }),
  });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]?.finding.key, newKey);
  assert.equal(result.findings[0]?.status, 'pending');
  assert.equal(result.findings[0]?.decision, null);
  assert.equal(result.findings[0]?.previousDecision, null);
  assert.equal(result.pending, 1);
});

test('an unverified finding is shown but not counted unless the person accepts it', () => {
  const quote = 'not in the plan at all';
  const key = reviewerFindingKey('proposal.md', quote);
  const round = makeRound({
    id: 'round-1',
    startedAt: '2026-12-29T10:00:00.000Z',
    planHash: PLAN_HASH_1,
    findings: [
      makeFindingRecord({
        key,
        quote,
        severity: 'blocker',
        verified: false,
        reports: [{ reviewer: REVIEWER_A, problem: 'Invented', suggestion: 'Check' }],
      }),
    ],
  });

  const shown = currentFindings({
    planHash: PLAN_HASH_1,
    planText: 'A plan without that sentence.',
    rounds: [round],
  });
  assert.equal(shown.findings.length, 1);
  assert.equal(shown.findings[0]?.status, 'unverified');
  assert.equal(shown.findings[0]?.finding.verified, false);
  assert.equal(shown.pending, 0);
  assert.equal(shown.accepted, 0);
  assert.equal(shown.hasAutoBlockers, false);

  const accepted = currentFindings({
    planHash: PLAN_HASH_1,
    planText: 'A plan without that sentence.',
    rounds: [round],
    decisions: decisionsOf({
      [key]: makeDecision({
        decision: 'accepted',
        reason: 'Might be real',
        severity: 'blocker',
        reviewers: [REVIEWER_A],
      }),
    }),
  });
  assert.equal(accepted.findings[0]?.status, 'accepted');
  assert.equal(accepted.pending, 0);
  assert.equal(accepted.accepted, 1);
});

test('an accepted finding survives an unrelated edit while its quote remains in the plan', () => {
  const quote = 'Line B';
  const key = reviewerFindingKey('design.md', quote);
  const round = makeRound({
    id: 'round-1',
    startedAt: '2026-12-29T10:00:00.000Z',
    planHash: PLAN_HASH_1,
    findings: [
      makeFindingRecord({
        key,
        file: 'design.md',
        quote,
        severity: 'blocker',
        verified: true,
        reports: [{ reviewer: REVIEWER_A, problem: 'Wrong', suggestion: 'Later' }],
      }),
    ],
  });
  const decision = makeDecision({
    decision: 'accepted',
    reason: 'Will fix later',
    severity: 'blocker',
    reviewers: [REVIEWER_A],
    planHash: PLAN_HASH_1,
    roundId: 'round-1',
  });

  const result = currentFindings({
    planHash: PLAN_HASH_2,
    planText: 'Line A edited\nLine B\nLine C',
    rounds: [round],
    decisions: decisionsOf({ [key]: decision }),
  });
  assert.equal(result.pending, 0);
  assert.equal(result.accepted, 1);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]?.status, 'accepted');
  assert.equal(result.findings[0]?.carried, true);
  assert.equal(result.findings[0]?.decision?.reason, 'Will fix later');
  assert.equal(result.findings[0]?.finding.quote, quote);
});

test('an accepted unverified finding survives changes until dismissed or the same reviewer stops repeating it', () => {
  const quote = 'a quote that is not in the plan';
  const key = reviewerFindingKey('proposal.md', quote);
  const oldRound = makeRound({
    id: 'round-old',
    startedAt: '2026-12-29T10:00:00.000Z',
    planHash: PLAN_HASH_1,
    findings: [
      makeFindingRecord({
        key,
        quote,
        severity: 'major',
        verified: false,
        reports: [{ reviewer: REVIEWER_A, problem: 'Unverified', suggestion: 'Check' }],
      }),
    ],
  });
  const accepted = makeDecision({
    decision: 'accepted',
    reason: 'Real issue',
    severity: 'major',
    reviewers: [REVIEWER_A],
    planHash: PLAN_HASH_1,
    roundId: 'round-old',
  });

  const carried = currentFindings({
    planHash: PLAN_HASH_2,
    planText: 'Completely different plan',
    rounds: [oldRound],
    decisions: decisionsOf({ [key]: accepted }),
  });
  assert.equal(carried.accepted, 1);
  assert.equal(carried.pending, 0);
  assert.equal(carried.findings[0]?.status, 'accepted');
  assert.equal(carried.findings[0]?.carried, true);
  assert.equal(carried.findings[0]?.finding.verified, false);

  const dismissed = currentFindings({
    planHash: PLAN_HASH_2,
    planText: 'Completely different plan',
    rounds: [oldRound],
    decisions: decisionsOf({
      [key]: makeDecision({
        decision: 'dismissed',
        reason: 'No longer relevant',
        severity: 'major',
        reviewers: [REVIEWER_A],
        planHash: PLAN_HASH_1,
        roundId: 'round-old',
      }),
    }),
  });
  assert.equal(dismissed.accepted, 0);
  assert.equal(dismissed.pending, 0);
  assert.equal(dismissed.findings.length, 0);

  const otherReviewerRound = makeRound({
    id: 'round-other',
    startedAt: '2026-12-29T12:00:00.000Z',
    planHash: PLAN_HASH_2,
    reviewers: [reviewerRecord('comprehension', 'comprehension')],
    findings: [],
  });
  const notDroppedByOther = currentFindings({
    planHash: PLAN_HASH_2,
    planText: 'Completely different plan',
    rounds: [oldRound, otherReviewerRound],
    decisions: decisionsOf({ [key]: accepted }),
  });
  assert.equal(notDroppedByOther.accepted, 1);

  const runningRound = makeRound({
    id: 'round-running',
    startedAt: '2026-12-29T13:00:00.000Z',
    planHash: PLAN_HASH_2,
    status: 'running',
    finishedAt: null,
    reviewers: [reviewerRecord('critique', 'design_critic', { status: 'running' })],
    findings: [],
  });
  const notDroppedByRunning = currentFindings({
    planHash: PLAN_HASH_2,
    planText: 'Completely different plan',
    rounds: [oldRound, runningRound],
    decisions: decisionsOf({ [key]: accepted }),
  });
  assert.equal(notDroppedByRunning.accepted, 1);

  const sameReviewerRound = makeRound({
    id: 'round-same',
    startedAt: '2026-12-29T14:00:00.000Z',
    planHash: PLAN_HASH_2,
    reviewers: [reviewerRecord('critique', 'design_critic')],
    findings: [],
  });
  const dropped = currentFindings({
    planHash: PLAN_HASH_2,
    planText: 'Completely different plan',
    rounds: [oldRound, sameReviewerRound],
    decisions: decisionsOf({ [key]: accepted }),
  });
  assert.equal(dropped.accepted, 0);
  assert.equal(dropped.pending, 0);
  assert.equal(dropped.findings.length, 0);
});

test('an accepted verified finding stops counting when its quoted text is corrected', () => {
  const quote = 'Line B';
  const key = reviewerFindingKey('design.md', quote);
  const round = makeRound({
    id: 'round-1',
    startedAt: '2026-12-29T10:00:00.000Z',
    planHash: PLAN_HASH_1,
    findings: [
      makeFindingRecord({
        key,
        file: 'design.md',
        quote,
        severity: 'blocker',
        verified: true,
        reports: [{ reviewer: REVIEWER_A, problem: 'Wrong', suggestion: 'Fix' }],
      }),
    ],
  });
  const accepted = makeDecision({
    decision: 'accepted',
    reason: 'Will fix',
    severity: 'blocker',
    reviewers: [REVIEWER_A],
    planHash: PLAN_HASH_1,
    roundId: 'round-1',
  });

  const corrected = currentFindings({
    planHash: PLAN_HASH_2,
    planText: 'Line A\nLine C',
    rounds: [round],
    decisions: decisionsOf({ [key]: accepted }),
  });
  assert.equal(corrected.accepted, 0);
  assert.equal(corrected.pending, 0);
  assert.equal(corrected.findings.length, 0);

  const sameReviewerStops = makeRound({
    id: 'round-2',
    startedAt: '2026-12-29T11:00:00.000Z',
    planHash: PLAN_HASH_2,
    reviewers: [reviewerRecord('critique', 'design_critic')],
    findings: [],
  });
  const stopped = currentFindings({
    planHash: PLAN_HASH_2,
    planText: 'Line A\nLine B still here',
    rounds: [round, sameReviewerStops],
    decisions: decisionsOf({ [key]: accepted }),
  });
  assert.equal(stopped.accepted, 0);
  assert.equal(stopped.findings.length, 0);

  const stillRunning = makeRound({
    id: 'round-2',
    startedAt: '2026-12-29T11:00:00.000Z',
    planHash: PLAN_HASH_2,
    status: 'running',
    finishedAt: null,
    reviewers: [reviewerRecord('critique', 'design_critic', { status: 'running' })],
    findings: [],
  });
  const running = currentFindings({
    planHash: PLAN_HASH_2,
    planText: 'Line A\nLine B still here',
    rounds: [round, stillRunning],
    decisions: decisionsOf({ [key]: accepted }),
  });
  assert.equal(running.accepted, 1);
});

test('current findings merge rounds on the current hash and ignore undecided findings from older hashes', () => {
  const quote = 'shared quote';
  const key = reviewerFindingKey('proposal.md', quote);
  const first = makeRound({
    id: 'round-1',
    startedAt: '2026-12-29T10:00:00.000Z',
    planHash: PLAN_HASH_1,
    findings: [
      makeFindingRecord({
        key,
        quote,
        severity: 'major',
        reports: [{ reviewer: REVIEWER_A, problem: 'First', suggestion: 'One' }],
      }),
    ],
  });
  const second = makeRound({
    id: 'round-2',
    startedAt: '2026-12-29T11:00:00.000Z',
    planHash: PLAN_HASH_1,
    findings: [
      makeFindingRecord({
        key,
        quote,
        severity: 'blocker',
        reports: [{ reviewer: REVIEWER_B, problem: 'Second', suggestion: 'Two' }],
      }),
    ],
  });

  const merged = currentFindings({
    planHash: PLAN_HASH_1,
    planText: `Plan ${quote}`,
    rounds: [second, first],
  });
  assert.equal(merged.findings.length, 1);
  assert.equal(merged.findings[0]?.finding.severity, 'blocker');
  assert.deepEqual(
    merged.findings[0]?.finding.reports.map((report) => report.reviewer),
    [REVIEWER_A, REVIEWER_B],
  );
  assert.equal(merged.pending, 1);

  const newerHash = currentFindings({
    planHash: PLAN_HASH_2,
    planText: `Plan ${quote}`,
    rounds: [first, second],
  });
  assert.equal(newerHash.findings.length, 0);
  assert.equal(newerHash.pending, 0);
  assert.equal(newerHash.accepted, 0);
});

test('a clean round needs finished reviewers and no undismissed verified blockers or majors', () => {
  const clean = makeRound({
    id: 'clean',
    startedAt: '2026-12-29T10:00:00.000Z',
    findings: [
      makeFindingRecord({
        key: reviewerFindingKey('proposal.md', 'unverified'),
        quote: 'unverified',
        verified: false,
        severity: 'blocker',
      }),
      makeFindingRecord({
        key: reviewerFindingKey('proposal.md', 'nit'),
        quote: 'nit',
        severity: 'nit',
      }),
    ],
  });
  assert.equal(isCleanRound(clean), true);

  const undismissedMajor = makeRound({
    id: 'dirty',
    startedAt: '2026-12-29T10:00:00.000Z',
    findings: [severityResult('major')],
  });
  assert.equal(isCleanRound(undismissedMajor), false);

  const blocker = makeRound({
    id: 'blocker',
    startedAt: '2026-12-29T10:00:00.000Z',
    findings: [severityResult('blocker')],
  });
  assert.equal(isCleanRound(blocker), false);

  const dismissedMajor = makeRound({
    id: 'dismissed',
    startedAt: '2026-12-29T10:00:00.000Z',
    findings: [
      makeFindingRecord({
        key: reviewerFindingKey('proposal.md', 'dismissed quote'),
        quote: 'dismissed quote',
        severity: 'major',
        reports: [{ reviewer: REVIEWER_A, problem: 'P', suggestion: 'S' }],
      }),
    ],
  });
  const dismissal = decisionsOf({
    [reviewerFindingKey('proposal.md', 'dismissed quote')]: makeDecision({
      decision: 'dismissed',
      severity: 'major',
      reviewers: [REVIEWER_A],
      reason: 'Fine',
    }),
  });
  assert.equal(isCleanRound(dismissedMajor, dismissal), true);
  assert.equal(isCleanRound(dismissedMajor), false);

  const autoFinding = makeCheckFinding({
    code: 'validate',
    object: 'error',
    severity: 'blocker',
    file: 'proposal.md',
    problem: 'Broken',
  });
  const autoBlock = makeRound({
    id: 'auto',
    startedAt: '2026-12-29T10:00:00.000Z',
    findings: [autoFinding],
  });
  const autoDismiss = decisionsOf({
    [autoFinding.key]: makeDecision({
      decision: 'dismissed',
      severity: 'blocker',
      reviewers: ['validate'],
      reason: 'Nope',
    }),
  });
  assert.equal(isCleanRound(autoBlock, autoDismiss), false);

  const incomplete = { ...makeRound({ id: 'incomplete', startedAt: '2026-12-29T10:00:00.000Z' }), status: 'incomplete' as const };
  assert.equal(isCleanRound(incomplete), false);

  const failedReviewer = makeRound({
    id: 'failed-reviewer',
    startedAt: '2026-12-29T10:00:00.000Z',
    reviewers: [reviewerRecord('critique', 'design_critic', { status: 'failed', error: 'bad output' })],
  });
  assert.equal(isCleanRound(failedReviewer), false);
});

test('convergence reports one clean round after a dirty one and resets from the last pair of clean rounds', () => {
  const dirty = makeRound({
    id: 'r1',
    startedAt: '2026-12-29T10:00:00.000Z',
    findings: [severityResult('major')],
  });
  const clean1 = makeRound({ id: 'r2', startedAt: '2026-12-29T11:00:00.000Z' });
  const clean2 = makeRound({ id: 'r3', startedAt: '2026-12-29T12:00:00.000Z' });
  const clean3 = makeRound({ id: 'r4', startedAt: '2026-12-29T13:00:00.000Z' });
  const dirtyAfter = makeRound({
    id: 'r5',
    startedAt: '2026-12-29T14:00:00.000Z',
    findings: [severityResult('major')],
  });
  const clean4 = makeRound({ id: 'r6', startedAt: '2026-12-29T15:00:00.000Z' });
  const clean5 = makeRound({ id: 'r7', startedAt: '2026-12-29T16:00:00.000Z' });
  const clean6 = makeRound({ id: 'r8', startedAt: '2026-12-29T17:00:00.000Z' });

  assert.deepEqual(convergence([dirty, clean1]), { cleanRounds: 1, roundsWithoutConvergence: 2 });
  assert.deepEqual(convergence([dirty, clean1, clean2]), { cleanRounds: 2, roundsWithoutConvergence: 0 });
  assert.deepEqual(convergence([dirty, clean1, clean2, dirtyAfter]), {
    cleanRounds: 0,
    roundsWithoutConvergence: 1,
  });
  assert.deepEqual(
    convergence([dirty, clean1, clean2, dirtyAfter, clean4, clean5, clean6]),
    { cleanRounds: 3, roundsWithoutConvergence: 0 },
  );
  assert.deepEqual(convergence([clean1, clean2, dirtyAfter]), { cleanRounds: 0, roundsWithoutConvergence: 1 });

  const fiveDirty = Array.from({ length: 5 }, (_, index) =>
    makeRound({
      id: `dirty-${String(index)}`,
      startedAt: `2026-12-29T1${String(index)}:00:00.000Z`,
      findings: [severityResult('major')],
    }),
  );
  assert.deepEqual(convergence(fiveDirty), { cleanRounds: 0, roundsWithoutConvergence: 5 });
});

test('convergence ignores quick and unfinished rounds interleaved between full finished rounds', () => {
  const fullClean1 = makeRound({ id: 'full-1', startedAt: '2026-12-29T10:00:00.000Z' });
  const quickDirty = makeRound({
    id: 'quick-dirty',
    startedAt: '2026-12-29T11:00:00.000Z',
    mode: 'quick',
    findings: [severityResult('blocker')],
  });
  const fullClean2 = makeRound({ id: 'full-2', startedAt: '2026-12-29T12:00:00.000Z' });
  const runningDirty = makeRound({
    id: 'running-dirty',
    startedAt: '2026-12-29T13:00:00.000Z',
    status: 'running',
    finishedAt: null,
    findings: [severityResult('blocker')],
  });
  const incomplete = makeRound({
    id: 'incomplete',
    startedAt: '2026-12-29T14:00:00.000Z',
    status: 'incomplete',
    findings: [severityResult('blocker')],
  });
  const cancelled = makeRound({
    id: 'cancelled',
    startedAt: '2026-12-29T15:00:00.000Z',
    status: 'cancelled',
    findings: [severityResult('blocker')],
  });
  const fullClean3 = makeRound({ id: 'full-3', startedAt: '2026-12-29T16:00:00.000Z' });

  assert.deepEqual(
    convergence([fullClean1, quickDirty, fullClean2, runningDirty, incomplete, cancelled, fullClean3]),
    { cleanRounds: 3, roundsWithoutConvergence: 0 },
  );

  const quickClean = makeRound({
    id: 'quick-clean',
    startedAt: '2026-12-29T10:00:00.000Z',
    mode: 'quick',
  });
  assert.deepEqual(convergence([quickClean]), { cleanRounds: 0, roundsWithoutConvergence: 0 });
  assert.deepEqual(convergence([quickClean, runningDirty]), { cleanRounds: 0, roundsWithoutConvergence: 0 });

  assert.deepEqual(convergence([fullClean1, quickDirty, fullClean2]), {
    cleanRounds: 2,
    roundsWithoutConvergence: 0,
  });
  assert.deepEqual(convergence([fullClean1, fullClean2, quickDirty, runningDirty]), {
    cleanRounds: 2,
    roundsWithoutConvergence: 0,
  });

  const laterDirty = makeRound({
    id: 'later-dirty',
    startedAt: '2026-12-29T20:00:00.000Z',
    findings: [severityResult('blocker')],
  });
  assert.deepEqual(convergence([fullClean1, fullClean2, quickDirty, laterDirty]), {
    cleanRounds: 0,
    roundsWithoutConvergence: 1,
  });

  const unsorted = [fullClean2, fullClean1];
  assert.deepEqual(convergence(unsorted), { cleanRounds: 2, roundsWithoutConvergence: 0 });
});

test('convergence uses dismissals when deciding whether a round is clean', () => {
  const quote = 'dismissed quote';
  const key = reviewerFindingKey('proposal.md', quote);
  const dirty = makeRound({
    id: 'r1',
    startedAt: '2026-12-29T10:00:00.000Z',
    findings: [
      makeFindingRecord({
        key,
        quote,
        severity: 'major',
        reports: [{ reviewer: REVIEWER_A, problem: 'P', suggestion: 'S' }],
      }),
    ],
  });
  const clean = makeRound({ id: 'r2', startedAt: '2026-12-29T11:00:00.000Z' });
  const decisions = decisionsOf({
    [key]: makeDecision({
      decision: 'dismissed',
      severity: 'major',
      reviewers: [REVIEWER_A],
      reason: 'Fine',
    }),
  });
  assert.deepEqual(convergence([dirty, clean], decisions), { cleanRounds: 2, roundsWithoutConvergence: 0 });
  assert.deepEqual(convergence([dirty, clean]), { cleanRounds: 1, roundsWithoutConvergence: 2 });
});

test('an accepted finding raised by two reviewers is not dropped while one of them has not looked again', () => {
  const key = reviewerFindingKey('proposal.md', 'quoted text');
  const reports = [REVIEWER_A, REVIEWER_B].map((reviewer) => ({ reviewer, problem: 'P', suggestion: 'S' }));
  const oldRound = makeRound({
    id: 'round-old',
    startedAt: '2026-12-29T10:00:00.000Z',
    findings: [makeFindingRecord({ key, reports })],
  });
  const accepted = makeDecision({
    decision: 'accepted',
    reviewers: [REVIEWER_A, REVIEWER_B],
    roundId: 'round-old',
  });
  const acceptedAfter = (reviewers: ReviewerRecord[]): number =>
    currentFindings({
      planHash: PLAN_HASH_2,
      planText: 'still has the quoted text and an unrelated edit',
      rounds: [
        oldRound,
        makeRound({
          id: 'round-new',
          startedAt: '2026-12-29T12:00:00.000Z',
          planHash: PLAN_HASH_2,
          reviewers,
        }),
      ],
      decisions: decisionsOf({ [key]: accepted }),
    }).accepted;

  assert.equal(acceptedAfter([reviewerRecord()]), 1);
  assert.equal(acceptedAfter([reviewerRecord(), reviewerRecord('comprehension', 'comprehension')]), 0);
});
