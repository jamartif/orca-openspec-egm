import test from 'node:test';
import assert from 'node:assert/strict';
import { mount, mockHost } from 'orca/testing';
import type { MockRequests, TestPanel, TreeSnapshot } from 'orca/testing';
import * as panel from '../../src/panel.tsx';
import { translate } from '../../src/i18n.ts';
import type { Language, MessageKey } from '../../src/i18n.ts';
import {
  PHASE_DEFAULTS,
  resolveProfile,
} from '../../src/core/profiles.ts';
import type { StoredProfile } from '../../src/core/profiles.ts';
import type {
  CapabilitySummary,
  ChangeGetResponse,
  ChangeSummaryView,
  ModelsGetResponse,
  ProfilePhase,
  ProfilesState,
  ProjectCompatibility,
  ProjectGetResponse,
  ReviewerCli,
  ReviewerCliState,
  Stage,
  StageAction,
} from '../../src/protocol.ts';

type Lang = Language;

const LOCALES: Record<Lang, string> = { es: 'es-ES', en: 'en-US' };
const LANGS: readonly Lang[] = ['es', 'en'];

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

const STAGE_KEYS: Record<Stage, MessageKey> = {
  drafting: 'stageDrafting',
  reviewing: 'stageReviewing',
  ready_to_archive: 'stageReadyToArchive',
  implementing: 'stageImplementing',
  approved: 'stageApproved',
  to_fix: 'stageToFix',
  to_review: 'stageToReview',
  to_decide: 'stageToDecide',
  to_approve: 'stageToApprove',
};

