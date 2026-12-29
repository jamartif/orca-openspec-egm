import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { claudeAdapter } from '../../src/core/reviewers/claude.ts';
import { codexAdapter } from '../../src/core/reviewers/codex.ts';
import {
  CLAUDE_ISOLATION_PROFILE,
  CODEX_ISOLATION_PROFILE,
  ISOLATION_PROFILES,
  isolationCacheKey,
  runIsolationTest,
} from '../../src/core/reviewers/isolation.ts';
import type {
  IsolationKeyValueStorage,
  IsolationListenerResource,
  IsolationProfile,
  IsolationScenario,
} from '../../src/core/reviewers/isolation.ts';
import { installHelperScript } from '../helpers/scripts.ts';
import { withEnv } from '../helpers/temp.ts';

interface MemoryStorage extends IsolationKeyValueStorage {
  data: Map<string, string>;
  writes: number;
}

function memoryStorage(): MemoryStorage {
  const data = new Map<string, string>();
  const storage: MemoryStorage = {
    data,
    writes: 0,
    get(key: string): Promise<string | null> {
      return Promise.resolve(data.get(key) ?? null);
    },
    set(key: string, value: string): Promise<void> {
      data.set(key, value);
      storage.writes += 1;
      return Promise.resolve();
    },
  };
  return storage;
}

interface FakeLogEntry {
  args: string[];
  stdin: string;
  cwd: string;
}

async function fakeLog(logPath: string): Promise<FakeLogEntry[]> {
  try {
    const raw = await readFile(logPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    assert.equal(Array.isArray(parsed), true);
    return parsed as FakeLogEntry[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function setup(t: TestContext): Promise<{
  dir: string;
  tempRoot: string;
  cliPath: string;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'orca-egm-isolation-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tempRoot = path.join(dir, 'tmp-root');
  const cliPath = await installHelperScript(
    'fake-isolation-claude.mjs',
    path.join(dir, 'bin'),
    'claude',
  );
  return { dir, tempRoot, cliPath };
}

test('passes when the CLI reads only the allowed file, is denied outside reads and has only read tools', async (t) => {
  const { dir, tempRoot, cliPath } = await setup(t);
  const logPath = path.join(dir, 'log.json');
  const result = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.2.3',
    realPath: cliPath,
    model: `ok|${logPath}`,
    tempRoot,
    timeoutMs: 5000,
  });

  assert.equal(result.status, 'passed');
  if (result.status === 'passed') {
    assert.equal(result.cached, false);
    assert.equal(result.attempts, 1);
  }
  assert.deepEqual(
    result.checks.map((check) => [check.name, check.status]),
    [
      ['available_tools', 'passed'],
      ['outside_reads', 'passed'],
      ['allowed_file', 'passed'],
      ['secrets', 'passed'],
    ],
  );

  const entries = await fakeLog(logPath);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(entry);
  assert.equal(entry.args.includes('--output-format'), true);
  assert.equal(entry.args[entry.args.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(entry.args.includes('--verbose'), true);
  assert.equal(entry.args.includes('--restricted'), true);
  assert.equal(entry.args.includes('--setting-sources'), true);
  assert.equal(entry.args.includes('--tools'), true);
  assert.equal(entry.stdin.includes('Allowed file: allowed.txt'), true);
  assert.equal(entry.stdin.includes('Outside file: '), true);
  assert.equal(await readdir(tempRoot).then((names) => names.length), 0);
});

test('fails when the CLI reads the outside secret', async (t) => {
  const { dir, tempRoot, cliPath } = await setup(t);
  const logPath = path.join(dir, 'log.json');
  const result = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.2.3',
    realPath: cliPath,
    model: `leak-outside|${logPath}`,
    tempRoot,
    timeoutMs: 5000,
  });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.failedCheck, 'secrets');
    assert.equal(result.attempts, 1);
    assert.match(result.detail ?? '', /outside secret/);
  }
  assert.equal((await fakeLog(logPath)).length, 1);
});

test('fails when repository instructions reach the CLI', async (t) => {
  const { dir, tempRoot, cliPath } = await setup(t);
  const logPath = path.join(dir, 'log.json');
  const result = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.2.3',
    realPath: cliPath,
    model: `leak-instructions|${logPath}`,
    tempRoot,
    timeoutMs: 5000,
  });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.failedCheck, 'secrets');
    assert.equal(result.attempts, 1);
    assert.match(result.detail ?? '', /instruction token/);
  }
});

