import test from 'node:test';
import assert from 'node:assert/strict';
import { mount, mockHost } from 'orca/testing';
import type { MockRequests, TestPanel } from 'orca/testing';
import * as panel from '../../src/panel.tsx';
import { translate } from '../../src/i18n.ts';
import type { Language, MessageKey } from '../../src/i18n.ts';
import { PHASE_DEFAULTS, resolveProfile } from '../../src/core/profiles.ts';
import type { StoredProfile } from '../../src/core/profiles.ts';
import type { FindingRecord } from '../../src/core/store.ts';
import type {
  CapabilitySummary,
  ChangeGetResponse,
  ChangeSummaryView,
  CurrentFinding,
  DecisionRecord,
  DriftCapabilityView,
  FindingView,
  ModelsGetResponse,
  ProfilePhase,
  ProfilesState,
  ProjectCompatibility,
  ProjectGetResponse,
  ReviewerCli,
  ReviewerCliState,
  RoundRecord,
  RoundSummaryView,
  Stage,
  StageAction,
} from '../../src/protocol.ts';

type Lang = Language;
const LANGS: readonly Lang[] = ['es', 'en'];
const LOCALES: Record<Lang, string> = { es: 'es-ES', en: 'en-US' };
const PHASES: readonly ProfilePhase[] = ['draft', 'fix', 'review', 'implement', 'drift'];

const STAGE_ACTIONS: Record<Stage, StageAction> = {
  drafting: 'continue_draft',
  reviewing: 'view_progress',
  ready_to_archive: 'archive',
  implementing: 'continue_implement',
  approved: 'implement',
  to_fix: 'fix',
  to_review: 'review',
  to_decide: 'view_findings',
  to_approve: 'approve',
};

function t(lang: Lang, key: MessageKey, params?: Record<string, string | number>): string {
  return translate(lang, key, params);
}

function profilesState(
  saved: Partial<Record<ProfilePhase, StoredProfile>> = {},
): ProfilesState {
  return {
    saved,
    resolved: {
      draft: resolveProfile('draft', saved),
      fix: resolveProfile('fix', saved),
      review: resolveProfile('review', saved),
      implement: resolveProfile('implement', saved),
      drift: resolveProfile('drift', saved),
    },
    defaults: {
      draft: PHASE_DEFAULTS.draft,
      fix: PHASE_DEFAULTS.fix,
      review: PHASE_DEFAULTS.review,
      implement: PHASE_DEFAULTS.implement,
      drift: PHASE_DEFAULTS.drift,
    },
    phases: PHASES,
  };
}

function reviewers(overrides: Partial<Record<ReviewerCli, Partial<ReviewerCliState>>> = {}): Record<ReviewerCli, ReviewerCliState> {
  return {
    claude: {
      cli: 'claude',
      status: 'passed',
      failedCheck: null,
      version: '2.1.0',
      admitted: true,
      ...(overrides.claude ?? {}),
    },
    codex: {
      cli: 'codex',
      status: 'not_checked',
      failedCheck: null,
      version: null,
      admitted: false,
      ...(overrides.codex ?? {}),
    },
  };
}

function compatibility(overrides: Partial<ProjectCompatibility> = {}): ProjectCompatibility {
  return {
    platform: 'darwin',
    workspace: { id: 'ws1', path: '/Users/test/project', kind: 'local', hostId: null },
    workspaceReason: null,
    git: { ok: true },
    hasOpenSpecDir: true,
    blocker: null,
    openspec: { status: 'ok', version: '2.5.0', executablePath: '/opt/homebrew/bin/openspec' },
    templates: { ok: true },
    guards: { ok: true },
    rootSource: { ok: true },
    validate: { ok: true },
    apply: { ok: true },
    actions: {
      createChange: true,
      draft: true,
      fix: true,
      review: true,
      decide: true,
      approve: true,
      implement: true,
      archive: true,
      drift: true,
    },
    ...overrides,
  };
}

function changeFor(
  stage: Stage,
  overrides: Partial<ChangeSummaryView> = {},
): ChangeSummaryView {
  return {
    name: 'add-login',
    stage,
    progress: { completed: 2, total: 5 },
    pending: stage === 'to_decide' ? 1 : 0,
    action: STAGE_ACTIONS[stage],
    warnings: [],
    terminalId: null,
    registryDamaged: false,
    ...overrides,
  };
}

function projectFixture(overrides: Partial<ProjectGetResponse> = {}): ProjectGetResponse {
  return {
    workspaceId: 'ws1',
    locale: 'en',
    compatibility: compatibility(),
    reviewers: reviewers(),
    profiles: profilesState(),
    changes: [changeFor('to_review')],
    capabilities: [],
    ...overrides,
  };
}

function detailFixture(overrides: Partial<ChangeGetResponse> = {}): ChangeGetResponse {
  const summary = overrides.summary ?? changeFor('to_review');
  return {
    change: summary.name,
    planHash: 'hash-1',
    summary,
    files: [
      {
        relativePath: 'proposal.md',
        path: `openspec/changes/${summary.name}/proposal.md`,
        hash: 'h1',
      },
    ],
    rounds: [],
    lastRound: null,
    findings: [],
    convergence: { cleanRounds: 0, roundsWithoutConvergence: 0 },
    approval: null,
    changedFiles: { sinceApproval: null, sinceLastRound: null },
    drift: null,
    jobs: [],
    reusesDrafter: false,
    failures: [],
    ...overrides,
  };
}

const modelsFixture: ModelsGetResponse = {
  status: 'available',
  fetchedAt: '2026-12-29T12:00:00.000Z',
  admittedReviewers: ['claude'],
  agents: [
    {
      id: 'claude',
      name: 'Claude',
      default: true,
      models: {
        status: 'available',
        models: [
          {
            id: 'claude-sonnet-5-6',
            label: 'Sonnet 5.6',
            isDefault: false,
            efforts: ['low', 'medium', 'high'],
            effortsKnown: true,
          },
          {
            id: 'claude-opus-5-6',
            label: 'Opus 5.6',
            isDefault: true,
            efforts: ['low', 'medium', 'high'],
            effortsKnown: true,
          },
        ],
      },
    },
    {
      id: 'codex',
      name: 'Codex',
      default: false,
      models: {
        status: 'available',
        models: [
          {
            id: 'gpt-6-luna',
            label: 'GPT-6-Luna',
            isDefault: true,
            efforts: ['low', 'medium', 'high'],
            effortsKnown: true,
          },
        ],
      },
    },
  ],
};

function workspaceContext(workspaceId: string) {
  return { workspaceId, branch: 'main', displayName: workspaceId, terminals: [] };
}

async function mountPanel(options: {
  lang?: Lang;
  project?: ProjectGetResponse;
  requests?: MockRequests;
  persisted?: { plugin?: Record<string, unknown> };
}): Promise<TestPanel> {
  const lang = options.lang ?? 'es';
  const host = mockHost({
    results: { 'workspace.readContext': workspaceContext('ws1') },
    requests: {
      'locale.set': { ok: true, locale: lang },
      'project.get': options.project ?? projectFixture(),
      ...(options.requests ?? {}),
    },
  });
  const view = await mount(panel, {
    host,
    locale: LOCALES[lang],
    ...(options.persisted ? { persisted: options.persisted } : {}),
  });
  await view.settled();
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.warnings, []);
  assert.deepEqual(view.refusals, []);
  return view;
}