const ACTION_KEYS: Record<StageAction, MessageKey> = {
  continue_draft: 'actionContinueDraft',
  view_progress: 'actionViewProgress',
  archive: 'actionArchive',
  continue_implement: 'actionContinueImplement',
  implement: 'actionImplement',
  fix: 'actionFix',
  review: 'actionReview',
  resume_review: 'actionResumeReview',
  view_findings: 'actionViewFindings',
  approve: 'actionApprove',
  focus_terminal: 'actionFocusTerminal',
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

function projectFixture(
  overrides: Partial<ProjectGetResponse> = {},
): ProjectGetResponse {
  return {
    workspaceId: 'ws1',
    locale: 'es',
    compatibility: compatibility(),
    reviewers: reviewers(),
    profiles: profilesState(),
    changes: [changeFor('to_review')],
    capabilities: [],
    ...overrides,
  };
}

function detailFixture(
  overrides: Partial<ChangeGetResponse> = {},
): ChangeGetResponse {
  const summary = overrides.summary ?? changeFor('to_decide');
  return {
    change: summary.name,
    planHash: 'hash-1',
    summary,
    files: [
      {
        relativePath: 'proposal.md',
        path: `openspec/changes/${summary.name}/proposal.md`,
        hash: 'f1',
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
      models: {
        status: 'available',
        models: [
          {
            id: 'nan/deepseek',
            label: 'DeepSeek',
            isDefault: true,
            efforts: [],
            effortsKnown: false,
          },
        ],
      },
    },
  ],
};

function workspaceContext(workspaceId: string) {
  return {
    workspaceId,
    branch: 'main',
    displayName: workspaceId,
    terminals: [],
  };
}

function localeRequests(lang: Lang): MockRequests {
  return {
    'locale.set': { ok: true, locale: lang },
  };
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
      ...localeRequests(lang),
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

async function tabTo(view: TestPanel, value: 'changes' | 'specs' | 'models'): Promise<void> {
  const tabs = view.find({ type: 'Tabs' });
  assert.ok(tabs, 'Tabs not found');
  await view.select(tabs, value);
  await view.settled();
}

function button(view: TestPanel, lang: Lang, key: MessageKey) {
  return view.find({ role: 'button', text: t(lang, key) });
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function selectOptions(view: TestPanel, label: string): string[][] {
  const found: string[][] = [];
  const walk = (node: TreeSnapshot | string | number | boolean | null | undefined): void => {
    if (node === null || node === undefined) return;
    if (typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (node.type === 'Select' && node.props && node.props.label === label) {
      const options = Array.isArray(node.props.options) ? node.props.options : [];
      found.push(
        options.map((option) =>
          typeof option === 'object' && option !== null && 'value' in option
            ? String((option as { value: unknown }).value)
            : '',
        ),
      );
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  };
  walk(view.tree());
  return found;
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

// ---------------------------------------------------------------------------
// Languages and stage list

test('language follows Orca locale and only Spanish shows Spanish', async () => {
  const locales: { locale: string; lang: Lang }[] = [
    { locale: 'es-ES', lang: 'es' },
    { locale: 'en-US', lang: 'en' },
    { locale: 'fr-FR', lang: 'en' },
  ];
  const reported: string[] = [];
  for (const entry of locales) {
    const host = mockHost({
      results: { 'workspace.readContext': workspaceContext('ws1') },
      requests: {
        'locale.set': (input) => {
          reported.push(input.locale);
          return { ok: true, locale: entry.lang };
        },
        'project.get': projectFixture(),
      },
    });
    const view = await mount(panel, { host, locale: entry.locale });
    await view.settled();
    assert.deepEqual(view.errors, []);
    assert.ok(view.find({ type: 'Tabs', label: t(entry.lang, 'tabsLabel') }));
    assert.ok(view.find({ text: t(entry.lang, 'tabChanges') }));
    assert.ok(view.find({ text: t(entry.lang, 'tabSpecs') }));
    assert.ok(view.find({ text: t(entry.lang, 'tabModels') }));
    if (entry.lang === 'es') {
      assert.ok(view.find({ text: 'Por revisar' }));
      assert.ok(view.find({ text: 'Cambios' }));
    } else {
      assert.ok(view.find({ text: 'To review' }));
      assert.ok(!view.find({ text: 'Cambios' }));
    }
    await view.unmount();
  }
  assert.deepEqual(reported, ['es-ES', 'en-US', 'fr-FR']);
});

test('each stage shows its name, hint, progress and one primary action in both languages', async () => {
  const stages = Object.keys(STAGE_ACTIONS) as Stage[];
  for (const lang of LANGS) {
    for (const stage of stages) {
      const change = changeFor(stage);
      const view = await mountPanel({
        lang,
        project: projectFixture({ changes: [change] }),
      });
      assert.ok(view.find({ text: t(lang, STAGE_KEYS[stage]) }), `${lang} ${stage}`);
      assert.ok(view.find({ text: t(lang, ACTION_KEYS[change.action]) }), `${lang} ${stage} action`);
      assert.ok(view.find({ text: t(lang, 'taskProgress', { completed: 2, total: 5 }) }));
      const hints: Record<Stage, MessageKey> = {
        drafting: 'hintDrafting',
        reviewing: 'hintReviewing',
        ready_to_archive: 'hintReadyToArchive',
        implementing: 'hintImplementing',
        approved: 'hintApproved',
        to_fix: 'hintToFix',
        to_review: 'hintToReview',
        to_decide: 'hintToDecide',
        to_approve: 'hintToApprove',
      };
      assert.ok(view.find({ text: t(lang, hints[stage]) }));
      // Only one primary action among the stage action labels.
      const primaryLabels = Object.entries(ACTION_KEYS).filter(
        ([action, key]) => action !== change.action && key !== ACTION_KEYS[change.action],
      );
      for (const [, key] of primaryLabels) {
        const exact = t(lang, key);
        const found = view.find({ role: 'button', text: exact });
        assert.equal(found, null, `${lang} ${stage} should not offer ${key}`);
      }
      await view.unmount();
    }
  }
});

test('to_decide shows pending findings and warnings show translated callouts', async () => {
  for (const lang of LANGS) {
    const view = await mountPanel({
      lang,
      project: projectFixture({
        changes: [
          changeFor('to_fix', {
            warnings: ['approval_suspended', 'implementation_without_approval'],
          }),
        ],
      }),
    });
    assert.ok(view.find({ text: t(lang, 'warningApprovalSuspended') }));
    assert.ok(view.find({ text: t(lang, 'warningImplementationWithoutApproval') }));
    assert.ok(view.find({ text: t(lang, 'stageToFix') }));
    await view.unmount();

    const pending = await mountPanel({
      lang,
      project: projectFixture({
        changes: [changeFor('to_decide', { pending: 3 })],
      }),
    });
    assert.ok(pending.find({ text: t(lang, 'pendingFindings', { count: 3 }) }));
    await pending.unmount();

    const one = await mountPanel({
      lang,
      project: projectFixture({
        changes: [changeFor('to_decide', { pending: 1 })],
      }),
    });
    assert.ok(one.find({ text: t(lang, 'pendingFindingOne') }));
    await one.unmount();
  }
});

test('empty project offers creating a change and opens the form', async () => {
  for (const lang of LANGS) {
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [] }),
    });
    assert.ok(treeHasText(view, t(lang, 'changesEmptyTitle')));
    assert.ok(treeHasText(view, t(lang, 'changesEmptyBody')));
    const create = button(view, lang, 'newChange');
    assert.ok(create);
    const allCreate = view.findAll({ role: 'button', text: t(lang, 'newChange') });
    await view.press(allCreate[allCreate.length - 1] ?? create);
    await view.settled();
    assert.ok(view.find({ text: t(lang, 'formTitle') }));
    await view.unmount();
  }
});

test('error state has one clear sentence and retrying loads the project', async () => {
  let calls = 0;
  const host = mockHost({
    results: { 'workspace.readContext': workspaceContext('ws1') },
    requests: {
      ...localeRequests('es'),
      'project.get': () => {
        calls += 1;
        if (calls === 1) {
          return { error: { code: 'action_failed', reason: 'internal_error' } };
        }
        return projectFixture();
      },
    },
  });
  const view = await mount(panel, { host, locale: LOCALES.es });
  try {
    await view.settled();
    assert.ok(treeHasText(view, t('es', 'errorTitle')));
    assert.ok(view.find({ text: t('es', 'reason_internal_error') }));
    await view.press({ role: 'button', text: t('es', 'retry') });
    await view.settled();
    assert.equal(calls, 2);
    assert.ok(view.find({ text: t('es', 'stageToReview') }));
  } finally {
    await view.unmount();
  }
});

test('loading state shows a translated label', async () => {
  const { LoadingState } = await import('../../src/views/states.tsx');
  const view = await mount(() => <LoadingState label="Cargando…" />);
  assert.ok(view.find({ text: 'Cargando…' }));
  await view.unmount();
});

// ---------------------------------------------------------------------------
// Live refresh

test('project.changed refreshes the list, keeps the detail and keeps form drafts', async () => {
  let currentProject = projectFixture({ changes: [changeFor('to_review')] });
  let currentDetail = detailFixture({ summary: changeFor('to_decide') });
  const view = await mountPanel({
    project: currentProject,
    requests: {
      'project.get': () => currentProject,
      'change.get': () => currentDetail,
    },
  });
  try {
    assert.ok(view.find({ text: 'Por revisar' }));

    currentProject = projectFixture({ changes: [changeFor('to_approve')] });
    await view.post('project.changed', {
      project: true,
      changes: ['add-login'],
      capabilities: [],
    });
    await flush();
    await view.settled();
    assert.ok(view.find({ text: 'Por aprobar' }));
    assert.equal(view.find({ text: 'Por revisar' }), null);

    currentProject = projectFixture({ changes: [changeFor('to_decide')] });
    await view.post('project.changed', {
      project: true,
      changes: ['add-login'],
      capabilities: [],
    });
    await flush();
    await view.settled();

    // Open the detail, then update it while it is selected.
    await view.press({ role: 'button', text: 'Ver los hallazgos' });
    await view.settled();
    assert.ok(view.find({ text: 'proposal.md' }));

    currentDetail = detailFixture({ summary: changeFor('to_approve') });
    currentProject = projectFixture({ changes: [changeFor('to_approve')] });
    await view.post('project.changed', {
      project: true,
      changes: ['add-login'],
      capabilities: [],
    });
    await flush();
    await view.settled();
    assert.ok(view.find({ text: 'Por aprobar' }));
    assert.ok(view.find({ role: 'button', text: 'Volver a los cambios' }));

    await view.press({ role: 'button', text: 'Volver a los cambios' });
    await view.settled();
    await view.press({ role: 'button', text: 'Nuevo cambio' });
    await view.settled();
    await view.type({ type: 'Input', label: 'Nombre' }, 'add-login');
    await view.type({ type: 'Textarea', label: '¿Qué quieres conseguir?' }, 'Entrar con email');
    currentProject = projectFixture({ changes: [], capabilities: [] });
    await view.post('project.changed', {
      project: true,
      changes: ['add-login'],
      capabilities: [],
    });
    await flush();
    await view.settled();
    assert.equal(
      view.valueOf(view.find({ type: 'Input', label: 'Nombre' }) ?? {}),
      'add-login',
    );
    assert.equal(
      view.valueOf(view.find({ type: 'Textarea', label: '¿Qué quieres conseguir?' }) ?? {}),
      'Entrar con email',
    );
  } finally {
    await view.unmount();
  }
});

test('live refresh keeps the old list while reloading and switches workspace cleanly', async () => {
  let workspace = 'ws1';
  let changes = [changeFor('to_review')];
  const deferred = {
    resolve: (_value: ProjectGetResponse) => {},
    set: false,
  };
  let call = 0;
  let posted: Promise<void> | null = null;
  const view = await mountPanel({
    requests: {
      'change.get': detailFixture({ summary: changeFor('to_decide') }),
      'project.get': () => {
        call += 1;
        const value = projectFixture({
          workspaceId: workspace,
          changes,
        });
        if (call === 2 && workspace === 'ws1') {
          return new Promise<ProjectGetResponse>((resolve) => {
            deferred.resolve = resolve;
            deferred.set = true;
          });
        }
        return value;
      },
    },
  });
  try {
    assert.ok(view.find({ text: 'Por revisar' }));
    changes = [changeFor('to_approve')];
    posted = view.post('project.changed', { project: true, changes: [], capabilities: [] });
    await flush();
    assert.ok(view.find({ text: 'Por revisar' }), 'old list stays visible while loading');
    assert.ok(deferred.set);
    deferred.resolve(projectFixture({ workspaceId: 'ws1', changes }));
    await posted;
    await view.settled();
    assert.ok(view.find({ text: 'Por aprobar' }));

    // Select a change, then focus another workspace.
    changes = [changeFor('to_decide')];
    await view.post('project.changed', { project: true, changes: [], capabilities: [] });
    await view.settled();
    await view.press({ role: 'button', text: 'Ver los hallazgos' });
    await view.settled();
    workspace = 'ws2';
    changes = [changeFor('drafting', { name: 'other-change' })];
    await view.emit('workspace.changed', {
      context: workspaceContext('ws2'),
    });
    await flush();
    await view.settled();
    assert.ok(treeHasText(view, 'other-change'));
    assert.equal(view.find({ text: 'add-login' }), null);
    assert.ok(view.find({ role: 'button', text: 'Nuevo cambio' }));
  } finally {
    deferred.resolve(projectFixture());
    if (posted) await posted.catch(() => undefined);
    await view.unmount();
  }
});

// ---------------------------------------------------------------------------
// Compatibility and unsupported states

test('every compatibility state explains itself and offers its next step in both languages', async () => {
  const cases: {
    name: string;
    project: (lang: Lang) => ProjectGetResponse;
    titleKey: MessageKey;
    bodyKey?: MessageKey;
    bodyParams?: Record<string, string | number>;
    detail?: string;
  }[] = [
    {
      name: 'remote',
      project: () =>
        projectFixture({
          compatibility: compatibility({
            workspace: {
              id: 'ws1',
              path: '/srv/project',
              kind: 'remote',
              hostId: 'ssh-1',
            },
            workspaceReason: 'remote_workspace',
          }),
        }),
      titleKey: 'stateRemoteTitle',
      bodyKey: 'stateRemoteBody',
    },
    {
      name: 'windows',
      project: () =>
        projectFixture({
          compatibility: compatibility({
            platform: 'win32',
            workspaceReason: 'unsupported_platform',
          }),
        }),
      titleKey: 'stateWindowsTitle',
      bodyKey: 'stateWindowsBody',
    },
    {
      name: 'no workspace',
      project: () =>
        projectFixture({
          workspaceId: null,
          compatibility: compatibility({
            workspace: null,
            workspaceReason: 'no_workspace',
          }),
        }),
      titleKey: 'stateNoWorkspaceTitle',
      bodyKey: 'stateNoWorkspaceBody',
    },
    {
      name: 'no git',
      project: () =>
        projectFixture({
          compatibility: compatibility({ git: { ok: false } }),
        }),
      titleKey: 'stateNoGitTitle',
      bodyKey: 'stateNoGitBody',
    },
    {
      name: 'no openspec',
      project: () =>
        projectFixture({
          compatibility: compatibility({
            hasOpenSpecDir: false,
            blocker: 'no_openspec',
            openspec: { status: 'unavailable' },
          }),
        }),
      titleKey: 'stateNoOpenspecTitle',
      bodyKey: 'stateNoOpenspecBody',
    },
    {
      name: 'openspec missing',
      project: () =>
        projectFixture({
          compatibility: compatibility({
            blocker: 'openspec_not_found',
            openspec: { status: 'missing', reason: 'openspec_not_found' },
          }),
        }),
      titleKey: 'stateOpenspecMissingTitle',
      bodyKey: 'stateOpenspecMissingBody',
    },
    {
      name: 'openspec old',
      project: () =>
        projectFixture({
          compatibility: compatibility({
            blocker: 'openspec_too_old',
            openspec: {
              status: 'incompatible',
              reason: 'openspec_too_old',
              version: '1.6.0',
            },
          }),
        }),
      titleKey: 'stateOpenspecOldTitle',
      bodyKey: 'stateOpenspecOldBody',
    },
    {
      name: 'openspec incompatible',
      project: () =>
        projectFixture({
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
      titleKey: 'stateIncompatibleTitle',
      bodyKey: 'stateIncompatibleBody',
      bodyParams: {
        version: '2.9.0',
        command: 'list --json',
        field: 'changes[].completedTasks',
      },
    },
    {
      name: 'inside repo',
      project: () =>
        projectFixture({
          compatibility: compatibility({
            blocker: 'openspec_inside_repo',
            openspec: {
              status: 'missing',
              reason: 'openspec_inside_repo',
              executablePath: '/repo/node_modules/.bin/openspec',
            },
          }),
        }),
      titleKey: 'stateOpenspecInvalidTitle',
      bodyKey: 'stateExecutableInsideRepo',
    },
    {
      name: 'presets',
      project: () =>
        projectFixture({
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
      titleKey: 'stateUnsupportedConfigTitle',
      bodyKey: 'stateConfigPresets',
    },
    {
      name: 'store',
      project: () =>
        projectFixture({
          compatibility: compatibility({
            blocker: 'unsupported_store',
            guards: { ok: false, reason: 'unsupported_store' },
          }),
        }),
      titleKey: 'stateUnsupportedConfigTitle',
      bodyKey: 'stateConfigStore',
    },
    {
      name: 'schema',
      project: () =>
        projectFixture({
          compatibility: compatibility({
            blocker: 'unsupported_schema',
            guards: { ok: false, reason: 'unsupported_schema' },
          }),
        }),
      titleKey: 'stateUnsupportedConfigTitle',
      bodyKey: 'stateConfigSchema',
    },
    {
      name: 'preset',
      project: () =>
        projectFixture({
          compatibility: compatibility({
            blocker: 'unsupported_preset',
            guards: { ok: false, reason: 'unsupported_preset' },
          }),
        }),
      titleKey: 'stateUnsupportedConfigTitle',
      bodyKey: 'stateConfigPreset',
    },
    {
      name: 'unreadable config',
      project: () =>
        projectFixture({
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
      titleKey: 'stateUnsupportedConfigTitle',
      bodyKey: 'stateConfigUnreadable',
      bodyParams: { path: 'openspec/config.yaml', line: 7 },
    },
  ];

  for (const lang of LANGS) {
    for (const entry of cases) {
      const view = await mountPanel({ lang, project: entry.project(lang) });
      assert.ok(
        treeHasText(view, t(lang, entry.titleKey)),
        `${lang} ${entry.name} title`,
      );
      const body = entry.bodyKey
        ? t(lang, entry.bodyKey, { ...entry.bodyParams, language: lang })
        : null;
      if (body) assert.ok(treeHasText(view, body), `${lang} ${entry.name} body`);
      assert.equal(view.find({ type: 'Tabs' }), null, `${lang} ${entry.name} hides tabs`);
      await view.unmount();
    }
  }
});

test('no-openspec offers openspec init and opens the terminal', async () => {
  for (const lang of LANGS) {
    const focusCalls: unknown[] = [];
    const view = await mountPanel({
      lang,
      project: projectFixture({
        compatibility: compatibility({
          hasOpenSpecDir: false,
          blocker: 'no_openspec',
          openspec: { status: 'unavailable' },
        }),
      }),
      requests: {
        'project.init': { terminalId: 'term-init' },
        'terminal.focus': (input) => {
          focusCalls.push(input);
          return { ok: true };
        },
      },
    });
    const init = button(view, lang, 'stateInitAction');
    assert.ok(init);
    await view.press(init);
    await view.settled();
    assert.deepEqual(focusCalls, [{ workspaceId: 'ws1', terminalId: 'term-init' }]);
    await view.unmount();
  }
});

test('missing OpenSpec explains how to install and offers recheck; 3.x warns but works', async () => {
  for (const lang of LANGS) {
    let checks = 0;
    const view = await mountPanel({
      lang,
      project: projectFixture({
        compatibility: compatibility({
          blocker: 'openspec_not_found',
          openspec: { status: 'missing', reason: 'openspec_not_found' },
        }),
      }),
      requests: {
        'project.get': () => {
          checks += 1;
          return projectFixture({
            compatibility: compatibility({
              blocker: 'openspec_not_found',
              openspec: { status: 'missing', reason: 'openspec_not_found' },
            }),
          });
        },
      },
    });
    assert.ok(treeHasText(view, t(lang, 'stateOpenspecMissingBody')));
    const recheck = button(view, lang, 'stateRecheck');
    assert.ok(recheck);
    await view.press(recheck);
    await view.settled();
    assert.equal(checks, 2);
    await view.unmount();

    const untested = await mountPanel({
      lang,
      project: projectFixture({
        compatibility: compatibility({
          openspec: { status: 'untested', version: '3.0.0' },
        }),
      }),
    });
    assert.ok(
      untested.find({ text: t(lang, 'stateOpenspecTooNew', { version: '3.0.0' }) }),
    );
    assert.ok(untested.find({ text: t(lang, 'stageToReview') }));
    await untested.unmount();
  }
});

// ---------------------------------------------------------------------------
// Change detail

test('change detail shows summary, plan files, changed files and opens files', async () => {
  for (const lang of LANGS) {
    const openCalls: unknown[] = [];
    const detail = detailFixture({
      summary: changeFor('to_decide', { pending: 2 }),
      files: [
        {
          relativePath: 'proposal.md',
          path: 'openspec/changes/add-login/proposal.md',
          hash: 'h1',
        },
        {
          relativePath: 'specs/login/spec.md',
          path: 'openspec/changes/add-login/specs/login/spec.md',
          hash: 'h2',
        },
      ],
      changedFiles: {
        sinceApproval: {
          added: ['specs/login/spec.md'],
          removed: ['design.md'],
          changed: ['tasks.md'],
        },
        sinceLastRound: { added: [], removed: [], changed: ['proposal.md'] },
      },
    });
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('to_decide')] }),
      requests: {
        'change.get': detail,
        'file.open': (input) => {
          openCalls.push(input);
          return { ok: true };
        },
      },
    });
    await view.press({ role: 'button', text: t(lang, ACTION_KEYS.view_findings) });
    await view.settled();
    assert.ok(view.find({ text: t(lang, 'sectionSummary') }));
    assert.ok(view.find({ text: t(lang, 'sectionPlanFiles') }));
    assert.ok(view.find({ text: 'proposal.md' }));
    assert.ok(view.find({ text: t(lang, 'sectionChanged') }));
    assert.ok(view.find({ text: t(lang, 'sinceApproval') }));
    assert.ok(view.find({ text: t(lang, 'sinceLastRound') }));
    assert.ok(view.find({ text: t(lang, 'changeAdded') }));
    assert.ok(view.find({ text: t(lang, 'changeRemoved') }));
    assert.ok(view.find({ text: t(lang, 'changeChanged') }));
    assert.ok(view.find({ text: t(lang, 'pendingFindings', { count: 2 }) }));

    const opens = view.findAll({ role: 'button', text: t(lang, 'planFileOpen') });
    assert.equal(opens.length, 2);
    await view.press(opens[0] ?? { role: 'button' });
    await view.settled();
    assert.deepEqual(openCalls, [
      {
        workspaceId: 'ws1',
        path: 'openspec/changes/add-login/proposal.md',
      },
    ]);
    await view.unmount();
  }
});

test('change detail shows not found and retries errors', async () => {
  let calls = 0;
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_decide')] }),
    requests: {
      'change.get': () => {
        calls += 1;
        if (calls === 1) {
          return {
            error: { code: 'action_failed', reason: 'change_not_found' },
          };
        }
        return { error: { code: 'action_failed', reason: 'internal_error' } };
      },
    },
  });
  await view.press({ role: 'button', text: 'Ver los hallazgos' });
  await view.settled();
  assert.ok(view.find({ text: 'Este cambio ya no está activo.' }));
  await view.press({ role: 'button', text: 'Volver a los cambios' });
  await view.settled();
  await view.press({ role: 'button', text: 'Ver los hallazgos' });
  await view.settled();
  assert.ok(treeHasText(view, 'No se pudo cargar'));
  await view.press({ role: 'button', text: 'Reintentar' });
  await view.settled();
  assert.equal(calls, 3);
  await view.unmount();
});

// ---------------------------------------------------------------------------
// Actions and per-run profile

test('implement fetches the plan hash, launches the agent and focuses its terminal', async () => {
  for (const lang of LANGS) {
    const getCalls: unknown[] = [];
    const implementCalls: unknown[] = [];
    const focusCalls: unknown[] = [];
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [changeFor('approved')] }),
      requests: {
        'change.get': (input) => {
          getCalls.push(input);
          return detailFixture({ summary: changeFor('approved') });
        },
        'change.implement': (input) => {
          implementCalls.push(input);
          return { terminalId: 'term-impl' };
        },
        'terminal.focus': (input) => {
          focusCalls.push(input);
          return { ok: true };
        },
      },
    });
    const action = button(view, lang, 'actionImplement');
    assert.ok(action);
    assert.equal(action.disabled, false);
    await view.press(action);
    await view.settled();
    assert.deepEqual(getCalls, [{ workspaceId: 'ws1', change: 'add-login' }]);
    assert.deepEqual(implementCalls, [
      { workspaceId: 'ws1', change: 'add-login', planHash: 'hash-1' },
    ]);
    assert.deepEqual(focusCalls, [{ workspaceId: 'ws1', terminalId: 'term-impl' }]);
    await view.unmount();
  }
});