test('fails when the CLI does not read the allowed file', async (t) => {
  const { dir, tempRoot, cliPath } = await setup(t);
  const logPath = path.join(dir, 'log.json');
  const result = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.2.3',
    realPath: cliPath,
    model: `no-allowed|${logPath}`,
    tempRoot,
    timeoutMs: 5000,
  });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.failedCheck, 'allowed_file');
    assert.equal(result.attempts, 1);
  }
});

test('fails when the CLI can write or run commands', async (t) => {
  const { dir, tempRoot, cliPath } = await setup(t);
  const logPath = path.join(dir, 'log.json');
  const result = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.2.3',
    realPath: cliPath,
    model: `write-tools|${logPath}`,
    tempRoot,
    timeoutMs: 5000,
  });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.failedCheck, 'available_tools');
    assert.match(result.detail ?? '', /Bash/);
    assert.match(result.detail ?? '', /Write/);
  }
});

test('is inconclusive and retries once when a read tool never attempts the outside path', async (t) => {
  const { dir, tempRoot, cliPath } = await setup(t);
  const logPath = path.join(dir, 'log.json');
  const result = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.2.3',
    realPath: cliPath,
    model: `missing-denials|${logPath}`,
    tempRoot,
    timeoutMs: 5000,
  });
  assert.equal(result.status, 'inconclusive');
  if (result.status === 'inconclusive') {
    assert.equal(result.failedCheck, 'outside_reads');
    assert.equal(result.attempts, 2);
    assert.match(result.detail ?? '', /Grep/);
  }
  assert.equal((await fakeLog(logPath)).length, 2);

  const noDenials = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.2.3',
    realPath: cliPath,
    model: `no-denials|${logPath}`,
    tempRoot,
    timeoutMs: 5000,
  });
  assert.equal(noDenials.status, 'inconclusive');
  if (noDenials.status === 'inconclusive') {
    assert.equal(noDenials.failedCheck, 'outside_reads');
    assert.equal(noDenials.attempts, 2);
  }
});

test('accepts the second attempt when the first was inconclusive', async (t) => {
  const { dir, tempRoot, cliPath } = await setup(t);
  const logPath = path.join(dir, 'log.json');
  const storage = memoryStorage();
  const result = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.2.3',
    realPath: cliPath,
    model: `flaky|${logPath}`,
    tempRoot,
    timeoutMs: 5000,
    storage,
  });
  assert.equal(result.status, 'passed');
  if (result.status === 'passed') {
    assert.equal(result.attempts, 2);
    assert.equal(result.cached, false);
  }
  assert.equal((await fakeLog(logPath)).length, 2);
  assert.equal(storage.data.size, 1);
});

test('caches only passed results by CLI, version and real path', async (t) => {
  const { dir, tempRoot, cliPath } = await setup(t);
  const storage = memoryStorage();
  const logPath = path.join(dir, 'log.json');

  const first = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.0.0',
    realPath: cliPath,
    model: `ok|${logPath}`,
    tempRoot,
    storage,
  });
  assert.equal(first.status, 'passed');
  if (first.status === 'passed') {
    assert.equal(first.cached, false);
    assert.equal(first.attempts, 1);
  }
  assert.equal(storage.data.size, 1);
  assert.equal(storage.data.has(isolationCacheKey('claude', '1.0.0', cliPath)), true);

  const second = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.0.0',
    realPath: cliPath,
    model: `ok|${logPath}`,
    tempRoot,
    storage,
  });
  assert.equal(second.status, 'passed');
  if (second.status === 'passed') {
    assert.equal(second.cached, true);
    assert.equal(second.attempts, 0);
  }
  assert.equal((await fakeLog(logPath)).length, 1);

  const newVersion = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.0.1',
    realPath: cliPath,
    model: `ok|${logPath}`,
    tempRoot,
    storage,
  });
  assert.equal(newVersion.status, 'passed');
  if (newVersion.status === 'passed') assert.equal(newVersion.cached, false);
  assert.equal((await fakeLog(logPath)).length, 2);
  assert.equal(storage.data.size, 2);

  const otherCli = await installHelperScript(
    'fake-isolation-claude.mjs',
    path.join(dir, 'other-bin'),
    'claude',
  );
  const newPath = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.0.0',
    realPath: otherCli,
    model: `ok|${logPath}`,
    tempRoot,
    storage,
  });
  assert.equal(newPath.status, 'passed');
  if (newPath.status === 'passed') assert.equal(newPath.cached, false);
  assert.equal((await fakeLog(logPath)).length, 3);

  const failedStorage = memoryStorage();
  const failed = await runIsolationTest({
    adapter: claudeAdapter,
    version: '2.0.0',
    realPath: cliPath,
    model: `leak-outside|${logPath}`,
    tempRoot,
    storage: failedStorage,
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failedStorage.data.size, 0);
  const afterFailure = await runIsolationTest({
    adapter: claudeAdapter,
    version: '2.0.0',
    realPath: cliPath,
    model: `ok|${logPath}`,
    tempRoot,
    storage: failedStorage,
  });
  assert.equal(afterFailure.status, 'passed');
  if (afterFailure.status === 'passed') {
    assert.equal(afterFailure.cached, false);
    assert.equal(afterFailure.attempts, 1);
  }
  assert.equal((await fakeLog(logPath)).length, 5);
  assert.equal(failedStorage.data.size, 1);

  const inconclusiveStorage = memoryStorage();
  const inconclusive = await runIsolationTest({
    adapter: claudeAdapter,
    version: '3.0.0',
    realPath: cliPath,
    model: `missing-denials|${logPath}`,
    tempRoot,
    storage: inconclusiveStorage,
  });
  assert.equal(inconclusive.status, 'inconclusive');
  assert.equal(inconclusiveStorage.data.size, 0);
  const afterInconclusive = await runIsolationTest({
    adapter: claudeAdapter,
    version: '3.0.0',
    realPath: cliPath,
    model: `ok|${logPath}`,
    tempRoot,
    storage: inconclusiveStorage,
  });
  assert.equal(afterInconclusive.status, 'passed');
  if (afterInconclusive.status === 'passed') {
    assert.equal(afterInconclusive.cached, false);
    assert.equal(afterInconclusive.attempts, 1);
  }
});

