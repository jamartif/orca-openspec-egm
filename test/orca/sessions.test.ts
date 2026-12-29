import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Store } from '../../src/core/store.ts';
import { BusyTracker, OrcaCli, SessionsService } from '../../src/sessions.ts';
import type { ChangeJobContext } from '../../src/sessions.ts';
import type { HostBridge } from '../../src/bridge.ts';
import { makeTempDir, removeDir } from '../helpers/temp.ts';
import {
  installFakeOpenspecDynamic,
  installFakeOrca,
  initGitRepo,
  writeChange,
} from '../helpers/orca.ts';

class FakeBridge implements HostBridge {
  readonly storage = new Map<string, unknown>();
  readonly calls: Array<{ method: string; params: unknown }> = [];
  readonly sendTexts: Array<{ terminalId: string; text: string; enter?: boolean }> = [];
  readonly logs: string[] = [];
  agents: Array<{
    terminalId: string;
    state: 'working' | 'blocked' | 'waiting' | 'done';
    stateStartedAt?: number;
  }> = [];
  acceptSend = true;

  async call(method: string, params?: unknown): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === 'agents.list') return { agents: this.agents };
    if (method === 'terminal.sendText') {
      this.sendTexts.push(params as { terminalId: string; text: string; enter?: boolean });
      return { accepted: this.acceptSend };
    }
    if (method === 'notifications.show') return { delivered: true };
    if (method === 'statusBar.update') return { ok: true };
    throw new Error(`unexpected host call ${method}`);
  }

  async storageGet(key: string): Promise<unknown> {
    return this.storage.has(key) ? this.storage.get(key) : null;
  }

  async storageSet(key: string, value: unknown): Promise<void> {
    this.storage.set(key, value);
  }

  onStorageChange(): () => void {
    return () => undefined;
  }

  async settingsGet(): Promise<Record<string, unknown>> {
    return {};
  }

  onSettingsChange(): () => void {
    return () => undefined;
  }

  log(message: string): void {
    this.logs.push(message);
  }
}

interface SessionHarness {
  root: string;
  repo: string;
  fakeOrca: string;
  log: string;
  store: Store;
  bridge: FakeBridge;
  ctx: ChangeJobContext;
  makeService(options?: {
    now?: () => number;
    extraEnv?: Record<string, string>;
    ttlMs?: number;
    admittedReviewers?: () => Array<'claude' | 'codex'>;
  }): Promise<SessionsService>;
}

async function setup(
  t: { after: (fn: () => Promise<void>) => void },
  options: { change?: string } = {},
): Promise<SessionHarness> {
  const root = await makeTempDir('orca-openspec-egm-sess-');
  t.after(() => removeDir(root));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  await initGitRepo(repo);
  await mkdir(path.join(repo, 'openspec', 'changes'), { recursive: true });
  const fakeOpenspec = await installFakeOpenspecDynamic(bin);
  const fakeOrca = await installFakeOrca(bin);
  if (options.change) await writeChange(repo, options.change);
  const store = await Store.open(repo);
  const bridge = new FakeBridge();
  const ctx: ChangeJobContext = {
    workspaceId: 'ws-1',
    root: repo,
    store,
    openspecPath: fakeOpenspec,
    egmPath: path.join(root, 'vendor', 'egm'),
  };
  return {
    root,
    repo,
    fakeOrca,
    log: path.join(root, 'orca.log'),
    store,
    bridge,
    ctx,
    async makeService(serviceOptions = {}) {
      const cli = new OrcaCli({
        command: fakeOrca,
        env: {
          FAKE_ORCA_LOG: path.join(root, 'orca.log'),
          ...(serviceOptions.extraEnv ?? {}),
        },
      });
      const service = new SessionsService({
        bridge,
        cli,
        now: serviceOptions.now,
        ttlMs: serviceOptions.ttlMs,
        admittedReviewers: serviceOptions.admittedReviewers,
      });
      await service.load();
      return service;
    },
  };
}

