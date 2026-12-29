import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mockHost, mountWorker } from 'orca/testing';
import * as workerModule from '../../src/worker.ts';
import { computePlan } from '../../src/core/plan.ts';
import { reviewerFindingKey } from '../../src/core/findings.ts';
import { Store } from '../../src/core/store.ts';
import { notificationText, notifyEvent, statusBarPresentation } from '../../src/format.ts';
import { ProjectService } from '../../src/project.ts';
import { SessionsService } from '../../src/sessions.ts';
import type { HostBridge } from '../../src/bridge.ts';
import { makeTempDir, removeDir, withEnv } from '../helpers/temp.ts';
import {
  installFakeOpenspecDynamic,
  installFakeOrca,
  initGitRepo,
  sleep,
  waitFor,
  workspaceContext,
  workspaceRow,
  writeBaseSpec,
  writeChange,
  writeFakeOpenSpecConfig,
} from '../helpers/orca.ts';

interface Harness {
  root: string;
  repo: string;
  bin: string;
  fakeOrca: string;
  fakeOpenspec: string;
  workspaceId: string;
  env: {
    ORCA_CLI_COMMAND: string;
    FAKE_ORCA_LOG: string;
    FAKE_CLI_LOG: string;
  };
}

async function setup(
  t: { after: (fn: () => Promise<void>) => void },
  options: { git?: boolean; openspecDir?: boolean; change?: string } = {},
): Promise<Harness> {
  const root = await makeTempDir('orca-openspec-egm-proj-');
  t.after(() => removeDir(root));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  await mkdir(repo, { recursive: true });
  if (options.git !== false) await initGitRepo(repo);
  const fakeOpenspec = await installFakeOpenspecDynamic(bin);
  const fakeOrca = await installFakeOrca(bin);
  const workspaceId = 'identity:wt1:local:repo';
  if (options.openspecDir !== false) {
    await mkdir(path.join(repo, 'openspec', 'changes'), { recursive: true });
    await writeBaseSpec(repo, 'demo');
    if (options.change) await writeChange(repo, options.change);
  }
  return {
    root,
    repo,
    bin,
    fakeOrca,
    fakeOpenspec,
    workspaceId,
    env: {
      ORCA_CLI_COMMAND: fakeOrca,
      FAKE_ORCA_LOG: path.join(root, 'orca.log'),
      FAKE_CLI_LOG: path.join(root, 'openspec.log'),
    },
  };
}

function hostFor(
  h: Harness,
  overrides: Record<string, unknown> = {},
  settings: Record<string, string> = { openspecPath: h.fakeOpenspec },
) {
  const row = workspaceRow(h.repo, { id: h.workspaceId });
  return mockHost({
    settings,
    results: {
      'workspace.readContext': workspaceContext(h.workspaceId, h.repo),
      'workspace.list': { workspaces: [row], truncated: false },
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true },
      'terminal.create': { terminalId: 'terminal-init' },
      'editor.open': { opened: true },
      'terminal.focus': { focused: true },
      'terminal.sendText': { accepted: true },
      'notifications.show': { delivered: true },
      ...overrides,
    },
  });
}

async function readLog(file: string): Promise<Array<Record<string, unknown>>> {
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

test('project.get reports compatibility, changes, stage and no-number status bar', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const result = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in result));
      if ('error' in result) return;
      assert.equal(result.workspaceId, h.workspaceId);
      assert.equal(result.locale, 'en');
      assert.equal(result.compatibility.workspace?.kind, 'local');
      assert.equal(result.compatibility.openspec.status, 'ok');
      assert.equal(result.compatibility.openspec.version, '2.5.0');
      assert.equal(result.compatibility.blocker, null);
      assert.equal(result.compatibility.templates.ok, true);
      assert.equal(result.compatibility.actions.review, true);
      const change = result.changes.find((item) => item.name === 'demo');
      assert.ok(change);
      if (change) {
        assert.equal(change.stage, 'to_review');
        assert.equal(change.action, 'review');
        assert.deepEqual(change.progress, { completed: 0, total: 1 });
      }
      assert.ok(result.capabilities.some((item) => item.name === 'demo'));
      const barCalls = host.callsOf('statusBar.update');
      const last = barCalls[barCalls.length - 1] as { visible?: boolean; text?: string };
      assert.ok(last);
      assert.equal(last.visible, false);
      assert.doesNotMatch(last.text ?? '', /\d/);
      const cliLog = await readLog(h.env.FAKE_CLI_LOG);
      const commands = cliLog.map((entry) => (entry.args as string[])[0]);
      assert.ok(commands.includes('templates'));
      assert.ok(commands.includes('list'));
      assert.ok(commands.includes('status'));
      assert.ok(commands.includes('validate'));
      assert.ok(commands.includes('instructions'));
      assert.deepEqual(host.refusals, []);
    } finally {
      await worker.deactivate();
    }
  });
});

