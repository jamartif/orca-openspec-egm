import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allowedAgentsForPhase,
  isClaudeAlias,
  parseAgentModels,
  parseInstalledAgents,
  PHASE_DEFAULTS,
  resolveProfile,
  supportsEfforts,
  validateProfile,
} from '../../src/core/profiles.ts';
import type {
  AgentModelsResult,
  Catalogue,
  ModelInfo,
  StoredProfile,
} from '../../src/core/profiles.ts';

function agentModels(agent: string, models: ModelInfo[]): AgentModelsResult {
  return { status: 'available', agent, models };
}

const claudeModels: AgentModelsResult = agentModels('claude', [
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
]);

const codexModels: AgentModelsResult = agentModels('codex', [
  {
    id: 'gpt-6-luna',
    label: 'GPT-6-Luna',
    isDefault: true,
    efforts: ['low', 'medium', 'high'],
    effortsKnown: true,
  },
]);

const catalogue: Catalogue = {
  installed: ['claude', 'codex', 'opencode'],
  models: {
    claude: claudeModels,
    codex: codexModels,
    opencode: {
      status: 'available',
      agent: 'opencode',
      models: [
        {
          id: 'nan/deepseek-v4-pro',
          label: 'DeepSeek',
          isDefault: false,
          efforts: [],
          effortsKnown: false,
        },
      ],
    },
  },
};

test('default resolution follows the table', () => {
  assert.deepEqual(resolveProfile('draft'), {
    agent: 'claude',
    model: '',
    effort: '',
  });
  assert.deepEqual(resolveProfile('fix'), {
    agent: 'claude',
    model: '',
    effort: '',
  });
  assert.deepEqual(resolveProfile('review'), {
    agent: 'claude',
    model: 'sonnet',
    effort: '',
  });
  assert.deepEqual(resolveProfile('implement'), {
    agent: 'claude',
    model: '',
    effort: '',
  });
  assert.deepEqual(resolveProfile('drift'), {
    agent: 'claude',
    model: 'sonnet',
    effort: '',
  });
  assert.deepEqual(PHASE_DEFAULTS.review, resolveProfile('review'));
});

test('inheritance: fix inherits draft and drift inherits review', () => {
  const draft: StoredProfile = { agent: 'codex', model: 'gpt-6-luna', effort: 'high' };
  const review: StoredProfile = {
    agent: 'claude',
    model: 'claude-opus-5-6',
    effort: 'medium',
  };
  assert.deepEqual(resolveProfile('fix', { draft }), draft);
  assert.deepEqual(resolveProfile('drift', { review }), review);
  assert.deepEqual(
    resolveProfile('fix', { draft, fix: { agent: 'claude', model: '', effort: '' } }),
    { agent: 'claude', model: '', effort: '' },
  );
  assert.deepEqual(
    resolveProfile('drift', { review, drift: { agent: 'codex', model: '', effort: '' } }),
    { agent: 'codex', model: '', effort: '' },
  );
  assert.deepEqual(resolveProfile('fix', { draft: null }), PHASE_DEFAULTS.draft);
  assert.deepEqual(resolveProfile('drift', { review: null }), PHASE_DEFAULTS.review);
});

test('resolution order: request, saved phase, inherited phase, table', () => {
  const saved = {
    draft: { agent: 'claude', model: 'claude-opus-5-6', effort: 'high' },
    fix: { agent: 'codex', model: 'gpt-6-luna', effort: 'low' },
    review: { agent: 'claude', model: 'opus', effort: '' },
  };
  const request = { agent: 'codex', model: 'gpt-6-luna', effort: 'medium' };
  assert.deepEqual(resolveProfile('fix', saved, request), request);
  assert.deepEqual(resolveProfile('fix', saved), saved.fix);
  assert.deepEqual(resolveProfile('implement', saved), PHASE_DEFAULTS.implement);
  assert.deepEqual(resolveProfile('drift', saved), saved.review);
  assert.deepEqual(resolveProfile('draft', saved), saved.draft);

  const partialRequest = resolveProfile('draft', saved, { agent: 'codex' });
  assert.deepEqual(partialRequest, { agent: 'codex', model: '', effort: '' });
  assert.deepEqual(saved.draft, {
    agent: 'claude',
    model: 'claude-opus-5-6',
    effort: 'high',
  });
});