async function readOrcaLog(file: string): Promise<Array<Record<string, unknown>>> {
  try {
    const text = await readFile(file, 'utf8');
    return text
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function launchCalls(log: Array<Record<string, unknown>>): Array<string[]> {
  return log
    .map((entry) => entry.args as string[])
    .filter((args) => args[0] === 'agent' && args[1] === 'launch');
}

function flagValue(args: string[], flag: string): string | null {
  const index = args.indexOf(flag);
  if (index < 0) return null;
  return args[index + 1] ?? null;
}

test('models.get uses the fake Orca CLI, caches for ten minutes and handles unavailable lists', async (t) => {
  const h = await setup(t);
  let now = Date.parse('2026-12-29T10:00:00.000Z');
  const service = await h.makeService({
    now: () => now,
    admittedReviewers: () => ['claude'],
  });
  const first = await service.getModels();
  assert.equal(first.status, 'available');
  assert.deepEqual(
    first.agents.map((agent) => agent.id),
    ['claude', 'codex'],
  );
  const claude = first.agents.find((agent) => agent.id === 'claude');
  assert.ok(claude);
  if (claude) {
    assert.equal(claude.models.status, 'available');
    const sonnet = claude.models.models.find((model) => model.id === 'claude-sonnet-5-6');
    assert.ok(sonnet);
    if (sonnet) {
      assert.equal(sonnet.effortsKnown, true);
      assert.deepEqual(sonnet.efforts, ['low', 'medium', 'high']);
    }
  }
  assert.deepEqual(first.admittedReviewers, ['claude']);
  assert.equal(first.fetchedAt, new Date(now).toISOString());

  const afterFirst = await readOrcaLog(h.log);
  assert.equal(
    afterFirst.filter((entry) => (entry.args as string[])[1] === 'installed').length,
    1,
  );
  assert.equal(
    afterFirst.filter((entry) => (entry.args as string[])[1] === 'models').length,
    2,
  );

  await service.getModels();
  const afterSecond = await readOrcaLog(h.log);
  assert.equal(afterSecond.length, afterFirst.length);

  now += 10 * 60 * 1000 + 1;
  await service.getModels();
  const afterTtl = await readOrcaLog(h.log);
  assert.ok(afterTtl.length > afterSecond.length);

  const beforeRefresh = afterTtl.length;
  await service.getModels(true);
  const afterRefresh = await readOrcaLog(h.log);
  assert.ok(afterRefresh.length > beforeRefresh);

  const failing = await h.makeService({ extraEnv: { FAKE_ORCA_INSTALLED_FAIL: '1' } });
  const unavailable = await failing.getModels();
  assert.equal(unavailable.status, 'unavailable');
  assert.deepEqual(unavailable.agents, []);
  assert.equal(unavailable.fetchedAt, null);

  const modelsDir = path.join(h.root, 'models');
  await mkdir(modelsDir, { recursive: true });
  await writeFile(
    path.join(modelsDir, 'claude.json'),
    JSON.stringify({
      ok: true,
      result: {
        agent: 'claude',
        models: [
          {
            id: 'claude-no-efforts',
            label: 'No efforts',
            isDefault: true,
            efforts: [],
            effortsKnown: false,
          },
        ],
      },
    }),
    'utf8',
  );
  const noList = await h.makeService({
    extraEnv: { FAKE_ORCA_MODELS_DIR: modelsDir },
  });
  const catalogue = await noList.getModels();
  assert.equal(catalogue.status, 'available');
  const claudeNoEfforts = catalogue.agents.find((agent) => agent.id === 'claude');
  const codexNoList = catalogue.agents.find((agent) => agent.id === 'codex');
  assert.ok(claudeNoEfforts);
  assert.ok(codexNoList);
  if (claudeNoEfforts) {
    const model = claudeNoEfforts.models.models[0];
    assert.ok(model);
    if (model) {
      assert.equal(model.effortsKnown, false);
      assert.deepEqual(model.efforts, []);
    }
  }
  if (codexNoList) {
    assert.equal(codexNoList.models.status, 'unavailable');
    assert.deepEqual(codexNoList.models.models, []);
  }
});

test('profiles.set persists per phase, resolves inheritance and keeps request overrides out of storage', async (t) => {
  const h = await setup(t);
  const service = await h.makeService();
  const initial = service.profilesState();
  assert.deepEqual(initial.resolved.draft, { agent: 'claude', model: '', effort: '' });
  assert.deepEqual(initial.resolved.review, { agent: 'claude', model: 'sonnet', effort: '' });
  assert.deepEqual(initial.resolved.fix, { agent: 'claude', model: '', effort: '' });
  assert.deepEqual(initial.resolved.drift, { agent: 'claude', model: 'sonnet', effort: '' });

  const setDraft = await service.setProfile('draft', {
    agent: 'codex',
    model: 'gpt-6-luna',
    effort: 'high',
  });
  assert.deepEqual(setDraft, { ok: true });
  let state = service.profilesState();
  assert.deepEqual(state.resolved.fix, { agent: 'codex', model: 'gpt-6-luna', effort: 'high' });
  assert.deepEqual(state.resolved.drift, { agent: 'claude', model: 'sonnet', effort: '' });

  await service.setProfile('fix', { agent: 'claude', model: '', effort: '' });
  state = service.profilesState();
  assert.deepEqual(state.resolved.fix, { agent: 'claude', model: '', effort: '' });
  assert.deepEqual(state.resolved.draft, { agent: 'codex', model: 'gpt-6-luna', effort: 'high' });

  await service.setProfile('fix', null);
  state = service.profilesState();
  assert.deepEqual(state.resolved.fix, { agent: 'codex', model: 'gpt-6-luna', effort: 'high' });

  assert.deepEqual(await service.setProfile('review', { agent: 'opencode', model: 'x' }), {
    ok: true,
  });
  assert.deepEqual(await service.setProfile('nope', { agent: 'claude' }), {
    error: { code: 'invalid_params', reason: 'invalid_phase' },
  });
  assert.deepEqual(await service.setProfile('draft', { agent: '' }), {
    error: { code: 'invalid_params', reason: 'invalid_profile' },
  });

  const restarted = await h.makeService();
  const persisted = restarted.profilesState();
  assert.deepEqual(persisted.saved.draft, { agent: 'codex', model: 'gpt-6-luna', effort: 'high' });
  assert.deepEqual(persisted.saved.review, { agent: 'opencode', model: 'x', effort: '' });
});

test('change.create writes the prompt and session, validates profiles and never retries launch', async (t) => {
  const h = await setup(t);
  const service = await h.makeService();
  const created = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'add-login',
    description: 'Add login with email and password. Keep {{DIFFERENCES_SECTION}} as is.',
  });
  assert.ok(!('error' in created));
  if ('error' in created) return;
  assert.equal(created.terminalId, 'terminal-1');
  const log = await readOrcaLog(h.log);
  const launches = launchCalls(log);
  assert.equal(launches.length, 1);
  const args = launches[0]!;
  assert.equal(flagValue(args, '--agent'), 'claude');
  assert.equal(flagValue(args, '--worktree'), `path:${h.repo}`);
  assert.equal(flagValue(args, '--surface'), 'terminal');
  assert.equal(flagValue(args, '--model'), null);
  assert.equal(flagValue(args, '--effort'), null);
  assert.equal(args.at(-1), '--json');
  const promptLine = flagValue(args, '--prompt') ?? '';
  assert.ok(promptLine.length > 0);
  assert.ok(!promptLine.includes('\n'));
  assert.match(promptLine, /Read the prompt file/);

  const prompt = await h.store.readPrompt('add-login', 'draft');
  assert.ok(prompt.value);
  if (prompt.value) {
    assert.ok(prompt.value.includes(h.ctx.openspecPath));
    assert.ok(prompt.value.includes(h.ctx.egmPath));
    assert.ok(prompt.value.includes('<user_description>'));
    assert.ok(
      prompt.value.includes('Add login with email and password. Keep {{DIFFERENCES_SECTION}} as is.'),
    );
    assert.ok(prompt.value.includes('egm-draft/SKILL.md'));
  }
  const session = await h.store.readSession('add-login');
  assert.ok(session.value);
  if (session.value) {
    assert.equal(session.value.drafter?.terminalId, 'terminal-1');
    assert.equal(session.value.drafter?.agent, 'claude');
    assert.equal(session.value.drafter?.model, '');
    assert.equal(session.value.drafter?.effort, '');
    assert.ok(session.value.drafter?.startedAt);
    assert.ok(session.value.drafter?.sentAt);
    assert.equal(session.value.jobs.length, 1);
    assert.equal(session.value.jobs[0]?.phase, 'draft');
  }

  const withProfile = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'with-model',
    description: 'Use a specific model.',
    profile: { agent: 'claude', model: 'sonnet', effort: 'high' },
  });
  assert.ok(!('error' in withProfile));
  if (!('error' in withProfile)) {
    assert.equal(withProfile.terminalId, 'terminal-2');
  }
  const launches2 = launchCalls(await readOrcaLog(h.log));
  assert.equal(launches2.length, 2);
  assert.equal(flagValue(launches2[1]!, '--model'), 'sonnet');
  assert.equal(flagValue(launches2[1]!, '--effort'), 'high');
  const session2 = await h.store.readSession('with-model');
  assert.equal(session2.value?.drafter?.model, 'sonnet');
  assert.equal(session2.value?.drafter?.effort, 'high');
  assert.deepEqual(service.profilesState().saved, {});

  const retired = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'retired',
    description: 'Retired model.',
    profile: { agent: 'claude', model: 'claude-old-model', effort: '' },
  });
  assert.deepEqual(retired, {
    error: { code: 'invalid_params', reason: 'model_unavailable' },
  });
  const notInstalled = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'not-installed',
    description: 'Agent not installed.',
    profile: { agent: 'opencode', model: '', effort: '' },
  });
  assert.deepEqual(notInstalled, {
    error: { code: 'invalid_params', reason: 'agent_not_installed' },
  });
  assert.equal(launchCalls(await readOrcaLog(h.log)).length, 2);

  const alias = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'alias',
    description: 'Alias model.',
    profile: { agent: 'claude', model: 'opus', effort: '' },
  });
  assert.ok(!('error' in alias));
  const aliasLaunch = launchCalls(await readOrcaLog(h.log)).at(-1)!;
  assert.equal(flagValue(aliasLaunch, '--model'), 'opus');

  const custom = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'custom-model',
    description: 'Custom model.',
    profile: { agent: 'claude', model: 'my-team-model', custom: true },
  });
  assert.ok(!('error' in custom));

  const failing = await h.makeService({
    extraEnv: { FAKE_ORCA_LAUNCH_FAIL: '1', FAKE_ORCA_LAUNCH_MESSAGE: 'boom from cli' },
  });
  const beforeFail = launchCalls(await readOrcaLog(h.log)).length;
  const failed = await failing.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'launch-fail',
    description: 'Fails.',
  });
  assert.deepEqual(failed, {
    error: { code: 'action_failed', reason: 'agent_launch_failed' },
    detail: 'boom from cli',
  });
  assert.equal(launchCalls(await readOrcaLog(h.log)).length, beforeFail + 1);
  assert.equal((await h.store.readSession('launch-fail')).value, null);

  const invalidCli = await h.makeService({
    extraEnv: { FAKE_ORCA_LAUNCH_INVALID: '1' },
  });
  const beforeInvalid = launchCalls(await readOrcaLog(h.log)).length;
  const invalid = await invalidCli.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'launch-invalid',
    description: 'Invalid response.',
  });
  assert.deepEqual(invalid, {
    error: { code: 'action_failed', reason: 'agent_launch_invalid_response' },
  });
  assert.equal(launchCalls(await readOrcaLog(h.log)).length, beforeInvalid + 1);
});