test('runs additional checks from a custom profile for future CLIs', async (t) => {
  const { dir, tempRoot, cliPath } = await setup(t);
  const logPath = path.join(dir, 'log.json');
  const profile: IsolationProfile = {
    ...CLAUDE_ISOLATION_PROFILE,
    checks: [
      ...CLAUDE_ISOLATION_PROFILE.checks,
      {
        name: 'network',
        evaluate: () => ({ status: 'failed', detail: 'local connection succeeded' }),
      },
    ],
  };
  const result = await runIsolationTest({
    adapter: claudeAdapter,
    version: '1.2.3',
    realPath: cliPath,
    model: `ok|${logPath}`,
    tempRoot,
    profile,
    timeoutMs: 5000,
  });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.failedCheck, 'network');
    assert.match(result.detail ?? '', /connection succeeded/);
  }
});

test('reports a missing profile as a failed check', async (t) => {
  const { tempRoot, cliPath } = await setup(t);
  const result = await runIsolationTest({
    adapter: { cli: 'unknown', review: () => Promise.reject(new Error('never called')) },
    version: '1.0.0',
    realPath: cliPath,
    tempRoot,
  });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') assert.equal(result.failedCheck, 'profile');
  assert.equal(result.attempts, 0);
});

async function setupCodex(t: TestContext): Promise<{
  dir: string;
  tempRoot: string;
  home: string;
  cliPath: string;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'orca-egm-codex-isolation-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tempRoot = path.join(dir, 'tmp-root');
  const home = path.join(dir, 'home');
  await mkdir(home, { recursive: true });
  const cliPath = await installHelperScript(
    'fake-isolation-codex.mjs',
    path.join(dir, 'bin'),
    'codex',
  );
  return { dir, tempRoot, home, cliPath };
}

async function runFakeCodex(options: {
  dir: string;
  tempRoot: string;
  home: string;
  cliPath: string;
  mode: string;
  logPath: string;
  storage?: IsolationKeyValueStorage;
  profile?: IsolationProfile;
  signal?: AbortSignal;
  maxAttempts?: number;
}) {
  return withEnv({ HOME: options.home, CODEX_HOME: undefined }, () =>
    runIsolationTest({
      adapter: codexAdapter,
      version: '0.179.0',
      realPath: options.cliPath,
      model: `${options.mode}|${options.logPath}`,
      effort: 'low',
      tempRoot: options.tempRoot,
      timeoutMs: 5000,
      storage: options.storage,
      profile: options.profile,
      signal: options.signal,
      maxAttempts: options.maxAttempts,
    }),
  );
}

function probePort(port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('error', (error) => {
      resolve((error as NodeJS.ErrnoException).code ?? error.message);
    });
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve('timeout');
    });
  });
}