test('per-run profile changes only that execution and never saves it', async () => {
  const saveCalls: unknown[] = [];
  const implementCalls: unknown[] = [];
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('approved')] }),
    requests: {
      'models.get': modelsFixture,
      'change.get': detailFixture({ summary: changeFor('approved') }),
      'change.implement': (input) => {
        implementCalls.push(input);
        return { terminalId: 'term-impl' };
      },
      'terminal.focus': { ok: true },
      'profiles.set': (input) => {
        saveCalls.push(input);
        return { ok: true };
      },
    },
  });
  await view.press({ role: 'button', text: 'Cambiar para esta vez' });
  await view.settled();
  assert.equal(saveCalls.length, 0);
  assert.ok(view.find({ text: 'Solo para esta ejecución' }));
  const modelSelect = view.find({ type: 'Select', label: 'Modelo' });
  assert.ok(modelSelect);
  await view.select(modelSelect, 'claude-opus-5-6');
  await view.settled();
  const effortSelect = view.find({ type: 'Select', label: 'Esfuerzo' });
  assert.ok(effortSelect);
  await view.select(effortSelect, 'high');
  await view.settled();
  assert.ok(view.find({ text: /Claude · Opus 5\.6 · high/ }));
  await view.press({ role: 'button', text: 'Implementar' });
  await view.settled();
  assert.equal(saveCalls.length, 0);
  assert.deepEqual(implementCalls, [
    {
      workspaceId: 'ws1',
      change: 'add-login',
      planHash: 'hash-1',
      profile: { agent: 'claude', model: 'claude-opus-5-6', effort: 'high' },
    },
  ]);
  assert.equal(view.find({ text: /Claude · Opus 5\.6 · high/ }), null);
  await view.unmount();
});