test('settings: automatic detection uses PATH when no openspecPath is configured', async (t) => {
  const h = await setup(t, { change: 'demo' });
  const previousPath = process.env.PATH ?? '';
  await withEnv(
    { ...h.env, PATH: `${h.bin}${path.delimiter}${previousPath}` },
    async () => {
      const host = hostFor(h, {}, {});
      const worker = await mountWorker(workerModule, { host });
      try {
        const result = await worker.request('project.get', { workspaceId: h.workspaceId });
        assert.ok(!('error' in result));
        if ('error' in result) return;
        assert.equal(result.compatibility.openspec.executablePath, h.fakeOpenspec);
        assert.equal(result.compatibility.openspec.status, 'ok');
      } finally {
        await worker.deactivate();
      }
    },
  );
});

test('remote, WSL and non-Git workspaces expose no actions and run no OpenSpec command', async (t) => {
  for (const mode of ['remote', 'wsl', 'nogit'] as const) {
    const h = await setup(t, { change: 'demo', git: mode !== 'nogit' });
    const row = workspaceRow(h.repo, {
      id: h.workspaceId,
      hostId: mode === 'remote' ? 'ssh:server' : 'local',
      kind: mode === 'wsl' ? 'folder' : 'worktree',
    });
    if (mode === 'wsl') row.path = `\\\\wsl$\\Ubuntu${h.repo}`;
    await withEnv(h.env, async () => {
      const host = hostFor(h, {
        'workspace.list': { workspaces: [row], truncated: false },
      });
      const worker = await mountWorker(workerModule, { host });
      try {
        const result = await worker.request('project.get', { workspaceId: h.workspaceId });
        assert.ok(!('error' in result));
        if ('error' in result) return;
        assert.equal(result.compatibility.actions.createChange, false);
        assert.deepEqual(result.changes, []);
        if (mode === 'remote') {
          assert.equal(result.compatibility.workspaceReason, 'remote_workspace');
          assert.equal(result.compatibility.blocker, 'remote_workspace');
        } else if (mode === 'wsl') {
          assert.equal(result.compatibility.workspaceReason, 'wsl_workspace');
        } else {
          assert.equal(result.compatibility.git.ok, false);
          assert.equal(result.compatibility.blocker, 'not_git_repository');
        }
        assert.deepEqual(await readLog(h.env.FAKE_CLI_LOG), []);
      } finally {
        await worker.deactivate();
      }
    });
  }
});

test('project without openspec/ offers init and reacts when openspec/ is created', async (t) => {
  const h = await setup(t, { openspecDir: false });
  await withEnv(h.env, async () => {
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const before = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in before));
      if ('error' in before) return;
      assert.equal(before.compatibility.hasOpenSpecDir, false);
      assert.equal(before.compatibility.blocker, 'no_openspec');
      assert.equal(before.compatibility.actions.createChange, false);
      const init = await worker.request('project.init', { workspaceId: h.workspaceId });
      assert.ok(!('error' in init));
      if ('error' in init) return;
      assert.equal(init.terminalId, 'terminal-init');
      const createCall = host.callsOf('terminal.create')[0] as {
        workspaceId: string;
        command: string;
      };
      assert.equal(createCall.workspaceId, h.workspaceId);
      assert.match(
        createCall.command,
        new RegExp(h.fakeOpenspec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      );
      assert.match(createCall.command, / init$/);

      await mkdir(path.join(h.repo, 'openspec', 'changes'), { recursive: true });
      await writeBaseSpec(h.repo, 'demo');
      await writeChange(h.repo, 'demo');
      await waitFor(
        async () => {
          const current = await worker.request('project.get', { workspaceId: h.workspaceId });
          return (
            !('error' in current) &&
            current.compatibility.hasOpenSpecDir &&
            current.changes.some((item) => item.name === 'demo')
          );
        },
        { timeoutMs: 5_000 },
      );
      const after = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in after));
      if ('error' in after) return;
      assert.equal(after.compatibility.blocker, null);
      assert.equal(after.compatibility.actions.createChange, true);
    } finally {
      await worker.deactivate();
    }
  });
});

test('watcher updates progress when tasks are checked and stage when a file is removed', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const initial = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in initial));
      const before = await readLog(h.env.FAKE_CLI_LOG);
      const changeDir = path.join(h.repo, 'openspec', 'changes', 'demo');
      await writeFile(
        path.join(changeDir, 'tasks.md'),
        '# Tasks\n\n## 1. Work\n\n- [x] 1.1 Do the work.\n',
        'utf8',
      );
      await waitFor(
        async () => {
          const current = await worker.request('project.get', { workspaceId: h.workspaceId });
          if ('error' in current) return false;
          const change = current.changes.find((item) => item.name === 'demo');
          return change !== undefined && change.progress.completed === 1;
        },
        { timeoutMs: 5_000 },
      );
      const afterCheck = await readLog(h.env.FAKE_CLI_LOG);
      assert.ok(afterCheck.length > before.length);
      assert.ok(worker.posts.some((post) => post.event === 'project.changed'));

      await rm(path.join(changeDir, 'design.md'));
      await waitFor(
        async () => {
          const current = await worker.request('project.get', { workspaceId: h.workspaceId });
          if ('error' in current) return false;
          const change = current.changes.find((item) => item.name === 'demo');
          return change !== undefined && change.stage === 'drafting';
        },
        { timeoutMs: 5_000 },
      );
    } finally {
      await worker.deactivate();
    }
  });
});