test('change.create rejects bad or repeated names and accepts agents without model lists', async (t) => {
  const h = await setup(t, { change: 'demo' });
  const service = await h.makeService();
  const exists = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'demo',
    description: 'x',
  });
  assert.deepEqual(exists, { error: { code: 'conflict', reason: 'change_exists' } });
  const invalidName = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'Add_Login',
    description: 'x',
  });
  assert.deepEqual(invalidName, {
    error: { code: 'invalid_params', reason: 'invalid_change_name' },
  });
  const reserved = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'archive',
    description: 'x',
  });
  assert.deepEqual(reserved, {
    error: { code: 'invalid_params', reason: 'reserved_change_name' },
  });
  const emptyDescription = await service.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'empty-desc',
    description: '   ',
  });
  assert.deepEqual(emptyDescription, {
    error: { code: 'invalid_params', reason: 'invalid_params' },
  });

  const noInstalled = await h.makeService({
    extraEnv: { FAKE_ORCA_INSTALLED_FAIL: '1' },
  });
  const noList = await noInstalled.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'no-list',
    description: 'Launch when the catalogue is unavailable.',
    profile: { agent: 'claude', model: 'some-model', effort: 'high' },
  });
  assert.ok(!('error' in noList));
  const noModels = await h.makeService({
    extraEnv: { FAKE_ORCA_MODELS_FAIL: '1' },
  });
  const noModelsResult = await noModels.createChange(h.ctx, {
    workspaceId: 'ws-1',
    name: 'no-models',
    description: 'Launch when the model list is unavailable.',
    profile: { agent: 'claude', model: 'some-other-model', effort: '' },
  });
  assert.ok(!('error' in noModelsResult));
});