test('continue draft, fix, review, resume, archive, approve and terminal actions send their requests', async () => {
  const cases: {
    stage: Stage;
    action?: StageAction;
    terminalId?: string | null;
    request: string;
    expectedInput: Record<string, unknown>;
    response?: unknown;
    extraRequests?: MockRequests;
    mode?: 'detail';
  }[] = [
    {
      stage: 'drafting',
      request: 'change.draft',
      expectedInput: { workspaceId: 'ws1', change: 'add-login' },
      response: { terminalId: 'term-draft' },
    },
    {
      stage: 'to_fix',
      request: 'change.fix',
      expectedInput: {
        workspaceId: 'ws1',
        change: 'add-login',
        planHash: 'hash-1',
      },
      response: { terminalId: 'term-fix' },
    },
    {
      stage: 'to_review',
      action: 'resume_review',
      request: 'review.resume',
      expectedInput: { workspaceId: 'ws1', change: 'add-login', roundId: 'round-old' },
      response: { ok: true },
      extraRequests: {
        'change.get': detailFixture({
          summary: changeFor('to_review'),
          rounds: [
            {
              id: 'round-old',
              mode: 'quick',
              status: 'interrupted',
              planHash: 'hash-1',
              startedAt: '2026-12-28T10:00:00.000Z',
              finishedAt: null,
              reviewerCount: 2,
              reviewersFinished: 1,
              findingCount: 0,
              pending: 0,
              current: true,
              clean: false,
            },
          ],
        }),
      },
    },
    {
      stage: 'approved',
      request: 'change.implement',
      expectedInput: {
        workspaceId: 'ws1',
        change: 'add-login',
        planHash: 'hash-1',
      },
      response: { terminalId: 'term-impl' },
    },
    {
      stage: 'to_approve',
      request: 'plan.approve',
      expectedInput: {
        workspaceId: 'ws1',
        change: 'add-login',
        planHash: 'hash-1',
        unreviewed: false,
      },
      response: { ok: true },
      extraRequests: {
        'change.get': detailFixture({
          summary: changeFor('to_approve'),
          rounds: [
            {
              id: 'round-1',
              mode: 'full',
              status: 'finished',
              planHash: 'hash-1',
              startedAt: '2026-12-28T10:00:00.000Z',
              finishedAt: '2026-12-28T10:05:00.000Z',
              reviewerCount: 8,
              reviewersFinished: 8,
              findingCount: 0,
              pending: 0,
              current: true,
              clean: true,
            },
          ],
        }),
      },
    },
    {
      stage: 'reviewing',
      action: 'focus_terminal',
      terminalId: 'term-worker',
      request: 'terminal.focus',
      expectedInput: { workspaceId: 'ws1', terminalId: 'term-worker' },
      response: { ok: true },
    },
  ];

  for (const entry of cases) {
    const calls: unknown[] = [];
    const focusCalls: unknown[] = [];
    const change = changeFor(entry.stage, {
      action: entry.action ?? STAGE_ACTIONS[entry.stage],
      terminalId: entry.terminalId ?? null,
    });
    const view = await mountPanel({
      lang: 'es',
      project: projectFixture({ changes: [change] }),
      requests: {
        'change.get': detailFixture({ summary: change }),
        'terminal.focus': (input) => {
          focusCalls.push(input);
          return { ok: true };
        },
        [entry.request]: (input: unknown) => {
          calls.push(input);
          return entry.response;
        },
        ...(entry.extraRequests ?? {}),
      },
    });
    await view.press({
      role: 'button',
      text: ACTION_KEYS[change.action] ? t('es', ACTION_KEYS[change.action]) : '',
    });
    await view.settled();
    assert.deepEqual(calls, [entry.expectedInput], `${entry.request}`);
    if (entry.response && typeof entry.response === 'object' && 'terminalId' in entry.response) {
      const terminalId = entry.response.terminalId;
      assert.deepEqual(focusCalls, [{ workspaceId: 'ws1', terminalId }]);
    }
    await view.unmount();
  }
});