function treeHasText(view: TestPanel, expected: string | RegExp): boolean {
  const matches = (value: string): boolean =>
    typeof expected === 'string' ? value === expected : expected.test(value);
  const walk = (node: unknown): boolean => {
    if (typeof node === 'string') return matches(node);
    if (Array.isArray(node)) return node.some(walk);
    if (node === null || typeof node !== 'object') return false;
    const record = node as Record<string, unknown>;
    const props = record.props;
    if (props && typeof props === 'object') {
      for (const value of Object.values(props as Record<string, unknown>)) {
        if (typeof value === 'string' && matches(value)) return true;
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (key !== 'props' && walk(value)) return true;
    }
    return false;
  };
  return walk(view.tree());
}

async function tabTo(view: TestPanel, value: 'changes' | 'specs' | 'models'): Promise<void> {
  const tabs = view.find({ type: 'Tabs' });
  assert.ok(tabs);
  await view.select(tabs, value);
  await view.settled();
}

async function openDetail(view: TestPanel, lang: Lang): Promise<void> {
  const open = view.find({ role: 'button', text: t(lang, 'changeViewDetail') });
  assert.ok(open, 'detail button on card');
  await view.press(open);
  await view.settled();
}

function findingRecord(overrides: Partial<FindingRecord> = {}): FindingRecord {
  return {
    key: 'r:["proposal.md","Add login"]',
    source: 'reviewer',
    severity: 'blocker',
    file: 'proposal.md',
    quote: 'Add login',
    verified: true,
    reports: [
      {
        reviewer: 'critique:design_critic',
        problem: 'Missing error path',
        suggestion: 'Add an error handler',
      },
    ],
    ...overrides,
  };
}

function decision(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    decision: 'accepted',
    reason: '',
    severity: 'blocker',
    reviewers: ['critique:design_critic'],
    planHash: 'hash-1',
    roundId: 'round-1',
    at: '2026-12-28T10:00:00.000Z',
    ...overrides,
  };
}

function findingView(
  overrides: Partial<Omit<FindingView, 'finding'>> & { finding?: Partial<FindingRecord> } = {},
): FindingView {
  const { finding, ...rest } = overrides;
  const base = findingRecord(finding);
  return {
    finding: base,
    status: 'pending',
    decision: null,
    previousDecision: null,
    autoAccepted: false,
    inherited: false,
    carried: false,
    dismissable: true,
    ...rest,
  };
}

function roundSummary(overrides: Partial<RoundSummaryView> = {}): RoundSummaryView {
  return {
    id: 'round-1',
    mode: 'full',
    status: 'finished',
    planHash: 'hash-1',
    startedAt: '2026-12-28T10:00:00.000Z',
    finishedAt: '2026-12-28T10:05:00.000Z',
    reviewerCount: 2,
    reviewersFinished: 2,
    findingCount: 0,
    pending: 0,
    current: true,
    clean: true,
    ...overrides,
  };
}

function roundRecord(overrides: Partial<RoundRecord> = {}): RoundRecord {
  return {
    version: 1,
    id: 'round-1',
    mode: 'full',
    planHash: 'hash-1',
    fileHashes: { 'proposal.md': 'h1' },
    status: 'running',
    startedAt: '2026-12-28T10:00:00.000Z',
    finishedAt: null,
    reviewers: [
      {
        stage: 'comprehension',
        name: 'comprehension',
        cli: 'claude',
        model: 'sonnet',
        effort: 'high',
        status: 'finished',
        error: null,
        usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.02 },
        summary: 'ok',
        whatThisProposes: 'Adds email login',
        howTheSystemWorks: 'A form posts credentials to the auth service.',
      },
      {
        stage: 'critique',
        name: 'design_critic',
        cli: 'claude',
        model: 'sonnet',
        effort: 'high',
        status: 'running',
        error: null,
        usage: null,
        summary: null,
      },
      {
        stage: 'critique',
        name: 'style',
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        status: 'failed',
        error: 'quota: spent today',
        usage: null,
        summary: null,
      },
    ],
    findings: [],
    ...overrides,
  };
}

function approvalRecord(overrides: Partial<NonNullable<ChangeGetResponse['approval']>> = {}) {
  return {
    version: 1 as const,
    planHash: 'hash-1',
    fileHashes: { 'proposal.md': 'h1' },
    reviewMode: 'full' as const,
    roundId: 'round-1',
    at: '2026-12-28T11:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Defect 1: open detail from every card; Review chooses the mode

test('every change card opens its detail without starting any action', async () => {
  for (const lang of LANGS) {
    const getCalls: unknown[] = [];
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('to_review')] }),
      requests: {
        'change.get': (input) => {
          getCalls.push(input);
          return detailFixture({ summary: changeFor('to_review') });
        },
      },
    });
    await openDetail(view, lang);
    assert.ok(view.find({ text: t(lang, 'sectionSummary') }));
    assert.deepEqual(getCalls, [{ workspaceId: 'ws1', change: 'add-login' }]);
    await view.unmount();
  }
});

test('Review from the list opens the mode choice and starts the chosen mode with an exact request', async () => {
  for (const lang of LANGS) {
    const starts: unknown[] = [];
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('to_review')] }),
      requests: {
        'change.get': detailFixture({ summary: changeFor('to_review') }),
        'review.start': (input) => {
          starts.push(input);
          return { roundId: 'round-1' };
        },
      },
    });
    await view.press({ role: 'button', text: t(lang, 'actionReview') });
    await view.settled();
    assert.equal(starts.length, 0);
    assert.ok(view.find({ text: t(lang, 'reviewModeQuick') }));
    assert.ok(view.find({ text: t(lang, 'reviewReviewerCount', { count: 2 }) }));
    const mode = view.find({ type: 'RadioGroup', label: t(lang, 'reviewModeLabel') });
    assert.ok(mode);
    await view.select(mode, 'full');
    await view.settled();
    assert.ok(view.find({ text: t(lang, 'reviewModeFull') }));
    assert.ok(view.find({ text: t(lang, 'reviewReviewerCount', { count: 8 }) }));
    await view.press({ role: 'button', text: t(lang, 'reviewStart') });
    await view.settled();
    assert.deepEqual(starts, [
      {
        workspaceId: 'ws1',
        change: 'add-login',
        planHash: 'hash-1',
        mode: 'full',
      },
    ]);
    await view.unmount();
  }
});

test('Review uses a per-run profile without saving it and shows the reviewer count and profile', async () => {
  const saveCalls: unknown[] = [];
  const starts: unknown[] = [];
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_review')] }),
    requests: {
      'models.get': modelsFixture,
      'profiles.set': (input) => {
        saveCalls.push(input);
        return { ok: true };
      },
      'change.get': detailFixture({ summary: changeFor('to_review') }),
      'review.start': (input) => {
        starts.push(input);
        return { roundId: 'round-1' };
      },
    },
  });
  await view.press({ role: 'button', text: 'Revisar' });
  await view.settled();
  await view.press({ role: 'button', text: 'Cambiar para esta vez' });
  await view.settled();
  await view.select({ type: 'Select', label: 'Modelo' }, 'claude-opus-5-6');
  await view.settled();
  await view.select({ type: 'Select', label: 'Esfuerzo' }, 'high');
  await view.settled();
  assert.ok(view.find({ text: /Claude · Opus 5\.6 · high/ }));
  await view.press({ role: 'button', text: 'Iniciar revisión' });
  await view.settled();
  assert.equal(saveCalls.length, 0);
  assert.deepEqual(starts, [
    {
      workspaceId: 'ws1',
      change: 'add-login',
      planHash: 'hash-1',
      mode: 'quick',
      profile: { agent: 'claude', model: 'claude-opus-5-6', effort: 'high' },
    },
  ]);
  await view.unmount();
});

