import { defineCheck } from 'orca/testing';
import {
  PHASE_DEFAULTS,
  resolveProfile,
} from './core/profiles.ts';
import type { StoredProfile } from './core/profiles.ts';
import type { FindingRecord } from './core/store.ts';
import type {
  CapabilitySummary,
  ChangeGetResponse,
  ChangeSummaryView,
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
  Stage,
  StageAction,
} from './protocol.ts';

const PHASES: readonly ProfilePhase[] = [
  'draft',
  'fix',
  'review',
  'implement',
  'drift',
];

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

function reviewers(): Record<ReviewerCli, ReviewerCliState> {
  return {
    claude: {
      cli: 'claude',
      status: 'passed',
      failedCheck: null,
      version: '2.1.0',
      admitted: true,
    },
    codex: {
      cli: 'codex',
      status: 'passed',
      failedCheck: null,
      version: '0.179.0',
      admitted: true,
    },
  };
}

function compatibility(
  overrides: Partial<ProjectCompatibility> = {},
): ProjectCompatibility {
  return {
    platform: 'darwin',
    workspace: {
      id: 'ws1',
      path: '/Users/test/project',
      kind: 'local',
      hostId: null,
    },
    workspaceReason: null,
    git: { ok: true },
    hasOpenSpecDir: true,
    blocker: null,
    openspec: {
      status: 'ok',
      version: '2.5.0',
      executablePath: '/opt/homebrew/bin/openspec',
    },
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
    pending: stage === 'to_decide' ? 2 : 0,
    action: STAGE_ACTIONS[stage],
    warnings: [],
    terminalId: stage === 'reviewing' ? 'term-reviewer' : null,
    registryDamaged: false,
    ...overrides,
  };
}

function project(overrides: Partial<ProjectGetResponse> = {}): ProjectGetResponse {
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

const modelsFixture: ModelsGetResponse = {
  status: 'available',
  fetchedAt: '2026-12-29T12:00:00.000Z',
  admittedReviewers: ['claude', 'codex'],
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
    {
      id: 'opencode',
      name: 'OpenCode',
      default: false,
      models: { status: 'unavailable', models: [] },
    },
  ],
};

const capabilities: CapabilitySummary[] = [
  { name: 'change-tracking', comparison: null },
  {
    name: 'openspec-compat',
    comparison: {
      status: 'match',
      at: '2026-12-28T10:00:00.000Z',
      cli: 'claude',
      model: 'sonnet',
      effort: '',
      differenceCount: 0,
      outdated: false,
    },
  },
  {
    name: 'plan-approval',
    comparison: {
      status: 'differences',
      at: '2026-12-27T10:00:00.000Z',
      cli: 'claude',
      model: 'sonnet',
      effort: '',
      differenceCount: 2,
      outdated: true,
    },
  },
  {
    name: 'spec-drift',
    comparison: {
      status: 'failed',
      at: '2026-12-26T10:00:00.000Z',
      cli: 'claude',
      model: 'sonnet',
      effort: '',
      differenceCount: 0,
      outdated: false,
    },
  },
];