test('double press and recently launched agents are blocked', async (t) => {
  const h = await setup(t);
  const service = await h.makeService();
  const input = {
    workspaceId: 'ws-1',
    name: 'double',
    description: 'Double press.',
  };
  const firstPromise = service.createChange(h.ctx, input);
  const secondPromise = service.createChange(h.ctx, input);
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.ok(!('error' in first));
  assert.deepEqual(second, { error: { code: 'conflict', reason: 'change_locked' } });
  assert.equal(launchCalls(await readOrcaLog(h.log)).length, 1);

  const restarted = await h.makeService();
  restarted.getBusy();
  const third = await restarted.createChange(h.ctx, input);
  assert.ok('error' in third);
  if ('error' in third) {
    assert.equal(third.error.code, 'conflict');
    assert.equal(third.error.reason, 'drafter_busy');
    assert.equal(third.error.terminalId, 'terminal-1');
  }
  assert.equal(launchCalls(await readOrcaLog(h.log)).length, 1);
});

test('change.draft reuses the drafter terminal, sends one line and marks it busy', async (t) => {
  const h = await setup(t, { change: 'demo' });
  const old = '2026-01-01T00:00:00.000Z';
  await h.store.writeSession('demo', {
    version: 1,
    drafter: {
      terminalId: 'terminal-1',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: old,
      sentAt: old,
    },
    jobs: [],
  });
  h.bridge.agents = [{ terminalId: 'terminal-1', state: 'done' }];
  let now = Date.parse('2026-12-29T10:00:00.000Z');
  const service = await h.makeService({ now: () => now });
  const result = await service.draftChange(h.ctx, { workspaceId: 'ws-1', change: 'demo' });
  assert.deepEqual(result, { terminalId: 'terminal-1' });
  assert.equal(launchCalls(await readOrcaLog(h.log)).length, 0);
  assert.equal(h.bridge.sendTexts.length, 1);
  const sent = h.bridge.sendTexts[0]!;
  assert.equal(sent.terminalId, 'terminal-1');
  assert.equal(sent.enter, true);
  assert.ok(!sent.text.includes('\n'));
  assert.match(sent.text, /Read the prompt file/);
  const prompt = await h.store.readPrompt('demo', 'draft');
  assert.ok(prompt.value?.includes('Continue the existing change in'));
  assert.ok(prompt.value?.includes(h.ctx.openspecPath));
  const session = await h.store.readSession('demo');
  assert.equal(session.value?.drafter?.startedAt, old);
  assert.equal(session.value?.drafter?.sentAt, new Date(now).toISOString());
  assert.equal(session.value?.jobs.length, 1);

  const recent = await service.draftChange(h.ctx, { workspaceId: 'ws-1', change: 'demo' });
  assert.deepEqual(recent, {
    error: { code: 'conflict', reason: 'drafter_busy', terminalId: 'terminal-1' },
  });
  assert.equal(h.bridge.sendTexts.length, 1);

  h.bridge.agents = [{ terminalId: 'terminal-1', state: 'working' }];
  const working = await service.draftChange(h.ctx, { workspaceId: 'ws-1', change: 'demo' });
  assert.equal('error' in working ? working.error.reason : '', 'drafter_busy');
  h.bridge.agents = [{ terminalId: 'terminal-1', state: 'done' }];
  now += 6_000;
  const again = await service.draftChange(h.ctx, { workspaceId: 'ws-1', change: 'demo' });
  assert.deepEqual(again, { terminalId: 'terminal-1' });
  assert.equal(h.bridge.sendTexts.length, 2);
});