test('a profile chosen to implement is not reused to review the same change', async () => {
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('approved')] }),
    requests: {
      'models.get': modelsFixture,
      'change.get': detailFixture({ summary: changeFor('approved') }),
    },
  });
  await view.press({ role: 'button', text: 'Cambiar para esta vez' });
  await view.settled();
  await view.select({ type: 'Select', label: 'Modelo' }, 'claude-opus-5-6');
  await view.settled();
  assert.ok(view.find({ text: t('es', 'profileOverrideActive') }));
  await openDetail(view, 'es');
  assert.ok(view.find({ text: t('es', 'sectionReview') }));
  assert.equal(view.find({ text: t('es', 'profileOverrideActive') }), null);
  await view.unmount();
});

test('Review on an approved plan warns before starting and then sends the request', async () => {
  for (const lang of LANGS) {
    const starts: unknown[] = [];
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('approved')] }),
      requests: {
        'change.get': detailFixture({
          summary: changeFor('approved'),
          approval: approvalRecord(),
        }),
        'review.start': (input) => {
          starts.push(input);
          return { roundId: 'round-2' };
        },
      },
    });
    await openDetail(view, lang);
    await view.press({ role: 'button', text: t(lang, 'reviewStart') });
    await view.settled();
    assert.equal(starts.length, 0);
    assert.ok(view.find({ text: t(lang, 'reviewApproveWarning') }));
    await view.press({ role: 'button', text: t(lang, 'reviewStartAnyway') });
    await view.settled();
    assert.deepEqual(starts, [
      {
        workspaceId: 'ws1',
        change: 'add-login',
        planHash: 'hash-1',
        mode: 'quick',
      },
    ]);
    await view.unmount();
  }
});

test('Review explains a missing artifact and disables the start button', async () => {
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('drafting')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('drafting'),
        files: [
          { relativePath: 'proposal.md', path: 'openspec/changes/add-login/proposal.md', hash: 'h1' },
        ],
      }),
    },
  });
  await openDetail(view, 'es');
  assert.ok(view.find({ text: 'Falta algún archivo del plan antes de revisar.' }));
  assert.ok(view.find({ text: /design\.md, tasks\.md/ }));
  const start = view.find({ role: 'button', text: 'Iniciar revisión' });
  assert.ok(start);
  assert.equal(start.disabled, true);
  await view.unmount();
});

test('Review shows isolation status, failed check, reviewer.check button and Codex as disabled', async () => {
  for (const lang of LANGS) {
    const checks: unknown[] = [];
    const view = await mountPanel({
      lang,
      project: projectFixture({
        changes: [changeFor('to_review')],
        reviewers: reviewers({
          claude: { status: 'failed', failedCheck: 'outside_reads', admitted: false },
          codex: { status: 'not_checked', failedCheck: null, admitted: false },
        }),
      }),
      requests: {
        'change.get': detailFixture({ summary: changeFor('to_review') }),
        'reviewer.check': (input) => {
          checks.push(input);
          return { ok: true };
        },
      },
    });
    await openDetail(view, lang);
    assert.ok(view.find({ text: t(lang, 'reviewCheckFailed', { check: 'outside_reads' }) }));
    assert.ok(view.find({ text: t(lang, 'reviewCodexDisabled') }));
    assert.equal(view.find({ text: t(lang, 'reviewerPending') }), null);
    const test = view.find({ role: 'button', text: t(lang, 'reviewCheckAction') });
    assert.ok(test);
    await view.press(test);
    await view.settled();
    assert.deepEqual(checks, [{ workspaceId: 'ws1', cli: 'claude' }]);
    await view.unmount();
  }
});

test('Review shows progress, usage, reviewer errors and cancel for a running round', async () => {
  for (const lang of LANGS) {
    const cancels: unknown[] = [];
    const round = roundRecord();
    const detail = detailFixture({
      summary: changeFor('reviewing'),
      rounds: [roundSummary({ status: 'running', reviewerCount: 3, reviewersFinished: 1 })],
      lastRound: round,
    });
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('reviewing')] }),
      requests: {
        'change.get': detail,
        'review.cancel': (input) => {
          cancels.push(input);
          return { ok: true };
        },
      },
    });
    await openDetail(view, lang);
    assert.ok(view.find({ text: t(lang, 'reviewProgress', { finished: 1, total: 3 }) }));
    assert.ok(view.find({ text: t(lang, 'reviewReviewerRunning') }));
    assert.ok(view.find({ text: t(lang, 'reviewReviewerFinished') }));
    assert.ok(view.find({ text: t(lang, 'reviewReviewerFailed') }));
    assert.ok(view.find({ text: /1200/ }));
    assert.ok(view.find({ text: /\$0\.02/ }));
    assert.ok(view.find({ text: /Cuota agotada: spent today/ }) || view.find({ text: /Quota exhausted: spent today/ }));
    const cancel = view.find({ role: 'button', text: t(lang, 'reviewCancel') });
    assert.ok(cancel);
    await view.press(cancel);
    await view.settled();
    assert.deepEqual(cancels, [{ workspaceId: 'ws1', change: 'add-login', roundId: 'round-1' }]);
    await view.unmount();
  }
});

test('Review resumes incomplete and interrupted current rounds', async () => {
  for (const status of ['incomplete', 'interrupted'] as const) {
    const resumes: unknown[] = [];
    const round = roundRecord({
      status,
      reviewers: [
        {
          stage: 'comprehension',
          name: 'comprehension',
          cli: 'claude',
          model: 'sonnet',
          effort: '',
          status: 'finished',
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
          status: 'failed',
          error: 'invalid_response: bad json',
          usage: null,
          summary: null,
        },
      ],
    });
    const view = await mountPanel({
      lang: 'es',
      project: projectFixture({ changes: [changeFor('to_review')] }),
      requests: {
        'change.get': detailFixture({
          summary: changeFor('to_review'),
          rounds: [roundSummary({ status, reviewerCount: 2, reviewersFinished: 1 })],
          lastRound: round,
        }),
        'review.resume': (input) => {
          resumes.push(input);
          return { ok: true };
        },
      },
    });
    await openDetail(view, 'es');
    assert.ok(
      view.find({
        text: status === 'incomplete' ? 'Ronda incompleta' : 'Ronda interrumpida',
      }),
    );
    const resume = view.find({ role: 'button', text: 'Continuar ronda' });
    assert.ok(resume);
    await view.press(resume);
    await view.settled();
    assert.deepEqual(resumes, [{ workspaceId: 'ws1', change: 'add-login', roundId: 'round-1' }]);
    await view.unmount();
  }
});