function stageScenario(stage: Stage, overrides: Partial<ChangeSummaryView> = {}) {
  return {
    requests: {
      'project.get': project({ changes: [changeFor(stage, overrides)] }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  };
}


function detailFor(
  stage: Stage,
  overrides: Partial<ChangeGetResponse> = {},
): ChangeGetResponse {
  const summary = overrides.summary ?? changeFor(stage);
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
      {
        relativePath: 'specs/login/spec.md',
        path: `openspec/changes/${summary.name}/specs/login/spec.md`,
        hash: 'h2',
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

function approval() {
  return {
    version: 1 as const,
    planHash: 'hash-1',
    fileHashes: { 'proposal.md': 'h1' },
    reviewMode: 'full' as const,
    roundId: 'round-1',
    at: '2026-12-28T11:00:00.000Z',
  };
}

function roundSummary(overrides: Partial<ChangeGetResponse['rounds'][number]> = {}) {
  return {
    id: 'round-1',
    mode: 'full' as const,
    status: 'finished' as const,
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
        summary: 'Understood',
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

function findingFor(
  overrides: Partial<Omit<FindingView, 'finding'>> & { finding?: Partial<FindingRecord> } = {},
): FindingView {
  const { finding, ...rest } = overrides;
  const base = {
    key: finding?.key ?? 'r:["proposal.md","Add login"]',
    source: finding?.source ?? ('reviewer' as const),
    severity: finding?.severity ?? ('blocker' as const),
    file: finding?.file ?? 'proposal.md',
    quote: finding?.quote ?? 'Add login',
    verified: finding?.verified ?? true,
    reports: finding?.reports ?? [
      {
        reviewer: 'critique:design_critic',
        problem: 'Missing error path',
        suggestion: 'Add an error handler',
      },
    ],
  };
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

function detailScenario(detail: ChangeGetResponse, changes = [changeFor(detail.summary.stage)]) {
  return {
    persisted: { plugin: { selectedChange: detail.change } },
    requests: {
      'project.get': project({ changes }),
      'change.get': detail,
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  };
}

export default defineCheck({
  'stage-drafting': stageScenario('drafting'),
  'stage-reviewing': stageScenario('reviewing'),
  'stage-ready-to-archive': stageScenario('ready_to_archive'),
  'stage-implementing': stageScenario('implementing'),
  'stage-approved': stageScenario('approved'),
  'stage-to-fix': stageScenario('to_fix'),
  'stage-to-review': stageScenario('to_review'),
  'stage-to-decide': stageScenario('to_decide'),
  'stage-to-approve': stageScenario('to_approve'),
  'stage-approval-suspended': stageScenario('to_fix', {
    warnings: ['approval_suspended'],
  }),
  'stage-implementation-without-approval': stageScenario('to_review', {
    warnings: ['implementation_without_approval'],
  }),
  'terminal-action': stageScenario('approved', {
    action: 'focus_terminal',
    terminalId: 'term-drafter',
  }),

  'empty-changes': {
    requests: {
      'project.get': project({ changes: [] }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'error-project': {
    requests: {
      'project.get': {
        error: { code: 'action_failed', reason: 'internal_error' },
      },
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },

  'remote-workspace': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          workspace: {
            id: 'ws1',
            path: '/srv/project',
            kind: 'remote',
            hostId: 'ssh-1',
          },
          workspaceReason: 'remote_workspace',
          blocker: 'remote_workspace',
          actions: {
            createChange: false,
            draft: false,
            fix: false,
            review: false,
            decide: false,
            approve: false,
            implement: false,
            archive: false,
            drift: false,
          },
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  windows: {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          platform: 'win32',
          workspaceReason: 'unsupported_platform',
          blocker: 'unsupported_platform',
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'no-workspace': {
    requests: {
      'project.get': project({
        workspaceId: null,
        compatibility: compatibility({
          workspace: null,
          workspaceReason: 'no_workspace',
          blocker: 'no_workspace',
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'no-git': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          git: { ok: false },
          blocker: 'not_git_repository',
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'no-openspec': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          hasOpenSpecDir: false,
          blocker: 'no_openspec',
          openspec: { status: 'unavailable' },
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'openspec-missing': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          blocker: 'openspec_not_found',
          openspec: { status: 'missing', reason: 'openspec_not_found' },
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'openspec-old': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          blocker: 'openspec_too_old',
          openspec: {
            status: 'incompatible',
            reason: 'openspec_too_old',
            version: '1.6.0',
          },
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'openspec-incompatible': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          blocker: 'openspec_incompatible',
          openspec: {
            status: 'incompatible',
            reason: 'openspec_incompatible',
            version: '2.9.0',
            command: 'list --json',
            field: 'changes[].completedTasks',
          },
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'openspec-untested': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          openspec: { status: 'untested', version: '3.0.0' },
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'openspec-inside-repo': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          blocker: 'openspec_inside_repo',
          openspec: {
            status: 'missing',
            reason: 'openspec_inside_repo',
            executablePath: '/Users/test/project/node_modules/.bin/openspec',
          },
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'unsupported-config': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          blocker: 'unsupported_presets',
          guards: {
            ok: false,
            reason: 'unsupported_presets',
            file: 'openspec/config.yaml',
            line: 1,
          },
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'config-unreadable': {
    requests: {
      'project.get': project({
        compatibility: compatibility({
          blocker: 'config_unreadable',
          guards: {
            ok: false,
            reason: 'config_unreadable',
            file: 'openspec/config.yaml',
            line: 7,
          },
        }),
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },

  specs: {
    persisted: { plugin: { panelTab: 'specs' } },
    requests: {
      'project.get': project({ capabilities }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'specs-empty': {
    persisted: { plugin: { panelTab: 'specs' } },
    requests: {
      'project.get': project({ capabilities: [] }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },

  models: {
    persisted: { plugin: { panelTab: 'models' } },
    requests: {
      'project.get': project({
        profiles: profilesState({
          draft: { agent: 'codex', model: 'gpt-6-luna', effort: 'high' },
        }),
      }),
      'models.get': modelsFixture,
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'models-retired': {
    persisted: { plugin: { panelTab: 'models' } },
    requests: {
      'project.get': project({
        profiles: profilesState({
          implement: { agent: 'claude', model: 'claude-old-model', effort: '' },
        }),
      }),
      'models.get': modelsFixture,
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'models-unavailable': {
    persisted: { plugin: { panelTab: 'models' } },
    requests: {
      'project.get': project(),
      'models.get': {
        status: 'unavailable',
        agents: [],
        admittedReviewers: [],
        fetchedAt: null,
      },
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },

  'detail-review-running': detailScenario(
    detailFor('reviewing', {
      rounds: [roundSummary({ status: 'running', reviewerCount: 3, reviewersFinished: 1 })],
      lastRound: roundRecord(),
    }),
    [changeFor('reviewing')],
  ),
  'detail-review-incomplete': detailScenario(
    detailFor('to_review', {
      rounds: [roundSummary({ status: 'incomplete', reviewerCount: 2, reviewersFinished: 1 })],
      lastRound: roundRecord({
        status: 'incomplete',
        reviewers: roundRecord().reviewers.slice(0, 2),
      }),
    }),
  ),
  'detail-review-interrupted': detailScenario(
    detailFor('to_review', {
      rounds: [roundSummary({ status: 'interrupted', reviewerCount: 2, reviewersFinished: 1 })],
      lastRound: roundRecord({
        status: 'interrupted',
        reviewers: roundRecord().reviewers.slice(0, 2),
      }),
    }),
  ),
  'detail-review-clean': detailScenario(
    detailFor('to_approve', {
      rounds: [roundSummary({ reviewerCount: 1, reviewersFinished: 1, clean: true })],
      lastRound: roundRecord({
        status: 'finished',
        reviewers: roundRecord().reviewers.slice(0, 1),
      }),
      convergence: { cleanRounds: 1, roundsWithoutConvergence: 0 },
    }),
    [changeFor('to_approve')],
  ),
  'detail-review-earlier': detailScenario(
    detailFor('to_review', {
      rounds: [
        roundSummary({
          id: 'round-old',
          planHash: 'old-hash',
          current: false,
          reviewerCount: 1,
          reviewersFinished: 1,
          clean: true,
        }),
      ],
      lastRound: roundRecord({
        id: 'round-old',
        planHash: 'old-hash',
        status: 'finished',
        reviewers: roundRecord().reviewers.slice(0, 1),
      }),
    }),
  ),
  'detail-finding-pending': detailScenario(
    detailFor('to_decide', { findings: [findingFor()] }),
    [changeFor('to_decide')],
  ),
  'detail-finding-accepted': detailScenario(
    detailFor('to_fix', {
      findings: [
        findingFor({
          status: 'accepted',
          decision: {
            decision: 'accepted',
            reason: '',
            severity: 'blocker',
            reviewers: ['critique:design_critic'],
            planHash: 'hash-1',
            roundId: 'round-1',
            at: '2026-12-28T10:00:00.000Z',
          },
        }),
      ],
    }),
    [changeFor('to_fix')],
  ),
  'detail-finding-dismissed': detailScenario(
    detailFor('to_approve', {
      findings: [
        findingFor({
          finding: {
            ...findingFor().finding,
            severity: 'nit',
          },
          status: 'dismissed',
          decision: {
            decision: 'dismissed',
            reason: 'Style only',
            severity: 'nit',
            reviewers: ['critique:design_critic'],
            planHash: 'hash-1',
            roundId: 'round-1',
            at: '2026-12-28T10:00:00.000Z',
          },
        }),
      ],
    }),
    [changeFor('to_approve')],
  ),
  'detail-finding-unverified': detailScenario(
    detailFor('to_decide', {
      findings: [
        findingFor({
          finding: {
            ...findingFor().finding,
            verified: false,
            quote: 'Invented quote',
            severity: 'major',
          },
          status: 'unverified',
        }),
      ],
    }),
    [changeFor('to_decide')],
  ),
  'detail-approved': detailScenario(
    detailFor('approved', {
      approval: approval(),
      rounds: [roundSummary({ reviewerCount: 1, reviewersFinished: 1 })],
      lastRound: roundRecord({
        status: 'finished',
        reviewers: roundRecord().reviewers.slice(0, 1),
      }),
      convergence: { cleanRounds: 2, roundsWithoutConvergence: 0 },
    }),
    [changeFor('approved')],
  ),
  'detail-approval-suspended': detailScenario(
    detailFor('to_fix', {
      summary: changeFor('to_fix', { warnings: ['approval_suspended'] }),
      approval: approval(),
      findings: [
        findingFor({
          finding: {
            key: 'c:["tasks_zero","add-login"]',
            source: 'check',
            file: 'tasks.md',
            quote: '',
            reports: [{ reviewer: 'tasks_zero', problem: 'No tasks', suggestion: '' }],
          },
          status: 'accepted',
          autoAccepted: true,
          dismissable: false,
        }),
      ],
    }),
    [changeFor('to_fix', { warnings: ['approval_suspended'] })],
  ),
  'archive-confirm': {
    persisted: {
      plugin: {
        archiveConfirm: {
          change: 'add-login',
          planHash: 'hash-1',
          specs: ['login'],
        },
      },
    },
    requests: {
      'project.get': project({
        changes: [changeFor('ready_to_archive')],
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'archive-totals': {
    persisted: {
      plugin: {
        archiveResult: {
          change: 'add-login',
          response: {
            totals: { added: 2, modified: 1, removed: 0, renamed: 1 },
            archivedWithoutBreakdown: false,
          },
        },
      },
    },
    requests: {
      'project.get': project({ changes: [] }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'specs-no-differences': {
    persisted: { plugin: { panelTab: 'specs' } },
    requests: {
      'project.get': project({
        capabilities: [
          {
            name: 'alpha',
            comparison: {
              status: 'match',
              at: '2026-12-28T10:00:00.000Z',
              cli: 'claude',
              model: 'sonnet',
              effort: '',
              differenceCount: 0,
              outdated: false,
            },
          },
        ],
      }),
      'drift.get': driftRecord(),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'specs-differences': {
    persisted: { plugin: { panelTab: 'specs' } },
    requests: {
      'project.get': project({
        capabilities: [
          {
            name: 'alpha',
            comparison: {
              status: 'differences',
              at: '2026-12-28T10:00:00.000Z',
              cli: 'claude',
              model: 'sonnet',
              effort: '',
              differenceCount: 1,
              outdated: false,
            },
          },
        ],
      }),
      'drift.get': driftRecord({
        status: 'differences',
        differences: [
          {
            requirement: 'Requirement one',
            kind: 'deviation',
            priority: 'high',
            specSays: 'The spec says one',
            codeDoes: 'The code does two',
            file: 'src/app.ts',
            quote: 'const value = 2;',
            action: 'code',
            verified: false,
          },
        ],
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'specs-not-compared': {
    persisted: { plugin: { panelTab: 'specs' } },
    requests: {
      'project.get': project({
        capabilities: [
          {
            name: 'alpha',
            comparison: {
              status: 'failed',
              at: '2026-12-28T10:00:00.000Z',
              cli: 'claude',
              model: 'sonnet',
              effort: '',
              differenceCount: 0,
              outdated: false,
            },
          },
        ],
      }),
      'drift.get': driftRecord({
        status: 'failed',
        error: 'claude: quota exceeded',
      }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'specs-outdated': {
    persisted: { plugin: { panelTab: 'specs' } },
    requests: {
      'project.get': project({
        capabilities: [
          {
            name: 'alpha',
            comparison: {
              status: 'match',
              at: '2026-12-28T10:00:00.000Z',
              cli: 'claude',
              model: 'sonnet',
              effort: '',
              differenceCount: 0,
              outdated: true,
            },
          },
        ],
      }),
      'drift.get': driftRecord({ outdated: true }),
      'locale.set': { ok: true as const, locale: 'en' as const },
    },
  },
  'detail-change-comparison': detailScenario(
    detailFor('ready_to_archive', {
      approval: approval(),
      drift: {
        capabilities: {
          alpha: {
            ...driftRecord({
              status: 'differences',
              outdated: true,
              differences: [
                {
                  requirement: 'Requirement one',
                  kind: 'deviation',
                  priority: 'medium',
                  specSays: 'The spec says one',
                  codeDoes: 'The code does two',
                  file: 'src/app.ts',
                  quote: 'const value = 2;',
                  action: 'spec',
                  verified: true,
                },
              ],
            }),
            outdated: true,
          },
        },
        outdated: true,
        at: '2026-12-27T10:00:00.000Z',
      },
    }),
    [changeFor('ready_to_archive')],
  ),
  'detail-jobs-and-failures': detailScenario(
    detailFor('to_fix', {
      jobs: [
        {
          phase: 'draft',
          agent: 'claude',
          model: 'claude-sonnet-5-6',
          effort: 'high',
          at: '2026-12-27T10:00:00.000Z',
        },
      ],
      failures: [
        {
          phase: 'implement',
          terminalId: 'term-1',
          outcome: 'failure',
          at: Date.UTC(2026, 11, 28, 9, 0, 0),
        },
      ],
    }),
    [changeFor('to_fix')],
  ),
});