test('change.draft launches a new agent when the drafter is closed or uses another profile', async (t) => {
  const h = await setup(t, { change: 'demo' });
  const old = '2026-01-01T00:00:00.000Z';
  await h.store.writeSession('demo', {
    version: 1,
    drafter: {
      terminalId: 'old-terminal',
      agent: 'claude',
      model: 'sonnet',
      effort: '',
      startedAt: old,
      sentAt: old,
    },
    jobs: [],
  });
  h.bridge.agents = [{ terminalId: 'old-terminal', state: 'done' }];
  const service = await h.makeService();
  const result = await service.draftChange(h.ctx, { workspaceId: 'ws-1', change: 'demo' });
  assert.ok(!('error' in result));
  if (!('error' in result)) {
    assert.equal(result.terminalId, 'terminal-1');
  }
  assert.equal(h.bridge.sendTexts.length, 0);
  const launches = launchCalls(await readOrcaLog(h.log));
  assert.equal(launches.length, 1);
  assert.equal(flagValue(launches[0]!, '--model'), null);
  const session = await h.store.readSession('demo');
  assert.equal(session.value?.drafter?.terminalId, 'terminal-1');
  assert.equal(session.value?.drafter?.model, '');
  assert.equal(session.value?.jobs.length, 1);

  await writeChange(h.repo, 'closed');
  await h.store.writeSession('closed', {
    version: 1,
    drafter: {
      terminalId: 'gone',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: old,
      sentAt: old,
    },
    jobs: [],
  });
  h.bridge.agents = [];
  const closed = await service.draftChange(h.ctx, { workspaceId: 'ws-1', change: 'closed' });
  assert.ok(!('error' in closed));
  if (!('error' in closed)) assert.equal(closed.terminalId, 'terminal-2');
});