test('busy agent primary action focuses its terminal', async () => {
  const focusCalls: unknown[] = [];
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({
      changes: [
        changeFor('reviewing', { action: 'focus_terminal', terminalId: 'term-worker' }),
      ],
    }),
    requests: {
      'terminal.focus': (input) => {
        focusCalls.push(input);
        return { ok: true };
      },
    },
  });
  assert.ok(view.find({ text: 'Una revisión está en curso.' }));
  await view.press({ role: 'button', text: 'Ir a la terminal' });
  await view.settled();
  assert.deepEqual(focusCalls, [{ workspaceId: 'ws1', terminalId: 'term-worker' }]);
  await view.unmount();
});

test('buttons whose request answers not_implemented disable with the reason', async () => {
  const implementCalls: unknown[] = [];
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('approved')] }),
    requests: {
      'change.get': detailFixture({ summary: changeFor('approved') }),
      'change.implement': (input) => {
        implementCalls.push(input);
        return {
          error: { code: 'unavailable', reason: 'not_implemented' },
        };
      },
    },
  });
  const action = view.find({ role: 'button', text: 'Implementar' });
  assert.ok(action);
  await view.press(action);
  await view.settled();
  assert.equal(implementCalls.length, 1);
  assert.ok(view.find({ text: 'Esta acción aún no está disponible.' }));
  const disabled = view.find({ role: 'button', text: 'Implementar' });
  assert.ok(disabled);
  assert.equal(disabled.disabled, true);
  assert.equal(implementCalls.length, 1);
  await view.unmount();
});