test('a handwritten model keeps its custom flag through resolution', () => {
  const saved: StoredProfile = {
    agent: 'claude',
    model: 'my-team-model',
    effort: '',
    custom: true,
  };
  const resolved = resolveProfile('implement', {
    implement: saved,
  });
  assert.deepEqual(resolved, saved);
  assert.equal(resolveProfile('implement', {}, saved).custom, true);
});

test('parses installed agents and model lists ignoring unused fields', () => {
  const installed = parseInstalledAgents({
    id: 'abc',
    ok: true,
    result: {
      agents: [
        { id: 'claude', name: 'Claude', default: true, extra: 'ignored' },
        { id: 'codex', name: 'Codex', default: false },
        { name: 'no id' },
      ],
    },
    _meta: { runtimeId: 'x' },
  });
  assert.deepEqual(installed, {
    status: 'available',
    agents: [
      { id: 'claude', name: 'Claude', default: true },
      { id: 'codex', name: 'Codex', default: false },
    ],
  });

  const models = parseAgentModels({
    ok: true,
    result: {
      agent: 'claude',
      origin: 'probe',
      models: [
        {
          id: 'claude-sonnet-5-6',
          resolvedModel: 'claude-sonnet-5-6',
          label: 'Sonnet 5.6',
          description: 'ignored',
          isDefault: false,
          supportsAutoMode: true,
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'high', label: 'High', description: 'ignored' },
          ],
        },
      ],
      fetchedAt: '2026-12-29',
    },
  });
  assert.deepEqual(models, {
    status: 'available',
    agent: 'claude',
    models: [
      {
        id: 'claude-sonnet-5-6',
        label: 'Sonnet 5.6',
        isDefault: false,
        efforts: ['low', 'high'],
        effortsKnown: true,
      },
    ],
  });
});

test('parses an agent without effort levels and without model list', () => {
  const models = parseAgentModels({
    ok: true,
    result: {
      agent: 'opencode',
      models: [
        {
          id: 'nan/deepseek-v4-pro',
          label: 'NaN / DeepSeek',
          isDefault: false,
          efforts: [],
          effortsKnown: false,
        },
      ],
    },
  });
  assert.equal(models.status, 'available');
  if (models.status !== 'available') return;
  const model = models.models[0]!;
  assert.equal(supportsEfforts(model), false);
  assert.equal(model.effortsKnown, false);
  assert.deepEqual(model.efforts, []);

  assert.deepEqual(parseAgentModels({ ok: true, result: { models: [] } }), {
    status: 'unavailable',
  });
  assert.deepEqual(parseAgentModels({ ok: false, error: 'nope' }), {
    status: 'unavailable',
  });
  assert.deepEqual(parseAgentModels(null), { status: 'unavailable' });
  assert.deepEqual(parseInstalledAgents({ ok: false }), {
    status: 'unavailable',
  });
});

test('offers allowed agents per phase and filters reviewers', () => {
  assert.deepEqual(
    allowedAgentsForPhase('draft', ['claude', 'codex', 'opencode']),
    ['claude', 'codex', 'opencode'],
  );
  assert.deepEqual(
    allowedAgentsForPhase('fix', ['claude', 'codex', 'opencode']),
    ['claude', 'codex', 'opencode'],
  );
  assert.deepEqual(
    allowedAgentsForPhase('implement', ['claude', 'codex', 'opencode']),
    ['claude', 'codex', 'opencode'],
  );
  assert.deepEqual(
    allowedAgentsForPhase('review', ['claude', 'codex', 'opencode']),
    ['claude', 'codex'],
  );
  assert.deepEqual(
    allowedAgentsForPhase('drift', ['claude', 'codex', 'opencode']),
    ['claude', 'codex'],
  );
  assert.deepEqual(
    allowedAgentsForPhase('review', ['claude', 'codex'], ['claude']),
    ['claude'],
  );
  assert.deepEqual(allowedAgentsForPhase('draft', null), []);
  assert.deepEqual(allowedAgentsForPhase('review', null), ['claude', 'codex']);
});