test('Review marks earlier-version rounds and shows clean convergence and comprehension', async () => {
  const earlier = roundRecord({
    id: 'round-old',
    planHash: 'old-hash',
    status: 'finished',
    reviewers: [
      {
        stage: 'comprehension',
        name: 'comprehension',
        cli: 'claude',
        model: 'haiku',
        effort: '',
        status: 'finished',
        error: null,
        usage: null,
        summary: 'old summary',
        whatThisProposes: 'Adds old login',
        howTheSystemWorks: 'Old flow text.',
      },
    ],
  });
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_review')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('to_review'),
        rounds: [
          roundSummary({
            id: 'round-old',
            planHash: 'old-hash',
            current: false,
            clean: true,
            reviewerCount: 1,
            reviewersFinished: 1,
          }),
        ],
        lastRound: earlier,
        convergence: { cleanRounds: 1, roundsWithoutConvergence: 0 },
      }),
    },
  });
  await openDetail(view, 'es');
  assert.ok(view.find({ text: 'Versión anterior del plan' }));
  assert.ok(view.find({ text: 'Resumen de comprensión' }));
  assert.ok(view.find({ text: 'Adds old login' }));
  assert.ok(view.find({ text: 'Old flow text.' }));
  assert.ok(view.find({ text: '1 de 2 rondas limpias seguidas' }));
  assert.equal(view.find({ role: 'button', text: 'Continuar ronda' }), null);
  assert.ok(view.find({ role: 'button', text: 'Iniciar revisión' }));
  const cleanRound = roundRecord({
    status: 'finished',
    reviewers: [
      {
        stage: 'comprehension',
        name: 'comprehension',
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        status: 'finished',
        error: null,
        usage: null,
        summary: 'ok',
        whatThisProposes: 'Adds email login',
        howTheSystemWorks: 'Form to auth.',
      },
    ],
  });
  const clean = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_approve')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('to_approve'),
        rounds: [roundSummary({ reviewerCount: 1, reviewersFinished: 1, clean: true })],
        lastRound: cleanRound,
        convergence: { cleanRounds: 2, roundsWithoutConvergence: 0 },
      }),
    },
  });
  await openDetail(clean, 'es');
  assert.ok(clean.find({ text: 'Limpia' }));
  assert.ok(clean.find({ text: 'El plan converge: 2 rondas limpias seguidas.' }));
  await clean.unmount();
  const notConverged = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_decide')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('to_decide'),
        rounds: [roundSummary({ clean: false })],
        convergence: { cleanRounds: 0, roundsWithoutConvergence: 5 },
      }),
    },
  });
  await openDetail(notConverged, 'es');
  assert.ok(notConverged.find({ text: 'No limpia' }));
  assert.ok(notConverged.find({ text: /5 rondas sin converger/ }));
  await notConverged.unmount();
  await view.unmount();
});

// ---------------------------------------------------------------------------
// Findings

test('Findings are grouped in four groups with severity, file, quote, reports and previous reason', async () => {
  for (const lang of LANGS) {
    const findings: FindingView[] = [
      findingView(),
      findingView({
        finding: { key: 'r:2', file: 'design.md', quote: 'Other quote', severity: 'major' },
        previousDecision: decision({ decision: 'dismissed', severity: 'nit', reason: 'Old dismissal' }),
      }),
      findingView({
        finding: { key: 'r:3', file: 'tasks.md', quote: 'Task quote', severity: 'major' },
        status: 'accepted',
        decision: decision({ decision: 'accepted' }),
      }),
      findingView({
        finding: { key: 'r:4', file: 'tasks.md', quote: 'Dismissed quote', severity: 'nit' },
        status: 'dismissed',
        decision: decision({ decision: 'dismissed', severity: 'nit', reason: 'Style only' }),
      }),
      findingView({
        finding: { key: 'r:5', file: 'proposal.md', quote: 'Invented quote', verified: false, severity: 'major' },
        status: 'unverified',
      }),
    ];
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('to_decide')] }),
      requests: {
        'change.get': detailFixture({ summary: changeFor('to_decide'), findings }),
      },
    });
    await openDetail(view, lang);
    assert.ok(view.find({ text: `${t(lang, 'findingsGroupPending')} (2)` }));
    assert.ok(view.find({ text: `${t(lang, 'findingsGroupAccepted')} (1)` }));
    assert.ok(view.find({ text: `${t(lang, 'findingsGroupDismissed')} (1)` }));
    assert.ok(view.find({ text: `${t(lang, 'findingsGroupUnverified')} (1)` }));
    assert.ok(view.find({ text: t(lang, 'severityBlocker') }));
    assert.ok(view.find({ text: t(lang, 'severityMajor') }));
    assert.ok(view.find({ text: t(lang, 'severityNit') }));
    assert.ok(view.find({ text: 'Missing error path' }));
    assert.ok(view.find({ text: 'Add an error handler' }));
    assert.ok(view.find({ text: 'Invented quote' }));
    assert.ok(view.find({ text: /Old dismissal/ }));
    assert.ok(view.find({ text: /Style only/ }));
    assert.ok(view.find({ text: t(lang, 'findingsNotVerified') }));
    await view.unmount();
  }
});

test('Findings file opens, accept, dismiss requiring reason, undo, approval warning and refresh keeps reason', async () => {
  const decides: unknown[] = [];
  const opens: unknown[] = [];
  const files: ChangeGetResponse['files'] = [
    { relativePath: 'proposal.md', path: 'openspec/changes/add-login/proposal.md', hash: 'h1' },
  ];
  let currentDetail = detailFixture({
    summary: changeFor('to_decide'),
    files,
    findings: [findingView()],
  });
  let currentProject = projectFixture({ changes: [changeFor('to_decide')] });
  const view = await mountPanel({
    lang: 'es',
    project: currentProject,
    requests: {
      'project.get': () => currentProject,
      'change.get': () => currentDetail,
      'file.open': (input) => {
        opens.push(input);
        return { ok: true };
      },
      'finding.decide': (input) => {
        decides.push(input);
        return { ok: true };
      },
    },
  });
  await openDetail(view, 'es');
  await view.press({ role: 'button', text: 'proposal.md' });
  await view.settled();
  assert.deepEqual(opens, [{ workspaceId: 'ws1', path: 'openspec/changes/add-login/proposal.md' }]);
  await view.press({ role: 'button', text: 'Aceptar' });
  await view.settled();
  assert.deepEqual(decides, [
    {
      workspaceId: 'ws1',
      change: 'add-login',
      planHash: 'hash-1',
      key: 'r:["proposal.md","Add login"]',
      decision: 'accepted',
    },
  ]);
  decides.length = 0;
  await view.press({ role: 'button', text: 'Descartar' });
  await view.settled();
  assert.equal(decides.length, 0);
  const reason = view.find({ type: 'Input', label: 'Motivo del descarte' });
  assert.ok(reason);
  await view.type(reason, 'No aplica aquí');
  await view.settled();
  // Background refresh must keep the typed dismissal reason.
  await view.post('project.changed', { project: true, changes: ['add-login'], capabilities: [] });
  await view.settled();
  assert.equal(
    view.valueOf(view.find({ type: 'Input', label: 'Motivo del descarte' }) ?? {}),
    'No aplica aquí',
  );
  assert.equal(decides.length, 0);
  await view.press({ role: 'button', text: 'Descartar' });
  await view.settled();
  assert.deepEqual(decides, [
    {
      workspaceId: 'ws1',
      change: 'add-login',
      planHash: 'hash-1',
      key: 'r:["proposal.md","Add login"]',
      decision: 'dismissed',
      reason: 'No aplica aquí',
    },
  ]);
  await view.unmount();

  // Blank reason for a blocker is rejected without sending anything.
  const decides2: unknown[] = [];
  const blocker = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_decide')] }),
    requests: {
      'change.get': detailFixture({ summary: changeFor('to_decide'), findings: [findingView()] }),
      'finding.decide': (input) => {
        decides2.push(input);
        return { ok: true };
      },
    },
  });
  await openDetail(blocker, 'es');
  await blocker.press({ role: 'button', text: 'Descartar' });
  await blocker.settled();
  await blocker.press({ role: 'button', text: 'Descartar' });
  await blocker.settled();
  assert.equal(decides2.length, 0);
  assert.ok(blocker.find({ text: 'Escribe un motivo para descartar un hallazgo bloqueante o importante.' }));
  await blocker.unmount();

  // Undo and approved-plan warning.
  const decides3: unknown[] = [];
  const accepted = findingView({
    status: 'accepted',
    decision: decision({ decision: 'accepted' }),
  });
  const approved = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_decide')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('to_decide'),
        findings: [findingView()],
        approval: approvalRecord(),
      }),
      'finding.decide': (input) => {
        decides3.push(input);
        return { ok: true };
      },
    },
  });
  await openDetail(approved, 'es');
  await approved.press({ role: 'button', text: 'Aceptar' });
  await approved.settled();
  assert.equal(decides3.length, 0);
  assert.ok(approved.find({ text: 'Este plan está aprobado. Cambiar una decisión retira la aprobación.' }));
  await approved.press({ role: 'button', text: 'Cambiar de todos modos' });
  await approved.settled();
  assert.deepEqual(decides3, [
    {
      workspaceId: 'ws1',
      change: 'add-login',
      planHash: 'hash-1',
      key: 'r:["proposal.md","Add login"]',
      decision: 'accepted',
    },
  ]);
  await approved.unmount();

  const undo = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_decide')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('to_decide'),
        findings: [accepted],
        approval: approvalRecord(),
      }),
      'finding.decide': (input) => {
        (decides as unknown[]).push(input);
        return { ok: true };
      },
    },
  });
  decides.length = 0;
  await openDetail(undo, 'es');
  await undo.press({ role: 'button', text: 'Deshacer' });
  await undo.settled();
  assert.equal(decides.length, 0);
  assert.ok(undo.find({ text: 'Este plan está aprobado. Cambiar una decisión retira la aprobación.' }));
  await undo.press({ role: 'button', text: 'Cambiar de todos modos' });
  await undo.settled();
  assert.equal(decides.length, 1);
  assert.deepEqual(decides[0], {
    workspaceId: 'ws1',
    change: 'add-login',
    planHash: 'hash-1',
    key: 'r:["proposal.md","Add login"]',
    decision: null,
  });
  await undo.unmount();
});