test('deleting a change removes it without reporting OpenSpec as broken', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await writeChange(h.repo, 'gone', { skipSpecs: true });
  await withEnv(h.env, async () => {
    const worker = await mountWorker(workerModule, { host: hostFor(h) });
    try {
      const initial = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in initial));
      assert.equal(initial.changes.length, 2);
      await rm(path.join(h.repo, 'openspec', 'changes', 'gone'), { recursive: true });
      await waitFor(
        async () => {
          const current = await worker.request('project.get', { workspaceId: h.workspaceId });
          if ('error' in current) return false;
          assert.equal(current.compatibility.blocker, null);
          return current.changes.length === 1 && current.changes[0]?.name === 'demo';
        },
        { timeoutMs: 5_000 },
      );
    } finally {
      await worker.deactivate();
    }
  });
});

test('workspace switching replaces changes and stale requests conflict', async (t) => {
  const h = await setup(t, { change: 'demo' });
  const root2 = await makeTempDir('orca-openspec-egm-proj2-');
  t.after(() => removeDir(root2));
  const repo2 = path.join(root2, 'repo2');
  await initGitRepo(repo2);
  await mkdir(path.join(repo2, 'openspec', 'changes'), { recursive: true });
  await writeBaseSpec(repo2, 'other');
  await writeChange(repo2, 'other', {
    specs: {
      other: `# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: Other\nThe system SHALL work.\n`,
    },
  });
  const ws2 = 'identity:wt2:local:repo2';
  await withEnv(h.env, async () => {
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const first = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in first));
      if (!('error' in first)) {
        assert.ok(first.changes.some((item) => item.name === 'demo'));
      }
      host.respond('workspace.list', {
        workspaces: [
          workspaceRow(h.repo, { id: h.workspaceId }),
          workspaceRow(repo2, { id: ws2 }),
        ],
        truncated: false,
      });
      await worker.emit('workspace.changed', {
        context: workspaceContext(ws2, repo2),
      });
      const second = await worker.request('project.get', { workspaceId: ws2 });
      assert.ok(!('error' in second));
      if (!('error' in second)) {
        assert.equal(second.workspaceId, ws2);
        assert.deepEqual(second.changes.map((item) => item.name), ['other']);
        assert.ok(!second.changes.some((item) => item.name === 'demo'));
      }
      const stale = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok('error' in stale);
      if ('error' in stale) {
        assert.equal(stale.error.code, 'conflict');
        assert.equal(stale.error.reason, 'workspace_changed');
      }
    } finally {
      await worker.deactivate();
    }
  });
});

test('guards stop OpenSpec commands when config changes after the first check', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const before = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in before));
      if (!('error' in before)) {
        assert.equal(before.compatibility.actions.createChange, true);
      }
      const logBefore = (await readLog(h.env.FAKE_CLI_LOG)).length;
      await writeFile(
        path.join(h.repo, 'openspec', 'config.yaml'),
        'schema: spec-driven\npresets:\n  - remote\n',
        'utf8',
      );
      await waitFor(
        async () => {
          const current = await worker.request('project.get', { workspaceId: h.workspaceId });
          return !('error' in current) && current.compatibility.guards.ok === false;
        },
        { timeoutMs: 5_000 },
      );
      const after = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in after));
      if ('error' in after) return;
      assert.equal(after.compatibility.blocker, 'unsupported_presets');
      assert.equal(after.compatibility.guards.file, 'openspec/config.yaml');
      assert.equal(after.compatibility.guards.line, 2);
      assert.equal(after.compatibility.actions.createChange, false);
      const logAfter = (await readLog(h.env.FAKE_CLI_LOG)).length;
      assert.equal(logAfter, logBefore);
    } finally {
      await worker.deactivate();
    }
  });
});