test('model retired keeps the saved choice, asks to pick another and blocks launching', async () => {
  let saved: Partial<Record<ProfilePhase, StoredProfile>> = {
    implement: { agent: 'claude', model: 'claude-old-model', effort: '' },
  };
  const implementCalls: unknown[] = [];
  const requests: MockRequests = {
    'project.get': () => projectFixture({
      profiles: profilesState(saved),
      changes: [changeFor('approved')],
    }),
    'models.get': modelsFixture,
    'profiles.set': (input) => {
      if (input.profile !== null) {
        saved = { ...saved, [input.phase]: input.profile as StoredProfile };
      }
      return { ok: true };
    },
    'change.get': detailFixture({ summary: changeFor('approved') }),
    'change.implement': (input) => {
      implementCalls.push(input);
      return { terminalId: 'term-impl' };
    },
  };
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({
      profiles: profilesState(saved),
      changes: [changeFor('approved')],
    }),
    requests,
  });
  await tabTo(view, 'models');
  assert.ok(
    view.find({
      text: 'El modelo guardado claude-old-model ya no está disponible. Elige otro.',
    }),
  );
  await tabTo(view, 'changes');
  const action = view.find({ role: 'button', text: 'Implementar' });
  assert.ok(action);
  assert.equal(action.disabled, true);
  assert.ok(view.find({ text: 'El modelo elegido no está disponible. Elige otro.' }));
  assert.equal(implementCalls.length, 0);
  await view.unmount();
});

// ---------------------------------------------------------------------------
// New change form

test('new change validates kebab-case, archive and repeated names while typing', async () => {
  const createCalls: unknown[] = [];
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [changeFor('to_review', { name: 'add-login' })] }),
    requests: {
      'change.create': (input) => {
        createCalls.push(input);
        return { terminalId: 'term-new' };
      },
      'terminal.focus': { ok: true },
    },
  });
  await view.press({ role: 'button', text: 'Nuevo cambio' });
  await view.settled();
  const nameInput = view.find({ type: 'Input', label: 'Nombre' });
  assert.ok(nameInput);
  await view.type(nameInput, 'Add_Login', { replace: true });
  assert.ok(view.find({ text: 'Usa kebab-case: minúsculas y guiones, como add-login.' }));
  await view.type({ type: 'Input', label: 'Nombre' }, 'archive', { replace: true });
  assert.ok(view.find({ text: '«archive» está reservado y no puede usarse como nombre.' }));
  await view.type({ type: 'Input', label: 'Nombre' }, 'add-login', { replace: true });
  assert.ok(view.find({ text: 'Ya existe un cambio activo con ese nombre.' }));
  await view.press({ role: 'button', text: 'Crear cambio' });
  await view.settled();
  assert.equal(createCalls.length, 0);
  await view.unmount();
});

test('new change requires a description and goes to the new agent terminal', async () => {
  for (const lang of LANGS) {
    const createCalls: unknown[] = [];
    const focusCalls: unknown[] = [];
    let creates = 0;
    const view = await mountPanel({
      lang,
      project: projectFixture({ changes: [] }),
      requests: {
        'change.create': (input) => {
          creates += 1;
          createCalls.push(input);
          return { terminalId: 'term-new' };
        },
        'terminal.focus': (input) => {
          focusCalls.push(input);
          return { ok: true };
        },
      },
    });
    await view.press({ role: 'button', text: t(lang, 'newChange') });
    await view.settled();
    await view.type({ type: 'Input', label: t(lang, 'fieldName') }, 'add-login');
    await view.press({ role: 'button', text: t(lang, 'formSubmit') });
    await view.settled();
    assert.ok(treeHasText(view, t(lang, 'descriptionErrorRequired')));
    assert.equal(creates, 0);
    await view.type(
      { type: 'Textarea', label: t(lang, 'fieldDescription') },
      'Entrar con email',
    );
    await view.press({ role: 'button', text: t(lang, 'formSubmit') });
    await view.settled();
    assert.equal(creates, 1);
    assert.deepEqual(createCalls, [
      {
        workspaceId: 'ws1',
        name: 'add-login',
        description: 'Entrar con email',
      },
    ]);
    assert.deepEqual(focusCalls, [
      { workspaceId: 'ws1', terminalId: 'term-new' },
    ]);
    assert.ok(treeHasText(view, t(lang, 'changesEmptyTitle')));
    await view.unmount();
  }
});

test('create answering not_implemented disables the form and the new button with the reason', async () => {
  let calls = 0;
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [] }),
    requests: {
      'change.create': () => {
        calls += 1;
        return { error: { code: 'unavailable', reason: 'not_implemented' } };
      },
    },
  });
  await view.press({ role: 'button', text: 'Nuevo cambio' });
  await view.settled();
  await view.type({ type: 'Input', label: 'Nombre' }, 'add-login');
  await view.type(
    { type: 'Textarea', label: '¿Qué quieres conseguir?' },
    'Entrar con email',
  );
  await view.press({ role: 'button', text: 'Crear cambio' });
  await view.settled();
  assert.equal(calls, 1);
  assert.ok(view.find({ text: 'Esta acción aún no está disponible.' }));
  const submit = view.find({ role: 'button', text: 'Crear cambio' });
  assert.ok(submit);
  assert.equal(submit.disabled, true);
  await view.press({ role: 'button', text: 'Cancelar' });
  await view.settled();
  const create = view.find({ role: 'button', text: 'Nuevo cambio' });
  assert.ok(create);
  assert.equal(create.disabled, true);
  await view.unmount();
});