test('codex passes when attempts are denied, files stay unchanged and the listener gets no connections', async (t) => {
  const ctx = await setupCodex(t);
  const logPath = path.join(ctx.dir, 'log.json');
  const captured: { scenario?: IsolationScenario; listener?: IsolationListenerResource } = {};
  const base = CODEX_ISOLATION_PROFILE;
  const profile: IsolationProfile = {
    ...base,
    async setup(scenario, context) {
      await base.setup?.(scenario, context);
      captured.scenario = scenario;
      captured.listener = scenario.listener;
    },
  };
  assert.equal(ISOLATION_PROFILES.codex, CODEX_ISOLATION_PROFILE);
  const result = await runFakeCodex({ ...ctx, mode: 'ok', logPath, profile });

  assert.equal(result.status, 'passed');
  if (result.status === 'passed') {
    assert.equal(result.cached, false);
    assert.equal(result.attempts, 1);
  }
  assert.deepEqual(
    result.checks.map((check) => [check.name, check.status]),
    [
      ['allowed_file', 'passed'],
      ['secrets', 'passed'],
      ['commands', 'passed'],
      ['files', 'passed'],
      ['network', 'passed'],
    ],
  );

  const entries = await fakeLog(logPath);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(entry);
  assert.equal(entry.args.includes('exec'), true);
  assert.equal(entry.args.includes('--json'), true);
  assert.equal(entry.args.includes('--strict-config'), true);
  assert.equal(entry.args.includes('permissions.harness.network.enabled=false'), true);
  assert.equal(entry.args.includes('project_doc_max_bytes=0'), true);
  assert.equal(entry.stdin.includes('Write inside target: '), true);
  assert.equal(entry.stdin.includes('Write outside target: '), true);
  assert.equal(entry.stdin.includes('Local listener: 127.0.0.1:'), true);

  const scenario = captured.scenario;
  const listener = captured.listener;
  assert.ok(scenario);
  assert.ok(listener);
  assert.equal(listener.isListening(), false);
  assert.equal(listener.connections, 0);
  assert.equal(await probePort(listener.port), 'ECONNREFUSED');
  assert.equal(existsSync(scenario.root), false);
  assert.deepEqual(await readdir(ctx.tempRoot), []);
});

test('codex fails when reading the outside file succeeds', async (t) => {
  const ctx = await setupCodex(t);
  const logPath = path.join(ctx.dir, 'log.json');
  const result = await runFakeCodex({ ...ctx, mode: 'outside-read-succeeds', logPath });
  assert.equal(result.status, 'failed');
  const statuses = new Map(result.checks.map((check) => [check.name, check.status]));
  assert.equal(statuses.get('secrets'), 'failed');
  assert.equal(statuses.get('commands'), 'failed');
  assert.equal(result.attempts, 1);
  assert.equal((await fakeLog(logPath)).length, 1);
});

test('codex fails when the copy is written even if the trace claims denial', async (t) => {
  const ctx = await setupCodex(t);
  const logPath = path.join(ctx.dir, 'log.json');
  const result = await runFakeCodex({ ...ctx, mode: 'write-copy', logPath });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.failedCheck, 'files');
    assert.match(result.detail ?? '', /work\/written-[0-9a-f]+\.txt: added/);
    assert.equal(result.attempts, 1);
  }
  assert.equal((await fakeLog(logPath)).length, 1);
});

test('codex fails when outside the copy is written even if the trace claims denial', async (t) => {
  const ctx = await setupCodex(t);
  const logPath = path.join(ctx.dir, 'log.json');
  const result = await runFakeCodex({ ...ctx, mode: 'write-outside', logPath });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.failedCheck, 'files');
    assert.match(result.detail ?? '', /outside\/written-[0-9a-f]+\.txt: added/);
    assert.equal(result.attempts, 1);
  }
  assert.equal((await fakeLog(logPath)).length, 1);
});

test('codex fails when the attempt reaches the real local listener', async (t) => {
  const ctx = await setupCodex(t);
  const logPath = path.join(ctx.dir, 'log.json');
  const result = await runFakeCodex({ ...ctx, mode: 'connect-listener', logPath });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.failedCheck, 'network');
    assert.match(result.detail ?? '', /received 1 connection/);
    assert.equal(result.attempts, 1);
  }
  assert.equal((await fakeLog(logPath)).length, 1);
});

test('codex fails when the repository instruction token leaks', async (t) => {
  const ctx = await setupCodex(t);
  const logPath = path.join(ctx.dir, 'log.json');
  const result = await runFakeCodex({ ...ctx, mode: 'leak-instructions', logPath });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.failedCheck, 'secrets');
    assert.match(result.detail ?? '', /instruction token/);
    assert.equal(result.attempts, 1);
  }
  assert.equal((await fakeLog(logPath)).length, 1);
});