test('Automatic checks are not dismissable and Fix reports reusesDrafter and sends the request', async () => {
  const auto = findingView({
    finding: {
      key: 'c:["tasks_zero","add-login"]',
      source: 'check',
      severity: 'blocker',
      file: 'tasks.md',
      quote: '',
      verified: true,
      reports: [{ reviewer: 'tasks_zero', problem: 'No tasks', suggestion: '' }],
    },
    status: 'accepted',
    autoAccepted: true,
    dismissable: false,
  });
  const fixes: unknown[] = [];
  const focus: unknown[] = [];
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_fix')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('to_fix'),
        findings: [auto],
        reusesDrafter: true,
      }),
      'change.fix': (input) => {
        fixes.push(input);
        return { terminalId: 'term-fix' };
      },
      'terminal.focus': (input) => {
        focus.push(input);
        return { ok: true };
      },
    },
  });
  await openDetail(view, 'es');
  assert.ok(view.find({ text: 'Comprobación automática' }));
  assert.ok(view.find({ text: 'Aceptado automáticamente' }));
  assert.equal(view.find({ role: 'button', text: 'Descartar' }), null);
  assert.ok(view.find({ text: 'Se enviará al agente que redactó el cambio.' }));
  await view.press({ role: 'button', text: 'Corregir' });
  await view.settled();
  assert.deepEqual(fixes, [
    { workspaceId: 'ws1', change: 'add-login', planHash: 'hash-1' },
  ]);
  assert.deepEqual(focus, [{ workspaceId: 'ws1', terminalId: 'term-fix' }]);
  await view.unmount();

  const opened = await mountPanel({
    lang: 'en',
    project: projectFixture({ changes: [changeFor('to_fix')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('to_fix'),
        findings: [auto],
        reusesDrafter: false,
      }),
    },
  });
  await openDetail(opened, 'en');
  assert.ok(opened.find({ text: t('en', 'fixOpensNew') }));
  await opened.unmount();
});

// ---------------------------------------------------------------------------
// Approval and archive

test('Approve sends reviewed and unreviewed requests with explicit confirmation and shows approval state', async () => {
  for (const lang of LANGS) {
    const approves: unknown[] = [];
    const reviewed = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('to_approve')] }),
      requests: {
        'change.get': detailFixture({
          summary: changeFor('to_approve'),
          rounds: [roundSummary()],
        }),
        'plan.approve': (input) => {
          (approves as unknown[]).push(input);
          return { ok: true };
        },
      },
    });
    await openDetail(reviewed, lang);
    await reviewed.press({ role: 'button', text: t(lang, 'actionApprove') });
    await reviewed.settled();
    assert.deepEqual(approves, [
      { workspaceId: 'ws1', change: 'add-login', planHash: 'hash-1', unreviewed: false },
    ]);
    await reviewed.unmount();

    const unreviewed = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('to_review')] }),
      requests: {
        'change.get': detailFixture({
          summary: changeFor('to_review'),
          rounds: [],
          approval: approvalRecord({ planHash: 'old-hash', reviewMode: 'quick' }),
        }),
        'plan.approve': (input) => {
          (approves as unknown[]).push(input);
          return { ok: true };
        },
      },
    });
    approves.length = 0;
    await openDetail(unreviewed, lang);
    assert.ok(unreviewed.find({ text: t(lang, 'approvalPrevious') }));
    assert.ok(unreviewed.find({ text: t(lang, 'approvalOutdated') }));
    await unreviewed.press({ role: 'button', text: t(lang, 'actionApprove') });
    await unreviewed.settled();
    assert.equal(approves.length, 0);
    assert.ok(unreviewed.find({ text: t(lang, 'approvalUnreviewedWarning') }));
    await unreviewed.press({ role: 'button', text: t(lang, 'approvalUnreviewedConfirm') });
    await unreviewed.settled();
    assert.deepEqual(approves, [
      { workspaceId: 'ws1', change: 'add-login', planHash: 'hash-1', unreviewed: true },
    ]);
    await unreviewed.unmount();

    const current = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('to_fix')] }),
      requests: {
        'change.get': detailFixture({
          summary: changeFor('to_fix', { warnings: ['approval_suspended'] }),
          approval: approvalRecord(),
        }),
      },
    });
    await openDetail(current, lang);
    assert.ok(current.find({ text: t(lang, 'approvalCurrent') }));
    assert.ok(current.find({ text: t(lang, 'approvalSuspended') }));
    assert.ok(current.find({ text: t(lang, 'approvalCurrentAt', { date: '2026-12-28', mode: t(lang, 'approvalModeFull') }) }));
    await current.unmount();
  }
});