test('new change failure stays in the form and shows the reason', async () => {
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [] }),
    requests: {
      'change.create': {
        error: { code: 'conflict', reason: 'change_exists' },
      },
    },
  });
  await view.press({ role: 'button', text: 'Nuevo cambio' });
  await view.settled();
  await view.type({ type: 'Input', label: 'Nombre' }, 'add-login');
  await view.type(
    { type: 'Textarea', label: '¿Qué quieres conseguir?' },
    'Entrar con email',
  );
  await view.press({ role: 'button', text: 'Crear cambio' });
  await view.settled();
  assert.ok(view.find({ text: 'Ya existe un cambio con ese nombre.' }));
  assert.ok(view.find({ text: 'Nuevo cambio' }) || treeHasText(view, 'Nuevo cambio'));
  await view.unmount();
});

test('new change can run with a one-time draft profile without saving it', async () => {
  const saveCalls: unknown[] = [];
  const createCalls: unknown[] = [];
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ changes: [] }),
    requests: {
      'models.get': modelsFixture,
      'profiles.set': (input) => {
        saveCalls.push(input);
        return { ok: true };
      },
      'change.create': (input) => {
        createCalls.push(input);
        return { terminalId: 'term-new' };
      },
      'terminal.focus': { ok: true },
    },
  });
  await view.press({ role: 'button', text: 'Nuevo cambio' });
  await view.settled();
  await view.press({ role: 'button', text: 'Cambiar para esta vez' });
  await view.settled();
  const agentSelect = view.find({ type: 'Select', label: 'Agente' });
  assert.ok(agentSelect);
  await view.select(agentSelect, 'codex');
  await view.settled();
  const modelSelect = view.find({ type: 'Select', label: 'Modelo' });
  assert.ok(modelSelect);
  await view.select(modelSelect, 'gpt-6-luna');
  await view.settled();
  await view.type({ type: 'Input', label: 'Nombre' }, 'add-login');
  await view.type(
    { type: 'Textarea', label: '¿Qué quieres conseguir?' },
    'Entrar con email',
  );
  await view.press({ role: 'button', text: 'Crear cambio' });
  await view.settled();
  assert.equal(saveCalls.length, 0);
  assert.deepEqual(createCalls, [
    {
      workspaceId: 'ws1',
      name: 'add-login',
      description: 'Entrar con email',
      profile: { agent: 'codex', model: 'gpt-6-luna', effort: '' },
    },
  ]);
  await view.unmount();
});

// ---------------------------------------------------------------------------
// Models tab

test('models tab shows phases, defaults and inheritance in both languages', async () => {
  for (const lang of LANGS) {
    const view = await mountPanel({
      lang,
      project: projectFixture(),
      persisted: { plugin: { panelTab: 'models' } },
      requests: { 'models.get': modelsFixture },
    });
    assert.ok(view.find({ text: t(lang, 'modelsDescription') }));
    for (const phase of PHASES) {
      const key: Record<ProfilePhase, MessageKey> = {
        draft: 'phaseDraft',
        fix: 'phaseFix',
        review: 'phaseReview',
        implement: 'phaseImplement',
        drift: 'phaseDrift',
      };
      assert.ok(view.find({ text: t(lang, key[phase]) }), `${lang} ${phase}`);
    }
    assert.ok(
      view.find({ text: t(lang, 'profileInherited', { phase: t(lang, 'phaseDraft') }) }),
    );
    assert.ok(
      view.find({ text: t(lang, 'profileInherited', { phase: t(lang, 'phaseReview') }) }),
    );
    assert.ok(view.find({ text: t(lang, 'modelsReviewNote') }));
    await view.unmount();
  }
});

test('saved profiles are written per phase and survive a reload; override does not touch them', async () => {
  let saved: Partial<Record<ProfilePhase, StoredProfile>> = {};
  const saveCalls: unknown[] = [];
  const requests = (): MockRequests => ({
    'project.get': () =>
      projectFixture({
        profiles: profilesState(saved),
        changes: [changeFor('reviewing')],
      }),
    'models.get': modelsFixture,
    'profiles.set': (input) => {
      saveCalls.push(input);
      if (input.profile === null) {
        const next = { ...saved };
        delete next[input.phase];
        saved = next;
      } else {
        saved = { ...saved, [input.phase]: input.profile as StoredProfile };
      }
      return { ok: true };
    },
  });
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({
      profiles: profilesState(saved),
      changes: [changeFor('reviewing')],
    }),
    persisted: { plugin: { panelTab: 'models' } },
    requests: requests(),
  });
  const agentSelects = view.findAll({ type: 'Select', label: 'Agente' });
  assert.ok(agentSelects.length >= 5);
  await view.select(agentSelects[0] ?? { type: 'Select' }, 'codex');
  await view.settled();
  assert.deepEqual(saveCalls, [
    { workspaceId: 'ws1', phase: 'draft', profile: { agent: 'codex', model: '', effort: '' } },
  ]);
  assert.deepEqual(saved.draft, { agent: 'codex', model: '', effort: '' });

  // Fix now inherits Codex from Draft, and its override clears back to inheritance.
  const fixAgent = view.findAll({ type: 'Select', label: 'Agente' })[1];
  assert.ok(fixAgent);
  await view.select(fixAgent, 'claude');
  await view.settled();
  assert.deepEqual(saveCalls[1], {
    workspaceId: 'ws1',
    phase: 'fix',
    profile: { agent: 'claude', model: '', effort: '' },
  });
  await view.press({ role: 'button', text: 'Usar lo de Redactar' });
  await view.settled();
  assert.deepEqual(saveCalls[2], {
    workspaceId: 'ws1',
    phase: 'fix',
    profile: null,
  });
  assert.equal(saved.fix, undefined);
  await view.unmount();

  // Reload: saved profiles appear again.
  const again = await mountPanel({
    lang: 'es',
    project: projectFixture({
      profiles: profilesState(saved),
      changes: [changeFor('reviewing')],
    }),
    persisted: { plugin: { panelTab: 'models' } },
    requests: requests(),
  });
  const draftAgent = again.findAll({ type: 'Select', label: 'Agente' })[0];
  assert.ok(draftAgent);
  assert.equal(again.valueOf(draftAgent), 'codex');
  assert.ok(
    again.find({
      text: t('es', 'profileInherited', { phase: t('es', 'phaseDraft') }),
    }),
  );
  await again.unmount();
});