test('schema override and incompatible list field disable all actions', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    await writeFakeOpenSpecConfig(h.repo, { templatesSource: 'project' });
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const result = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in result));
      if ('error' in result) return;
      assert.equal(result.compatibility.templates.ok, false);
      assert.equal(result.compatibility.templates.reason, 'template_not_package');
      assert.equal(result.compatibility.blocker, 'template_not_package');
      assert.equal(result.compatibility.actions.review, false);
      assert.equal(result.compatibility.actions.draft, false);
    } finally {
      await worker.deactivate();
    }
  });

  const h2 = await setup(t, { change: 'demo' });
  await withEnv(h2.env, async () => {
    await writeFakeOpenSpecConfig(h2.repo, { listOverride: { changes: [] } });
    const host = hostFor(h2);
    const worker = await mountWorker(workerModule, { host });
    try {
      const result = await worker.request('project.get', { workspaceId: h2.workspaceId });
      assert.ok(!('error' in result));
      if ('error' in result) return;
      assert.equal(result.compatibility.openspec.status, 'incompatible');
      assert.equal(result.compatibility.openspec.command, 'list');
      assert.equal(result.compatibility.openspec.field, 'root');
      assert.equal(result.compatibility.actions.createChange, false);
    } finally {
      await worker.deactivate();
    }
  });
});

test('OpenSpec 3.x works with a warning and 1.x is rejected', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    await writeFakeOpenSpecConfig(h.repo, { version: '3.0.0' });
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const result = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in result));
      if ('error' in result) return;
      assert.equal(result.compatibility.openspec.status, 'untested');
      assert.equal(result.compatibility.openspec.version, '3.0.0');
      assert.equal(result.compatibility.actions.createChange, true);
    } finally {
      await worker.deactivate();
    }
  });
  const h1 = await setup(t, { change: 'demo' });
  await withEnv(h1.env, async () => {
    await writeFakeOpenSpecConfig(h1.repo, { version: '1.6.0' });
    const host = hostFor(h1);
    const worker = await mountWorker(workerModule, { host });
    try {
      const result = await worker.request('project.get', { workspaceId: h1.workspaceId });
      assert.ok(!('error' in result));
      if ('error' in result) return;
      assert.equal(result.compatibility.openspec.reason, 'openspec_too_old');
      assert.equal(result.compatibility.openspec.version, '1.6.0');
      assert.equal(result.compatibility.actions.createChange, false);
    } finally {
      await worker.deactivate();
    }
  });
});

test('change.get includes automatic blocker checks and plan files', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    await writeChange(h.repo, 'demo', {
      specs: {
        demo: `# Spec Delta\n\n## MODIFIED Requirements\n\n### Requirement: Missing\nThe system SHALL do it.\n`,
      },
    });
    await writeFakeOpenSpecConfig(h.repo, {
      validateIssues: [{ level: 'WARNING', message: 'A warning', path: 'design.md' }],
    });
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const result = await worker.request('change.get', {
        workspaceId: h.workspaceId,
        change: 'demo',
      });
      assert.ok(!('error' in result));
      if ('error' in result) return;
      assert.equal(result.change, 'demo');
      assert.ok(result.files.some((file) => file.relativePath === 'proposal.md'));
      assert.ok(result.files.every((file) => file.path.startsWith('openspec/changes/demo/')));
      assert.ok(result.findings.length >= 2);
      const blocker = result.findings.find((item) => item.finding.severity === 'blocker');
      assert.ok(blocker);
      if (blocker) {
        assert.equal(blocker.finding.source, 'check');
        assert.equal(blocker.finding.verified, true);
        assert.equal(blocker.autoAccepted, true);
        assert.equal(blocker.dismissable, false);
        assert.equal(blocker.status, 'accepted');
      }
      const warning = result.findings.find((item) => item.finding.severity === 'major');
      assert.ok(warning);
      assert.equal(result.convergence.cleanRounds, 0);
      assert.equal(result.reusesDrafter, false);
      assert.equal(result.approval, null);
      assert.deepEqual(result.changedFiles, { sinceApproval: null, sinceLastRound: null });
    } finally {
      await worker.deactivate();
    }
  });
});

test('file.open accepts only paths inside the workspace and terminal.focus works', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const ok = await worker.request('file.open', {
        workspaceId: h.workspaceId,
        path: 'openspec/changes/demo/proposal.md',
      });
      assert.deepEqual(ok, { ok: true });
      const call = host.callsOf('editor.open')[0] as { workspaceId: string; path: string };
      assert.equal(call.workspaceId, h.workspaceId);
      assert.equal(call.path, 'openspec/changes/demo/proposal.md');

      const absolute = await worker.request('file.open', {
        workspaceId: h.workspaceId,
        path: path.join(h.repo, 'openspec', 'changes', 'demo', 'proposal.md'),
      });
      assert.deepEqual(absolute, { ok: true });

      const outside = await worker.request('file.open', {
        workspaceId: h.workspaceId,
        path: '../outside.txt',
      });
      assert.ok('error' in outside);
      if ('error' in outside) {
        assert.equal(outside.error.code, 'invalid_params');
        assert.equal(outside.error.reason, 'path_outside_workspace');
      }
      assert.equal(host.callsOf('editor.open').length, 2);

      const focus = await worker.request('terminal.focus', {
        workspaceId: h.workspaceId,
        terminalId: 'terminal-1',
      });
      assert.deepEqual(focus, { ok: true });
      assert.equal(
        (host.callsOf('terminal.focus')[0] as { terminalId: string }).terminalId,
        'terminal-1',
      );
    } finally {
      await worker.deactivate();
    }
  });
});