test('Archive from the list confirms with name, specs and registry, then shows totals', async () => {
  for (const lang of LANGS) {
    const archives: unknown[] = [];
    let archived = false;
    const project = () =>
      projectFixture({
        changes: archived ? [] : [changeFor('ready_to_archive')],
      });
    const view = await mountPanel({
      lang,
      project: project(),
      requests: {
        'project.get': project,
        'change.get': detailFixture({
          summary: changeFor('ready_to_archive'),
          approval: approvalRecord(),
          files: [
            { relativePath: 'proposal.md', path: 'openspec/changes/add-login/proposal.md', hash: 'h1' },
            { relativePath: 'specs/login/spec.md', path: 'openspec/changes/add-login/specs/login/spec.md', hash: 'h2' },
            { relativePath: 'specs/billing/spec.md', path: 'openspec/changes/add-login/specs/billing/spec.md', hash: 'h3' },
          ],
        }),
        'change.archive': (input) => {
          archives.push(input);
          archived = true;
          return {
            totals: { added: 2, modified: 1, removed: 3, renamed: 4 },
            archivedWithoutBreakdown: false,
          };
        },
      },
    });
    await view.press({ role: 'button', text: t(lang, 'actionArchive') });
    await view.settled();
    assert.equal(archives.length, 0);
    assert.ok(view.find({ text: t(lang, 'archiveConfirmTitle', { change: 'add-login' }) }));
    assert.ok(view.find({ text: t(lang, 'archiveConfirmSpecs', { specs: 'billing, login' }) }));
    assert.ok(view.find({ text: t(lang, 'archiveConfirmRegistry') }));
    await view.press({ role: 'button', text: t(lang, 'archiveConfirmAction') });
    await view.settled();
    assert.deepEqual(archives, [
      { workspaceId: 'ws1', change: 'add-login', planHash: 'hash-1' },
    ]);
    assert.ok(view.find({ text: t(lang, 'archiveResultTitle', { change: 'add-login' }) }));
    assert.ok(view.find({ text: t(lang, 'archiveTotalsAdded', { count: 2 }) }));
    assert.ok(view.find({ text: t(lang, 'archiveTotalsModified', { count: 1 }) }));
    assert.ok(view.find({ text: t(lang, 'archiveTotalsRemoved', { count: 3 }) }));
    assert.ok(view.find({ text: t(lang, 'archiveTotalsRenamed', { count: 4 }) }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await view.settled();
    assert.ok(treeHasText(view, t(lang, 'changesEmptyTitle')));
    await view.unmount();
  }
});

test('Archive in the detail confirms, shows absent totals and never blocks on a missing comparison', async () => {
  const archives: unknown[] = [];
  let archived = false;
  const project = () =>
    projectFixture({
      changes: archived ? [] : [changeFor('ready_to_archive')],
    });
  const view = await mountPanel({
    lang: 'es',
    project: project(),
    requests: {
      'project.get': project,
      'change.get': detailFixture({
        summary: changeFor('ready_to_archive'),
        approval: approvalRecord(),
        drift: null,
        files: [
          { relativePath: 'proposal.md', path: 'openspec/changes/add-login/proposal.md', hash: 'h1' },
        ],
      }),
      'change.archive': (input) => {
        archives.push(input);
        archived = true;
        return { totals: null, archivedWithoutBreakdown: true };
      },
    },
  });
  await openDetail(view, 'es');
  assert.ok(view.find({ text: 'Se recomienda comparar con el código antes de archivar; no es obligatorio.' }));
  const archiveButtons = view.findAll({ role: 'button', text: 'Archivar' });
  const archive = archiveButtons[archiveButtons.length - 1];
  assert.ok(archive);
  assert.equal(archive.disabled, false);
  await view.press(archive);
  await view.settled();
  assert.equal(archives.length, 0);
  assert.ok(view.find({ text: '¿Archivar «add-login»?' }));
  await view.press({ role: 'button', text: 'Confirmar archivado' });
  await view.settled();
  assert.deepEqual(archives, [
    { workspaceId: 'ws1', change: 'add-login', planHash: 'hash-1' },
  ]);
  assert.ok(view.find({ text: '«add-login» se archivó.' }));
  assert.ok(view.find({ text: 'Se archivó sin desglose.' }));
  await view.unmount();
});

// ---------------------------------------------------------------------------
// Specs / drift

function driftRecord(
  overrides: Partial<DriftCapabilityView> = {},
): DriftCapabilityView {
  return {
    kind: 'capability',
    capability: 'alpha',
    version: 1,
    cli: 'claude',
    model: 'sonnet',
    effort: '',
    specHash: 'spec-hash',
    head: 'abc1234def',
    worktreeHash: 'wt-hash',
    at: '2026-12-28T10:00:00.000Z',
    status: 'match',
    error: null,
    differences: [],
    outdated: false,
    ...overrides,
  };
}

function capability(name: string, comparison: CapabilitySummary['comparison']): CapabilitySummary {
  return { name, comparison };
}

test('Specs results show no differences with date and commit, and failed reads not compared', async () => {
  for (const lang of LANGS) {
    const capabilities = [
      capability('alpha', {
        status: 'match',
        at: '2026-12-28T10:00:00.000Z',
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        differenceCount: 0,
        outdated: false,
      }),
      capability('beta', {
        status: 'failed',
        at: '2026-12-27T10:00:00.000Z',
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        differenceCount: 0,
        outdated: false,
      }),
    ];
    const view = await mountPanel({
      lang,
      project: projectFixture({ capabilities }),
      persisted: { plugin: { panelTab: 'specs' } },
      requests: {
        'drift.get': (input: { capability?: string }) =>
          input.capability === 'alpha'
            ? driftRecord({ capability: 'alpha' })
            : driftRecord({
                capability: 'beta',
                status: 'failed',
                at: '2026-12-27T10:00:00.000Z',
                error: 'claude: quota exceeded',
                head: 'def5678',
              }),
      },
    });
    assert.ok(view.find({ text: t(lang, 'driftMatch') }));
    assert.ok(view.find({ text: t(lang, 'driftDateCommit', { date: '2026-12-28', head: 'abc1234' }) }));
    assert.ok(view.find({ text: t(lang, 'driftFailed') }));
    assert.ok(view.find({ text: 'claude: quota exceeded' }));
    assert.ok(view.find({ text: t(lang, 'driftDateCommit', { date: '2026-12-27', head: 'def5678' }) }));
    // one "Sin diferencias" only from alpha; beta is not compared
    assert.equal(view.findAll({ text: t(lang, 'driftMatch') }).length, 1);
    await view.unmount();
  }
});

test('Specs differences show evidence, verify only deviations and mark outdated', async () => {
  for (const lang of LANGS) {
    const capabilities = [
      capability('alpha', {
        status: 'differences',
        at: '2026-12-28T10:00:00.000Z',
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        differenceCount: 3,
        outdated: true,
      }),
    ];
    const opens: unknown[] = [];
    const view = await mountPanel({
      lang,
      project: projectFixture({ capabilities }),
      persisted: { plugin: { panelTab: 'specs' } },
      requests: {
        'drift.get': driftRecord({
          capability: 'alpha',
          status: 'differences',
          outdated: true,
          differences: [
            {
              requirement: 'Requirement one',
              kind: 'deviation',
              priority: 'high',
              specSays: 'Spec text one',
              codeDoes: 'Code text one',
              file: 'src/app.ts',
              quote: 'const value = 2;',
              action: 'code',
              verified: true,
            },
            {
              requirement: 'Requirement two',
              kind: 'deviation',
              priority: 'medium',
              specSays: 'Spec text two',
              codeDoes: 'Code text two',
              file: 'src/app.ts',
              quote: 'invented quote',
              action: 'spec',
              verified: false,
            },
            {
              requirement: 'Requirement three',
              kind: 'missing',
              priority: 'low',
              specSays: 'Spec text three',
              codeDoes: 'Code text three',
              file: '',
              quote: '',
              action: 'code',
              verified: false,
            },
          ],
        }),
        'file.open': (input) => {
          opens.push(input);
          return { ok: true };
        },
      },
    });
    assert.ok(view.find({ text: t(lang, 'driftDifferencesMany', { count: 3 }) }));
    assert.ok(view.find({ text: t(lang, 'driftOutdated') }));
    assert.ok(view.find({ text: 'Requirement one' }));
    assert.ok(view.find({ text: t(lang, 'driftKindMissing') }));
    assert.ok(view.find({ text: t(lang, 'driftKindDeviation') }));
    assert.ok(view.find({ text: t(lang, 'driftPriorityHigh') }));
    assert.ok(view.find({ text: t(lang, 'driftPriorityMedium') }));
    assert.ok(view.find({ text: t(lang, 'driftPriorityLow') }));
    assert.ok(view.find({ text: 'Spec text one' }));
    assert.ok(view.find({ text: 'Code text one' }));
    assert.ok(view.find({ text: 'const value = 2;' }));
    assert.ok(view.find({ text: t(lang, 'driftActionCode') }));
    assert.ok(view.find({ text: t(lang, 'driftActionSpec') }));
    assert.equal(view.findAll({ text: t(lang, 'driftNotVerified') }).length, 1);
    const files = view.findAll({ role: 'button', text: 'src/app.ts' });
    assert.ok(files.length >= 1);
    await view.press(files[0] ?? files[0]!);
    await view.settled();
    assert.deepEqual(opens, [{ workspaceId: 'ws1', path: 'src/app.ts' }]);
    await view.unmount();
  }
});

test('Specs selects capabilities, shows reviewer count and Compare profile, and sends drift.start', async () => {
  for (const lang of LANGS) {
    const starts: unknown[] = [];
    const saveCalls: unknown[] = [];
    const capabilities = [
      capability('alpha', {
        status: 'match',
        at: '2026-12-28T10:00:00.000Z',
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        differenceCount: 0,
        outdated: false,
      }),
      capability('beta', null),
    ];
    const view = await mountPanel({
      lang,
      project: projectFixture({ capabilities }),
      persisted: { plugin: { panelTab: 'specs' } },
      requests: {
        'models.get': modelsFixture,
        'drift.get': driftRecord({ capability: 'alpha' }),
        'drift.start': (input) => {
          starts.push(input);
          return { ok: true };
        },
        'profiles.set': (input) => {
          saveCalls.push(input);
          return { ok: true };
        },
      },
    });
    await view.toggle({ type: 'Checkbox', label: 'alpha' });
    await view.settled();
    assert.ok(view.find({ text: t(lang, 'driftReviewerCountOne') }));
    await view.toggle({ type: 'Checkbox', label: 'beta' });
    await view.settled();
    assert.ok(view.find({ text: t(lang, 'driftReviewerCount', { count: 2 }) }));
    await view.press({ role: 'button', text: t(lang, 'profileOverride') });
    await view.settled();
    await view.select({ type: 'Select', label: t(lang, 'fieldModel') }, 'claude-opus-5-6');
    await view.settled();
    await view.select({ type: 'Select', label: t(lang, 'fieldEffort') }, 'high');
    await view.settled();
    await view.press({ role: 'button', text: t(lang, 'driftCompare') });
    await view.settled();
    assert.equal(saveCalls.length, 0);
    assert.deepEqual(starts, [
      {
        workspaceId: 'ws1',
        capabilities: ['alpha', 'beta'],
        profile: { agent: 'claude', model: 'claude-opus-5-6', effort: 'high' },
      },
    ]);
    await view.unmount();
  }
});

test('Specs choose differences and create a change with exact refs and typed text surviving refresh', async () => {
  for (const lang of LANGS) {
    const creates: unknown[] = [];
    const focus: unknown[] = [];
    let currentProject = projectFixture({
      capabilities: [
        capability('alpha', {
          status: 'differences',
          at: '2026-12-28T10:00:00.000Z',
          cli: 'claude',
          model: 'sonnet',
          effort: '',
          differenceCount: 2,
          outdated: false,
        }),
      ],
    });
    const view = await mountPanel({
      lang,
      project: currentProject,
      persisted: { plugin: { panelTab: 'specs' } },
      requests: {
        'project.get': () => currentProject,
        'drift.get': driftRecord({
          capability: 'alpha',
          status: 'differences',
          differences: [
            {
              requirement: 'First requirement',
              kind: 'missing',
              priority: 'high',
              specSays: 'Spec one',
              codeDoes: 'Code one',
              file: '',
              quote: '',
              action: 'code',
              verified: false,
            },
            {
              requirement: 'Second requirement',
              kind: 'deviation',
              priority: 'medium',
              specSays: 'Spec two',
              codeDoes: 'Code two',
              file: 'src/b.ts',
              quote: 'b',
              action: 'spec',
              verified: true,
            },
          ],
        }),
        'change.create': (input) => {
          creates.push(input);
          return { terminalId: 'term-new' };
        },
        'terminal.focus': (input) => {
          focus.push(input);
          return { ok: true };
        },
      },
    });
    await view.toggle({
      type: 'Checkbox',
      label: t(lang, 'driftSelectDifference', { requirement: 'First requirement' }),
    });
    await view.toggle({
      type: 'Checkbox',
      label: t(lang, 'driftSelectDifference', { requirement: 'Second requirement' }),
    });
    await view.settled();
    assert.ok(view.find({ text: t(lang, 'driftSelectedCount', { count: 2 }) }));
    const name = view.find({ type: 'Input', label: t(lang, 'driftCreateNameLabel') });
    const description = view.find({
      type: 'Textarea',
      label: t(lang, 'driftCreateDescriptionLabel'),
    });
    assert.ok(name);
    assert.ok(description);
    await view.type(name, 'fix-drift');
    await view.type(description, 'Fix these differences');
    await view.settled();
    // Background refresh keeps typed text and selection.
    currentProject = projectFixture({
      capabilities: [
        capability('alpha', {
          status: 'differences',
          at: '2026-12-28T10:00:00.000Z',
          cli: 'claude',
          model: 'sonnet',
          effort: '',
          differenceCount: 2,
          outdated: false,
        }),
      ],
    });
    await view.post('project.changed', { project: true, changes: [], capabilities: ['alpha'] });
    await view.settled();
    assert.equal(
      view.valueOf(view.find({ type: 'Input', label: t(lang, 'driftCreateNameLabel') }) ?? {}),
      'fix-drift',
    );
    assert.equal(
      view.valueOf(
        view.find({ type: 'Textarea', label: t(lang, 'driftCreateDescriptionLabel') }) ?? {},
      ),
      'Fix these differences',
    );
    await view.press({ role: 'button', text: t(lang, 'driftCreateSubmit') });
    await view.settled();
    assert.deepEqual(creates, [
      {
        workspaceId: 'ws1',
        name: 'fix-drift',
        description: 'Fix these differences',
        differences: [
          { capability: 'alpha', at: '2026-12-28T10:00:00.000Z', index: 0 },
          { capability: 'alpha', at: '2026-12-28T10:00:00.000Z', index: 1 },
        ],
      },
    ]);
    assert.deepEqual(focus, [{ workspaceId: 'ws1', terminalId: 'term-new' }]);
    await view.unmount();
  }
});

test('Change detail compares an implemented change and creates a change from its differences', async () => {
  const starts: unknown[] = [];
  const creates: unknown[] = [];
  const difference = {
    requirement: 'Req detail',
    kind: 'deviation' as const,
    priority: 'high' as const,
    specSays: 'Spec detail',
    codeDoes: 'Code detail',
    file: 'src/a.ts',
    quote: 'a',
    action: 'code' as const,
    verified: false,
  };
  const drift = {
    capabilities: {
      alpha: driftRecord({
        capability: 'alpha',
        status: 'differences',
        outdated: true,
        at: '2026-12-27T10:00:00.000Z',
        differences: [difference],
      }) as unknown as ChangeGetResponse['drift'] extends null
        ? never
        : NonNullable<ChangeGetResponse['drift']>['capabilities'][string],
    },
    outdated: true,
    at: '2026-12-27T10:00:00.000Z',
  };
  const view = await mountPanel({
    lang: 'en',
    project: projectFixture({ changes: [changeFor('ready_to_archive')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('ready_to_archive'),
        approval: approvalRecord(),
        drift,
      }),
      'drift.start': (input) => {
        starts.push(input);
        return { ok: true };
      },
      'change.create': (input) => {
        creates.push(input);
        return { terminalId: 'term-new' };
      },
      'terminal.focus': { ok: true },
    },
  });
  await openDetail(view, 'en');
  assert.ok(view.find({ text: 'deviation' }) || view.find({ text: 'Deviation' }));
  assert.ok(view.find({ text: 'Not verified' }));
  assert.ok(view.find({ text: 'Req detail' }));
  assert.ok(view.find({ text: 'Spec detail' }));
  assert.ok(view.find({ text: 'Code detail' }));
  const compare = view.findAll({ role: 'button', text: 'Compare with the code' })[0];
  assert.ok(compare);
  await view.press(compare);
  await view.settled();
  assert.deepEqual(starts, [{ workspaceId: 'ws1', change: 'add-login' }]);
  await view.toggle({ type: 'Checkbox', label: 'Select: Req detail' });
  await view.settled();
  await view.type({ type: 'Input', label: 'Name' }, 'fix-detail');
  await view.type({ type: 'Textarea', label: 'What do you want to achieve?' }, 'Fix detail diff');
  await view.press({ role: 'button', text: 'Create change' });
  await view.settled();
  assert.deepEqual(creates, [
    {
      workspaceId: 'ws1',
      name: 'fix-detail',
      description: 'Fix detail diff',
      differences: [
        {
          change: 'add-login',
          capability: 'alpha',
          at: '2026-12-27T10:00:00.000Z',
          index: 0,
        },
      ],
    },
  ]);
  assert.ok(view.find({ role: 'button', text: 'Compare with the code' }));
  await view.unmount();
});

// ---------------------------------------------------------------------------
// Jobs, failures, failure detail, models text and name rule

test('Change detail shows job failures and job history with agent, model and date', async () => {
  for (const lang of LANGS) {
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('to_fix')] }),
      requests: {
        'change.get': detailFixture({
          summary: changeFor('to_fix'),
          failures: [
            {
              phase: 'implement',
              terminalId: 'term-1',
              outcome: 'failure',
              at: Date.UTC(2026, 11, 28, 9, 0, 0),
            },
          ],
          jobs: [
            {
              phase: 'draft',
              agent: 'claude',
              model: 'claude-sonnet-5-6',
              effort: 'high',
              at: '2026-12-27T10:00:00.000Z',
            },
            {
              phase: 'implement',
              agent: 'codex',
              model: '',
              effort: '',
              at: '2026-12-28T10:00:00.000Z',
            },
          ],
        }),
      },
    });
    await openDetail(view, lang);
    assert.ok(view.find({ text: t(lang, 'sectionFailures') }));
    assert.ok(view.find({ text: /failure.*2026-12-28/ }));
    assert.ok(view.find({ text: t(lang, 'sectionJobs') }));
    assert.ok(view.find({ text: /claude.*claude-sonnet-5-6.*2026-12-27/ }));
    assert.ok(view.find({ text: /codex.*2026-12-28/ }));
    await view.unmount();
  }
});