test('change.draft conflicts with busy agents and running rounds', async (t) => {
  const h = await setup(t, { change: 'impl-busy' });
  const old = '2026-01-01T00:00:00.000Z';
  await h.store.writeSession('impl-busy', {
    version: 1,
    implementer: {
      terminalId: 'impl-1',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: old,
      sentAt: old,
    },
    jobs: [],
  });
  h.bridge.agents = [{ terminalId: 'impl-1', state: 'working' }];
  const service = await h.makeService();
  const busy = await service.draftChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'impl-busy',
  });
  assert.deepEqual(busy, {
    error: { code: 'conflict', reason: 'implementer_busy', terminalId: 'impl-1' },
  });
  assert.equal(launchCalls(await readOrcaLog(h.log)).length, 0);

  await writeChange(h.repo, 'in-round');
  await h.store.writeRound('in-round', {
    version: 1,
    id: 'r1',
    mode: 'quick',
    planHash: 'hash',
    fileHashes: {},
    status: 'running',
    startedAt: old,
    finishedAt: null,
    reviewers: [],
    findings: [],
  });
  h.bridge.agents = [];
  const round = await service.draftChange(h.ctx, {
    workspaceId: 'ws-1',
    change: 'in-round',
  });
  assert.deepEqual(round, { error: { code: 'conflict', reason: 'round_running' } });
});

test('restart with an agent working conflicts without launching another', async (t) => {
  const h = await setup(t, { change: 'demo' });
  const old = '2026-01-01T00:00:00.000Z';
  await h.store.writeSession('demo', {
    version: 1,
    drafter: {
      terminalId: 'terminal-1',
      agent: 'claude',
      model: '',
      effort: '',
      startedAt: old,
      sentAt: old,
    },
    jobs: [],
  });
  h.bridge.agents = [{ terminalId: 'terminal-1', state: 'working' }];
  const service = await h.makeService();
  const result = await service.draftChange(h.ctx, { workspaceId: 'ws-1', change: 'demo' });
  assert.deepEqual(result, {
    error: { code: 'conflict', reason: 'drafter_busy', terminalId: 'terminal-1' },
  });
  assert.equal(launchCalls(await readOrcaLog(h.log)).length, 0);
  assert.equal(h.bridge.sendTexts.length, 0);
});

test('BusyTracker follows the 60 second and 5 second rules', () => {
  const tracker = new BusyTracker();
  tracker.markSent('t1', 1_000);
  assert.equal(tracker.isBusy('t1', 'done', 2_000), true);
  assert.equal(tracker.isBusy('t1', undefined, 2_000), true);
  tracker.observe('t1', 'working', 3_000);
  assert.equal(tracker.isBusy('t1', 'working', 4_000), true);
  assert.equal(tracker.isBusy('t1', 'done', 5_000), true);
  assert.equal(tracker.isBusy('t1', 'done', 6_000), false);
  tracker.markSent('t2', 10_000);
  assert.equal(tracker.isBusy('t2', 'done', 70_001), false);
  assert.equal(tracker.isBusy('t2', 'blocked', 70_001), true);
  tracker.seed('t3', 50_000);
  assert.equal(tracker.isBusy('t3', 'done', 51_000), true);
});