test('status bar counts changes waiting for a decision and follows the stored locale', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    const changeDir = path.join(h.repo, 'openspec', 'changes', 'demo');
    const plan = computePlan(changeDir);
    const store = await Store.open(h.repo);
    const quote = 'Demo decision.';
    const key = reviewerFindingKey('design.md', quote);
    const reviewer = 'critique:design_critic';
    await store.writeRound('demo', {
      version: 1,
      id: 'r1',
      mode: 'full',
      planHash: plan.planHash,
      fileHashes: plan.fileHashes,
      status: 'finished',
      startedAt: '2026-12-29T10:00:00.000Z',
      finishedAt: '2026-12-29T10:01:00.000Z',
      reviewers: [
        {
          stage: 'critique',
          name: 'design_critic',
          cli: 'claude',
          model: 'sonnet',
          effort: '',
          status: 'finished',
          error: null,
          usage: null,
          summary: 'ok',
        },
      ],
      findings: [
        {
          key,
          source: 'reviewer',
          severity: 'major',
          file: 'design.md',
          quote,
          verified: true,
          reports: [{ reviewer, problem: 'problem', suggestion: 'suggestion' }],
        },
      ],
    });
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      await waitFor(async () => {
        const current = await worker.request('project.get', { workspaceId: h.workspaceId });
        if ('error' in current) return false;
        const change = current.changes.find((item) => item.name === 'demo');
        return change !== undefined && change.stage === 'to_decide';
      }, { timeoutMs: 5_000 });
      let bar = host.callsOf('statusBar.update').at(-1) as {
        visible?: boolean;
        text?: string;
      };
      assert.equal(bar.visible, true);
      assert.equal(bar.text, '1 pending');

      const set = await worker.request('locale.set', {
        workspaceId: h.workspaceId,
        locale: 'es-ES',
      });
      assert.deepEqual(set, { ok: true, locale: 'es' });
      bar = host.callsOf('statusBar.update').at(-1) as { visible?: boolean; text?: string };
      assert.equal(bar.text, '1 pendiente');

      await store.writeDecisions('demo', {
        version: 1,
        decisions: {
          [key]: {
            decision: 'accepted',
            reason: '',
            severity: 'major',
            reviewers: [reviewer],
            planHash: plan.planHash,
            roundId: 'r1',
            at: '2026-12-29T10:02:00.000Z',
          },
        },
      });
      await writeFile(
        path.join(changeDir, 'tasks.md'),
        '# Tasks\n\n## 1. Work\n\n- [ ] 1.1 Do the work.\n',
        'utf8',
      );
      await waitFor(
        async () => {
          const current = await worker.request('project.get', { workspaceId: h.workspaceId });
          if ('error' in current) return false;
          const change = current.changes.find((item) => item.name === 'demo');
          return change !== undefined && change.stage === 'to_fix';
        },
        { timeoutMs: 5_000 },
      );
      bar = host.callsOf('statusBar.update').at(-1) as { visible?: boolean; text?: string };
      assert.equal(bar.visible, false);
      assert.doesNotMatch(bar.text ?? '', /\d/);
    } finally {
      await worker.deactivate();
    }
  });
});

test('status bar and notification texts default to English and switch to Spanish', () => {
  const englishZero = statusBarPresentation(0, 'en');
  assert.equal(englishZero.visible, false);
  assert.doesNotMatch(englishZero.text, /\d/);
  assert.equal(statusBarPresentation(2, 'en').text, '2 pending');
  assert.equal(statusBarPresentation(1, 'es').text, '1 pendiente');
  assert.equal(statusBarPresentation(2, 'es').text, '2 pendientes');
  assert.equal(statusBarPresentation(0, 'es').visible, false);
  const roundEn = notificationText({ type: 'round', change: 'add-login', findings: 2 }, 'en');
  assert.equal(roundEn.title, 'Review finished: add-login');
  assert.match(roundEn.body, /2 findings/);
  const roundEs = notificationText({ type: 'round', change: 'add-login', findings: 2 }, 'es');
  assert.equal(roundEs.title, 'Revisión terminada: add-login');
  assert.match(roundEs.body, /2 hallazgos/);
  const driftEs = notificationText({ type: 'drift', target: 'demo', differences: 0 }, 'es');
  assert.equal(driftEs.body, 'Sin diferencias');
  const allFailed = notificationText(
    { type: 'drift', target: 'demo', differences: 0, failed: 1 },
    'es',
  );
  assert.equal(allFailed.body, '1 capacidad sin comparar');
  const partlyFailed = notificationText(
    { type: 'drift', target: 'a, b, c', differences: 1, failed: 2 },
    'en',
  );
  assert.equal(partlyFailed.body, '1 difference · 2 capabilities not compared');
  const incomplete = notificationText(
    { type: 'round', change: 'demo', findings: 0, complete: false },
    'es',
  );
  assert.equal(incomplete.title, 'Revisión incompleta: demo');
});