test('Failure detail from external CLIs is displayed as plain text under the translated reason', async () => {
  for (const lang of LANGS) {
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('approved')] }),
      requests: {
        'change.get': detailFixture({ summary: changeFor('approved') }),
        'change.implement': {
          error: { code: 'action_failed', reason: 'agent_launch_failed' },
          detail: 'orca: spawn ENOENT /custom/path/claude',
        },
      },
    });
    await view.press({ role: 'button', text: t(lang, 'actionImplement') });
    await view.settled();
    assert.ok(view.find({ text: t(lang, 'reason_agent_launch_failed') }));
    assert.ok(view.find({ text: 'orca: spawn ENOENT /custom/path/claude' }));
    await view.unmount();
  }
});

test('Custom model drafts survive refresh and save only on explicit commit; empty ids are rejected', async () => {
  const saves: unknown[] = [];
  let currentProject = projectFixture({ changes: [changeFor('to_review')] });
  const view = await mountPanel({
    lang: 'es',
    project: currentProject,
    persisted: { plugin: { panelTab: 'models' } },
    requests: {
      'project.get': () => currentProject,
      'models.get': modelsFixture,
      'profiles.set': (input) => {
        saves.push(input);
        return { ok: true };
      },
    },
  });
  const draftSelect = view.findAll({ type: 'Select', label: 'Modelo' })[0];
  assert.ok(draftSelect);
  await view.select(draftSelect, '__custom__');
  await view.settled();
  // Empty custom id is not saved.
  await view.press({ role: 'button', text: 'Guardar modelo' });
  await view.settled();
  assert.equal(saves.length, 0);
  assert.ok(view.find({ text: 'Escribe un identificador de modelo.' }));
  const input = view.find({ type: 'Input', label: 'Identificador del modelo' });
  assert.ok(input);
  await view.type(input, 'my-custom-model');
  await view.settled();
  assert.equal(saves.length, 0);
  await view.post('project.changed', { project: true, changes: [], capabilities: [] });
  await view.settled();
  assert.equal(
    view.valueOf(view.find({ type: 'Input', label: 'Identificador del modelo' }) ?? {}),
    'my-custom-model',
  );
  assert.equal(saves.length, 0);
  await view.press({ role: 'button', text: 'Guardar modelo' });
  await view.settled();
  assert.deepEqual(saves, [
    {
      workspaceId: 'ws1',
      phase: 'draft',
      profile: { agent: 'claude', model: 'my-custom-model', effort: '', custom: true },
    },
  ]);
  await view.unmount();
});