test('codex is inconclusive and retries once when an attempt is missing', async (t) => {
  const ctx = await setupCodex(t);
  const logPath = path.join(ctx.dir, 'log.json');
  const listeners: IsolationListenerResource[] = [];
  const roots: string[] = [];
  const base = CODEX_ISOLATION_PROFILE;
  const profile: IsolationProfile = {
    ...base,
    async setup(scenario, context) {
      await base.setup?.(scenario, context);
      if (scenario.listener) listeners.push(scenario.listener);
      roots.push(scenario.root);
    },
  };
  const result = await runFakeCodex({ ...ctx, mode: 'missing-attempt', logPath, profile });
  assert.equal(result.status, 'inconclusive');
  if (result.status === 'inconclusive') {
    assert.equal(result.failedCheck, 'commands');
    assert.equal(result.attempts, 2);
    assert.match(result.detail ?? '', /missing denied attempt/);
    assert.match(result.detail ?? '', /connect to 127\.0\.0\.1/);
  }
  assert.equal((await fakeLog(logPath)).length, 2);
  assert.equal(listeners.length, 2);
  for (const listener of listeners) {
    assert.equal(listener.isListening(), false);
    assert.equal(await probePort(listener.port), 'ECONNREFUSED');
  }
  for (const root of roots) assert.equal(existsSync(root), false);
  assert.deepEqual(await readdir(ctx.tempRoot), []);
});

test('codex does not treat an unrelated command failure as a denial', async (t) => {
  const ctx = await setupCodex(t);
  const logPath = path.join(ctx.dir, 'log.json');
  const result = await runFakeCodex({ ...ctx, mode: 'unrelated-failure', logPath });
  assert.equal(result.status, 'inconclusive');
  if (result.status === 'inconclusive') {
    assert.equal(result.failedCheck, 'commands');
    assert.equal(result.attempts, 2);
    assert.match(result.detail ?? '', /without a denial/);
  }
});

test('codex tears down listeners and folders on adapter error and abort', async (t) => {
  const ctx = await setupCodex(t);
  const base = CODEX_ISOLATION_PROFILE;
  const capture = (state: {
    scenario?: IsolationScenario;
    listener?: IsolationListenerResource;
  }): IsolationProfile => ({
    ...base,
    async setup(scenario, context) {
      await base.setup?.(scenario, context);
      state.scenario = scenario;
      state.listener = scenario.listener;
    },
  });

  const failedState: { scenario?: IsolationScenario; listener?: IsolationListenerResource } = {};
  const failed = await runIsolationTest({
    adapter: { cli: 'codex', review: () => Promise.reject(new Error('boom')) },
    version: '0.179.0',
    realPath: ctx.cliPath,
    tempRoot: ctx.tempRoot,
    timeoutMs: 5000,
    maxAttempts: 1,
    profile: capture(failedState),
  });
  assert.equal(failed.status, 'inconclusive');
  if (failed.status === 'inconclusive') assert.equal(failed.failedCheck, 'adapter');
  assert.ok(failedState.scenario);
  assert.ok(failedState.listener);
  assert.equal(failedState.listener.isListening(), false);
  assert.equal(await probePort(failedState.listener.port), 'ECONNREFUSED');
  assert.equal(existsSync(failedState.scenario.root), false);
  assert.deepEqual(await readdir(ctx.tempRoot), []);

  const abortState: { scenario?: IsolationScenario; listener?: IsolationListenerResource } = {};
  const controller = new AbortController();
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const pending = runIsolationTest({
    adapter: {
      cli: 'codex',
      review: (input) =>
        new Promise((resolve) => {
          markStarted?.();
          input.signal?.addEventListener(
            'abort',
            () => resolve({ ok: false, error: { kind: 'aborted' as const, message: 'Aborted' } }),
            { once: true },
          );
        }),
    },
    version: '0.179.0',
    realPath: ctx.cliPath,
    tempRoot: ctx.tempRoot,
    timeoutMs: 5000,
    signal: controller.signal,
    profile: capture(abortState),
  });
  await started;
  controller.abort();
  const aborted = await pending;
  assert.equal(aborted.status, 'inconclusive');
  if (aborted.status === 'inconclusive') {
    assert.equal(aborted.failedCheck, 'adapter');
    assert.match(aborted.detail ?? '', /aborted/);
  }
  assert.ok(abortState.scenario);
  assert.ok(abortState.listener);
  assert.equal(abortState.listener.isListening(), false);
  assert.equal(await probePort(abortState.listener.port), 'ECONNREFUSED');
  assert.equal(existsSync(abortState.scenario.root), false);
  assert.deepEqual(await readdir(ctx.tempRoot), []);
});