test('watcher groups rapid edits into one refresh and keeps at most four CLIs at once', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    await writeFakeOpenSpecConfig(h.repo, { trace: true, delayMs: 60 });
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const initial = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in initial));
      await writeFile(h.env.FAKE_CLI_LOG, '', 'utf8');
      const changeDir = path.join(h.repo, 'openspec', 'changes', 'demo');
      for (let index = 0; index < 3; index += 1) {
        await writeFile(
          path.join(changeDir, 'tasks.md'),
          index === 2
            ? '# Tasks\n\n## 1. Work\n\n- [x] 1.1 Do the work.\n'
            : `# Tasks\n\n## 1. Work\n\n- [ ] 1.1 Do the work.\n\n<!-- ${index} -->\n`,
          'utf8',
        );
        await sleep(20);
      }
      await waitFor(
        async () => {
          const current = await worker.request('project.get', { workspaceId: h.workspaceId });
          if ('error' in current) return false;
          const change = current.changes.find((item) => item.name === 'demo');
          return change !== undefined && change.progress.completed === 1;
        },
        { timeoutMs: 5_000 },
      );
      await sleep(450);
      const entries = await readLog(h.env.FAKE_CLI_LOG);
      const starts = entries.filter((entry) => entry.phase === 'start');
      const statusStarts = starts.filter((entry) => (entry.args as string[])[0] === 'status');
      assert.equal(statusStarts.length, 1, 'three edits inside 300 ms grouped into one refresh');
      assert.equal(starts.length, 3);
    } finally {
      await worker.deactivate();
    }
  });
});

test('OpenSpec commands never exceed four concurrent processes', async (t) => {
  const h = await setup(t, {});
  for (let index = 0; index < 5; index += 1) {
    await writeChange(h.repo, `change-${index}`, {
      specs: {
        [`cap-${index}`]: `# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: Cap ${index}\nThe system SHALL work.\n`,
      },
      proposal: `# Proposal\n\n## Why\n\nDemo.\n\n## What Changes\n\n- Demo.\n\n## Capabilities\n\n### New Capabilities\n\n- \`cap-${index}\`: demo.\n\n### Modified Capabilities\n\nNone.\n`,
    });
  }
  await withEnv(h.env, async () => {
    await writeFakeOpenSpecConfig(h.repo, { trace: true, delayMs: 50 });
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const result = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in result));
      if ('error' in result) return;
      assert.equal(result.changes.length, 5);
      const entries = await readLog(h.env.FAKE_CLI_LOG);
      const starts = entries.filter((entry) => entry.phase === 'start');
      const ends = entries.filter((entry) => entry.phase === 'end');
      let maxConcurrent = 0;
      for (const start of starts) {
        const startTime = Number(start.time);
        const pid = start.pid;
        const end = ends.find((entry) => entry.pid === pid && Number(entry.time) >= startTime);
        const endTime = end ? Number(end.time) : Number.POSITIVE_INFINITY;
        let active = 0;
        for (const other of starts) {
          const otherStart = Number(other.time);
          const otherEndRecord = ends.find(
            (entry) => entry.pid === other.pid && Number(entry.time) >= otherStart,
          );
          const otherEnd = otherEndRecord ? Number(otherEndRecord.time) : Number.POSITIVE_INFINITY;
          if (otherStart <= startTime && otherEnd > startTime) active += 1;
        }
        if (active > maxConcurrent) maxConcurrent = active;
      }
      assert.ok(maxConcurrent >= 2, `expected parallel commands, got ${maxConcurrent}`);
      assert.ok(maxConcurrent <= 4, `expected at most 4 CLIs, got ${maxConcurrent}`);
    } finally {
      await worker.deactivate();
    }
  });
});

test('change.create rechecks guards before running templates or launching', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const ready = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in ready));
      const logBefore = (await readLog(h.env.FAKE_CLI_LOG)).length;
      await writeFile(
        path.join(h.repo, 'openspec', 'config.yaml'),
        'schema: spec-driven\npresets:\n  - remote\n',
        'utf8',
      );
      const created = await worker.request('change.create', {
        workspaceId: h.workspaceId,
        name: 'blocked-create',
        description: 'Should not launch.',
      });
      assert.ok('error' in created);
      if ('error' in created) {
        assert.equal(created.error.reason, 'unsupported_presets');
      }
      assert.equal((await readLog(h.env.FAKE_CLI_LOG)).length, logBefore);
      assert.deepEqual(await readLog(h.env.FAKE_ORCA_LOG), []);
    } finally {
      await worker.deactivate();
    }
  });
});