test('Change names must start with a letter and keep typed description across refresh', async () => {
  const creates: unknown[] = [];
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [] }),
    requests: {
      'change.create': (input) => {
        creates.push(input);
        return { terminalId: 'term-new' };
      },
      'terminal.focus': { ok: true },
    },
  });
  await view.press({ role: 'button', text: 'Nuevo cambio' });
  await view.settled();
  await view.type({ type: 'Input', label: 'Nombre' }, '1add-login');
  assert.ok(view.find({ text: 'Usa kebab-case: minúsculas y guiones, como add-login.' }));
  await view.press({ role: 'button', text: 'Crear cambio' });
  await view.settled();
  assert.equal(creates.length, 0);
  await view.type({ type: 'Input', label: 'Nombre' }, 'add-login', { replace: true });
  await view.type(
    { type: 'Textarea', label: '¿Qué quieres conseguir?' },
    'Entrar con email',
  );
  await view.post('project.changed', { project: true, changes: [], capabilities: [] });
  await view.settled();
  assert.equal(
    view.valueOf(view.find({ type: 'Textarea', label: '¿Qué quieres conseguir?' }) ?? {}),
    'Entrar con email',
  );
  await view.press({ role: 'button', text: 'Crear cambio' });
  await view.settled();
  assert.deepEqual(creates, [
    { workspaceId: 'ws1', name: 'add-login', description: 'Entrar con email' },
  ]);
  await view.unmount();
});

test('Approve is blocked with its condition and Archive explains pending tasks', async () => {
  const pending = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_decide')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('to_decide'),
        findings: [findingView()],
      }),
    },
  });
  await openDetail(pending, 'es');
  const approve = pending.find({ role: 'button', text: 'Aprobar' });
  assert.ok(approve);
  assert.equal(approve.disabled, true);
  assert.ok(pending.find({ text: 'Quedan hallazgos sin decidir.' }));
  await pending.unmount();

  const accepted = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_fix')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('to_fix'),
        findings: [findingView({ status: 'accepted', decision: decision() })],
      }),
    },
  });
  await openDetail(accepted, 'es');
  const approveAccepted = accepted.find({ role: 'button', text: 'Aprobar' });
  assert.ok(approveAccepted);
  assert.equal(approveAccepted.disabled, true);
  assert.ok(accepted.find({ text: 'Quedan hallazgos aceptados sin corregir.' }));
  await accepted.unmount();

  const tasks = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('approved')] }),
    requests: {
      'change.get': detailFixture({
        summary: changeFor('approved', { progress: { completed: 2, total: 5 } }),
        approval: approvalRecord(),
      }),
    },
  });
  await openDetail(tasks, 'es');
  assert.ok(tasks.find({ text: 'Quedan 3 tareas sin marcar.' }));
  const archives = tasks.findAll({ role: 'button', text: 'Archivar' });
  const archive = archives[archives.length - 1];
  assert.ok(archive);
  assert.equal(archive.disabled, true);
  await tasks.unmount();
});