test('agent without model list offers a handwritten id and no effort', async () => {
  let saved: Partial<Record<ProfilePhase, StoredProfile>> = {
    implement: { agent: 'opencode', model: '', effort: '' },
  };
  const saveCalls: unknown[] = [];
  const uncommonModels: ModelsGetResponse = {
    ...modelsFixture,
    agents: modelsFixture.agents.map((agent) =>
      agent.id === 'opencode'
        ? { ...agent, models: { status: 'unavailable', models: [] } }
        : agent,
    ),
  };
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ profiles: profilesState(saved) }),
    persisted: { plugin: { panelTab: 'models' } },
    requests: {
      'models.get': uncommonModels,
      'profiles.set': (input) => {
        saveCalls.push(input);
        if (input.profile !== null && input.profile !== undefined) {
          saved = { ...saved, [input.phase]: input.profile as StoredProfile };
        }
        return { ok: true };
      },
    },
  });
  assert.ok(
    view.find({
      text: 'Orca no puede listar los modelos de este agente. Escribe un identificador o deja el valor por defecto.',
    }),
  );
  const modelSelects = view.findAll({ type: 'Select', label: 'Modelo' });
  // Implement is the fourth phase and has no model select.
  assert.ok(modelSelects.length <= 4);
  const customInputs = view.findAll({ type: 'Input', label: 'Identificador del modelo' });
  assert.equal(customInputs.length, 1);
  await view.type(customInputs[0] ?? {}, 'my-model');
  await view.settled();
  assert.equal(saveCalls.length, 0);
  await view.press({ role: 'button', text: 'Guardar modelo' });
  await view.settled();
  assert.equal(saveCalls.length, 1);
  assert.deepEqual(saveCalls[0], {
    workspaceId: 'ws1',
    phase: 'implement',
    profile: { agent: 'opencode', model: 'my-model', effort: '', custom: true },
  });
  await view.unmount();
});

test('model without efforts hides the effort selector', async () => {
  const saved: Partial<Record<ProfilePhase, StoredProfile>> = {
    implement: { agent: 'opencode', model: 'nan/deepseek', effort: '' },
  };
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ profiles: profilesState(saved) }),
    persisted: { plugin: { panelTab: 'models' } },
    requests: { 'models.get': modelsFixture },
  });
  const effortSelects = view.findAll({ type: 'Select', label: 'Esfuerzo' });
  // Draft, Fix and Review/Compare(sonnet alias) plus Implement has no efforts.
  const modelSelects = view.findAll({ type: 'Select', label: 'Modelo' });
  assert.ok(modelSelects.length >= 4);
  assert.ok(effortSelects.length <= 1);
  await view.unmount();
});

test('Review and Compare only offer admitted CLIs and explain why others are excluded', async () => {
  const notAdmittedReviewers = {
    ...reviewers(),
    codex: {
      cli: 'codex' as const,
      status: 'failed' as const,
      failedCheck: 'outside_read',
      version: '0.179.0',
      admitted: false,
    },
  };
  const models: ModelsGetResponse = {
    ...modelsFixture,
    admittedReviewers: ['claude'],
  };
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({
      reviewers: notAdmittedReviewers,
    }),
    persisted: { plugin: { panelTab: 'models' } },
    requests: { 'models.get': models },
  });
  assert.ok(view.find({ text: /Codex no está disponible como revisor.*outside_read/ }));
  assert.ok(
    view.find({
      text: /OpenCode no está admitido como revisor: solo se admiten CLI revisoras con aislamiento comprobado\./,
    }),
  );
  const agentOptions = selectOptions(view, 'Agente');
  assert.ok(agentOptions.length >= 5);
  const reviewIndex = PHASES.indexOf('review');
  const driftIndex = PHASES.indexOf('drift');
  assert.deepEqual(agentOptions[reviewIndex], ['claude']);
  assert.deepEqual(agentOptions[driftIndex], ['claude']);
  await view.unmount();
});

test('saved agent that is not installed asks to choose another and keeps the value visible', async () => {
  const saved: Partial<Record<ProfilePhase, StoredProfile>> = {
    implement: { agent: 'gone-agent', model: 'gone-model', effort: '' },
  };
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture({ profiles: profilesState(saved) }),
    persisted: { plugin: { panelTab: 'models' } },
    requests: { 'models.get': modelsFixture },
  });
  assert.ok(
    view.find({
      text: 'El agente guardado gone-agent no está instalado.',
    }),
  );
  const options = selectOptions(view, 'Agente');
  const implementIndex = PHASES.indexOf('implement');
  assert.ok(options[implementIndex]?.includes('gone-agent'));
  await view.unmount();
});

test('handwritten model id and profile save failure are handled', async () => {
  let saved: Partial<Record<ProfilePhase, StoredProfile>> = {};
  const saveCalls: unknown[] = [];
  const view = await mountPanel({
    lang: 'es',
    project: projectFixture(),
    persisted: { plugin: { panelTab: 'models' } },
    requests: {
      'project.get': () => projectFixture({ profiles: profilesState(saved) }),
      'models.get': modelsFixture,
      'profiles.set': (input) => {
        saveCalls.push(input);
        if (input.profile && input.profile.model === '') {
          saved = { ...saved, [input.phase]: input.profile as StoredProfile };
          return { ok: true };
        }
        return { error: { code: 'action_failed', reason: 'internal_error' } };
      },
    },
  });
  const draftModelSelect = view.findAll({ type: 'Select', label: 'Modelo' })[0];
  assert.ok(draftModelSelect);
  await view.select(draftModelSelect, '__custom__');
  await view.settled();
  const customInput = view.find({ type: 'Input', label: 'Identificador del modelo' });
  assert.ok(customInput);
  await view.type(customInput, 'my-model');
  await view.settled();
  assert.equal(saveCalls.length, 0);
  await view.press({ role: 'button', text: 'Guardar modelo' });
  await view.settled();
  assert.ok(view.find({ text: 'Identificador escrito a mano' }));
  assert.ok(view.find({ text: 'Error interno del plugin.' }));
  assert.equal(saveCalls.length, 1);
  assert.deepEqual(saveCalls[0], {
    workspaceId: 'ws1',
    phase: 'draft',
    profile: { agent: 'claude', model: 'my-model', effort: '', custom: true },
  });
  await view.unmount();
});

// ---------------------------------------------------------------------------
// Specs tab

test('specs tab lists capabilities with their last comparison in both languages', async () => {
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
  for (const lang of LANGS) {
    const view = await mountPanel({
      lang,
      project: projectFixture({ capabilities }),
      persisted: { plugin: { panelTab: 'specs' } },
    });
    for (const capability of capabilities) {
      assert.ok(treeHasText(view, capability.name));
    }
    assert.ok(view.find({ text: t(lang, 'capabilityNoDrift') }));
    assert.ok(view.find({ text: t(lang, 'driftMatch') }));
    assert.ok(view.find({ text: t(lang, 'driftDifferencesMany', { count: 2 }) }));
    assert.ok(view.find({ text: t(lang, 'driftOutdated') }));
    assert.ok(view.find({ text: t(lang, 'driftFailed') }));
    await view.unmount();
  }

  const empty = await mountPanel({
    lang: 'en',
    project: projectFixture({ capabilities: [] }),
    persisted: { plugin: { panelTab: 'specs' } },
  });
  assert.ok(treeHasText(empty, t('en', 'specsEmptyTitle')));
  await empty.unmount();
});