test('worker routes change.create and change.draft, reports failed prompts and reusesDrafter', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const loaded = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in loaded));
      const created = await worker.request('change.create', {
        workspaceId: h.workspaceId,
        name: 'fresh-change',
        description: 'Fresh change.',
      });
      assert.ok(!('error' in created));
      if ('error' in created) return;
      assert.equal(created.terminalId, 'terminal-1');
      const draftConflict = await worker.request('change.draft', {
        workspaceId: h.workspaceId,
        change: 'fresh-change',
      });
      assert.deepEqual(draftConflict, {
        error: { code: 'invalid_params', reason: 'change_not_found' },
      });

      await writeChange(h.repo, 'reuse-change', {
        proposal: `# Proposal\n\n## Why\n\nReuse.\n\n## What Changes\n\n- Reuse.\n\n## Capabilities\n\n### New Capabilities\n\n- \`demo\`: reuse.\n\n### Modified Capabilities\n\nNone.\n`,
        specs: { demo: `# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: Reuse\nThe system SHALL reuse.\n` },
      });
      const store = await Store.open(h.repo);
      const old = '2026-01-01T00:00:00.000Z';
      await store.writeSession('reuse-change', {
        version: 1,
        drafter: {
          terminalId: 'terminal-7',
          agent: 'claude',
          model: '',
          effort: '',
          startedAt: old,
          sentAt: old,
        },
        jobs: [],
      });
      host.respond('agents.list', {
        agents: [
          {
            terminalId: 'terminal-7',
            title: 'Claude',
            agent: 'claude',
            state: 'done',
            stateStartedAt: Date.parse(old),
          },
        ],
      });
      const detail = await worker.request('change.get', {
        workspaceId: h.workspaceId,
        change: 'reuse-change',
      });
      assert.ok(!('error' in detail));
      if ('error' in detail) return;
      assert.equal(detail.reusesDrafter, true);
      const draft = await worker.request('change.draft', {
        workspaceId: h.workspaceId,
        change: 'reuse-change',
      });
      assert.deepEqual(draft, { terminalId: 'terminal-7' });
      const sendCall = host.callsOf('terminal.sendText')[0] as {
        terminalId: string;
        text: string;
        enter?: boolean;
      };
      assert.equal(sendCall.terminalId, 'terminal-7');
      assert.equal(sendCall.enter, true);
      assert.ok(!sendCall.text.includes('\n'));

      await worker.request('profiles.set', {
        workspaceId: h.workspaceId,
        phase: 'fix',
        profile: { agent: 'claude', model: 'opus', effort: '' },
      });
      const detailOtherProfile = await worker.request('change.get', {
        workspaceId: h.workspaceId,
        change: 'reuse-change',
      });
      assert.ok(!('error' in detailOtherProfile));
      if (!('error' in detailOtherProfile)) {
        assert.equal(detailOtherProfile.reusesDrafter, false);
      }

      const failed = await worker.request('change.create', {
        workspaceId: h.workspaceId,
        name: 'failed-change',
        description: 'Fails later.',
      });
      assert.ok(!('error' in failed));
      if ('error' in failed) return;
      await writeChange(h.repo, 'failed-change', {
        proposal: `# Proposal\n\n## Why\n\nFailed.\n\n## What Changes\n\n- Failed.\n\n## Capabilities\n\n### New Capabilities\n\n- \`demo\`: failed.\n\n### Modified Capabilities\n\nNone.\n`,
        specs: { demo: `# Spec Delta\n\n## ADDED Requirements\n\n### Requirement: Failed\nThe system SHALL fail.\n` },
      });
      const beforeEvent = await worker.request('change.get', {
        workspaceId: h.workspaceId,
        change: 'failed-change',
      });
      assert.ok(!('error' in beforeEvent));
      const now = Date.now();
      host.respond('agents.list', {
        agents: [
          {
            terminalId: failed.terminalId,
            title: 'Claude',
            agent: 'claude',
            state: 'done',
            stateStartedAt: now,
          },
        ],
      });
      await worker.emit('agent.status.changed', {
        workspaceId: null,
        workspaceListId: h.workspaceId,
        paneKey: 'pane-1',
        terminalId: failed.terminalId,
        state: 'done',
        receivedAt: now,
        mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
      });
      assert.ok(
        worker.posts.some(
          (post) =>
            post.event === 'project.changed' &&
            typeof post.payload === 'object' &&
            post.payload !== null &&
            Array.isArray((post.payload as { changes?: unknown }).changes) &&
            ((post.payload as { changes: string[] }).changes ?? []).includes('failed-change'),
        ),
      );
      const afterFailure = await worker.request('change.get', {
        workspaceId: h.workspaceId,
        change: 'failed-change',
      });
      assert.ok(!('error' in afterFailure));
      if (!('error' in afterFailure)) {
        assert.equal(afterFailure.failures.length, 1);
        assert.equal(afterFailure.failures[0]?.terminalId, failed.terminalId);
        assert.equal(afterFailure.failures[0]?.outcome, 'failure');
      }

      // A later job replaces the failed one, so its warning must go away.
      const session = (await store.readSession('failed-change')).value;
      assert.ok(session);
      session.jobs.push({
        phase: 'draft',
        agent: 'claude',
        model: '',
        effort: '',
        at: new Date(now + 1000).toISOString(),
      });
      await store.writeSession('failed-change', session);
      await waitFor(async () => {
        const later = await worker.request('change.get', {
          workspaceId: h.workspaceId,
          change: 'failed-change',
        });
        return !('error' in later) && later.failures.length === 0;
      });
    } finally {
      await worker.deactivate();
    }
  });
});