test('validates installed agents and rejects missing ones', () => {
  assert.deepEqual(
    validateProfile('draft', { agent: 'claude', model: '', effort: '' }, catalogue),
    { ok: true },
  );
  assert.deepEqual(
    validateProfile(
      'implement',
      { agent: 'missing', model: '', effort: '' },
      catalogue,
    ),
    { ok: false, reason: 'agent_not_installed' },
  );
  assert.deepEqual(
    validateProfile(
      'review',
      { agent: 'opencode', model: '', effort: '' },
      catalogue,
    ),
    { ok: false, reason: 'agent_not_allowed' },
  );
  assert.deepEqual(
    validateProfile(
      'review',
      { agent: 'codex', model: '', effort: '' },
      { ...catalogue, admittedReviewers: ['claude'] },
    ),
    { ok: false, reason: 'agent_not_allowed' },
  );
});

test('rejects a retired model without substituting it', () => {
  const saved: StoredProfile = {
    agent: 'claude',
    model: 'claude-old-model',
    effort: '',
  };
  const resolved = resolveProfile('implement', { implement: saved });
  assert.deepEqual(resolved, saved);
  assert.deepEqual(validateProfile('implement', resolved, catalogue), {
    ok: false,
    reason: 'model_unavailable',
  });
});

test('accepts any model when the catalogue or agent list is unavailable', () => {
  const profile: StoredProfile = {
    agent: 'claude',
    model: 'claude-something',
    effort: 'high',
  };
  assert.deepEqual(
    validateProfile('implement', profile, {
      installed: null,
      models: {},
    }),
    { ok: true },
  );
  assert.deepEqual(
    validateProfile('implement', profile, {
      installed: ['claude'],
      models: { claude: { status: 'unavailable' } },
    }),
    { ok: true },
  );
  assert.deepEqual(
    validateProfile('implement', profile, {
      installed: ['claude'],
      models: {},
    }),
    { ok: true },
  );
});

test('accepts a handwritten model marked custom', () => {
  const profile: StoredProfile = {
    agent: 'claude',
    model: 'my-handwritten-model',
    effort: 'high',
    custom: true,
  };
  assert.deepEqual(validateProfile('implement', profile, catalogue), { ok: true });
  assert.deepEqual(
    validateProfile('review', profile, catalogue),
    { ok: true },
  );
  assert.deepEqual(
    validateProfile(
      'implement',
      { ...profile, agent: 'not-installed' },
      catalogue,
    ),
    { ok: false, reason: 'agent_not_installed' },
  );
});

test('accepts Claude aliases always', () => {
  for (const alias of ['opus', 'sonnet', 'haiku', 'fable']) {
    assert.equal(isClaudeAlias(alias), true);
    assert.deepEqual(
      validateProfile(
        'review',
        { agent: 'claude', model: alias, effort: '' },
        catalogue,
      ),
      { ok: true },
    );
  }
  assert.equal(isClaudeAlias('SONNET'), false);
  assert.deepEqual(
    validateProfile(
      'implement',
      { agent: 'codex', model: 'sonnet', effort: '' },
      catalogue,
    ),
    { ok: false, reason: 'model_unavailable' },
  );
});

test('validates models with and without effort levels', () => {
  assert.deepEqual(
    validateProfile(
      'review',
      { agent: 'claude', model: 'claude-sonnet-5-6', effort: 'high' },
      catalogue,
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateProfile(
      'review',
      { agent: 'claude', model: 'claude-sonnet-5-6', effort: 'max' },
      catalogue,
    ),
    { ok: false, reason: 'effort_unavailable' },
  );
  assert.deepEqual(
    validateProfile(
      'implement',
      { agent: 'opencode', model: 'nan/deepseek-v4-pro', effort: '' },
      catalogue,
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateProfile(
      'implement',
      { agent: 'opencode', model: 'nan/deepseek-v4-pro', effort: 'high' },
      catalogue,
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateProfile(
      'draft',
      { agent: 'claude', model: '', effort: '' },
      catalogue,
    ),
    { ok: true },
  );
});