test('worker models.get and profiles.set use saved profiles across requests', async (t) => {
  const h = await setup(t, { change: 'demo' });
  await withEnv(h.env, async () => {
    const host = hostFor(h);
    const worker = await mountWorker(workerModule, { host });
    try {
      const loaded = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in loaded));
      const models = await worker.request('models.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in models));
      if (!('error' in models)) {
        assert.equal(models.status, 'available');
        assert.deepEqual(models.agents.map((agent) => agent.id), ['claude', 'codex']);
      }
      const set = await worker.request('profiles.set', {
        workspaceId: h.workspaceId,
        phase: 'draft',
        profile: { agent: 'codex', model: 'gpt-6-luna', effort: 'high' },
      });
      assert.deepEqual(set, { ok: true });
      const afterSet = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in afterSet));
      if (!('error' in afterSet)) {
        assert.deepEqual(afterSet.profiles.resolved.fix, {
          agent: 'codex',
          model: 'gpt-6-luna',
          effort: 'high',
        });
      }
      await worker.request('profiles.set', {
        workspaceId: h.workspaceId,
        phase: 'draft',
        profile: null,
      });
      const afterClear = await worker.request('project.get', { workspaceId: h.workspaceId });
      assert.ok(!('error' in afterClear));
      if (!('error' in afterClear)) {
        assert.deepEqual(afterClear.profiles.saved, {});
      }
    } finally {
      await worker.deactivate();
    }
  });
});

test('Windows platform reports unsupported_platform and runs nothing', async (t) => {
  const h = await setup(t, { change: 'demo' });
  const calls: Array<{ method: string; params: unknown }> = [];
  const storage = new Map<string, unknown>();
  const row = workspaceRow(h.repo, { id: h.workspaceId });
  const bridge: HostBridge = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'workspace.readContext') return workspaceContext(h.workspaceId, h.repo);
      if (method === 'workspace.list') return { workspaces: [row], truncated: false };
      if (method === 'agents.list') return { agents: [] };
      if (method === 'statusBar.update') return { ok: true };
      if (method === 'notifications.show') return { delivered: true };
      throw new Error(`unexpected ${method}`);
    },
    async storageGet(key) {
      return storage.has(key) ? storage.get(key) : null;
    },
    async storageSet(key, value) {
      storage.set(key, value);
    },
    onStorageChange() {
      return () => undefined;
    },
    async settingsGet() {
      return { openspecPath: h.fakeOpenspec };
    },
    onSettingsChange() {
      return () => undefined;
    },
    log() {},
  };
  const sessions = new SessionsService({ bridge });
  await sessions.load();
  const project = new ProjectService({ bridge, sessions, platform: 'win32' });
  try {
    await project.start();
    const result = await project.projectGet({ workspaceId: h.workspaceId });
    assert.ok(!('error' in result));
    if (!('error' in result)) {
      assert.equal(result.compatibility.workspaceReason, 'unsupported_platform');
      assert.equal(result.compatibility.blocker, 'unsupported_platform');
      assert.equal(result.compatibility.actions.createChange, false);
      assert.deepEqual(result.changes, []);
    }
    assert.deepEqual(await readLog(h.env.FAKE_CLI_LOG), []);
    assert.ok(!calls.some((call) => call.method === 'terminal.create'));

    await project.notify({ type: 'round', change: 'demo', findings: 1 });
    let note = calls.filter((call) => call.method === 'notifications.show').at(-1);
    assert.equal((note?.params as { title?: string }).title, 'Review finished: demo');
    await project.setLocale({ locale: 'es-ES' });
    await project.notify({ type: 'round', change: 'demo', findings: 1 });
    note = calls.filter((call) => call.method === 'notifications.show').at(-1);
    assert.equal((note?.params as { title?: string }).title, 'Revisión terminada: demo');
  } finally {
    await project.dispose();
  }
});

test('notifications helper calls notifications.show in the panel locale', async () => {
  const calls: Array<{ title: string; body: string }> = [];
  const ok = await notifyEvent(
    {
      async notify(title, body) {
        calls.push({ title, body });
        return true;
      },
    },
    'es',
    { type: 'round', change: 'demo', findings: 1 },
  );
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.title, 'Revisión terminada: demo');
  assert.equal(calls[0]?.body, '1 hallazgo por decidir');
});

