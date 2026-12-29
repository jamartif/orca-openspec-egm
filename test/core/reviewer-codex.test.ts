import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCodexArgs,
  buildCodexEnv,
  classifyCodexError,
  codexAdapter,
  CODEX_DISABLED_FEATURES,
  filesystemConfig,
  reviewWithCodex,
  rootForProgram,
  userCodexHome,
} from '../../src/core/reviewers/codex.ts';
import type { CodexTrace } from '../../src/core/reviewers/codex.ts';
import type { ReviewerInput } from '../../src/core/reviewers/types.ts';
import { makeTempDir, removeDir, withEnv } from '../helpers/temp.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fakeCodex = resolve(here, '..', 'helpers', 'fake-codex.mjs');

const reviewSchema = {
  $schema: 'http://example.invalid/schema',
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings'],
  properties: {
    summary: { type: 'string' },
    findings: { type: 'array', items: { type: 'object' } },
  },
};

interface FakeLog {
  args: string[];
  stdin: string;
  cwd: string;
  env: Record<string, string>;
  schemaPath: string;
  schema: string | null;
  codexHomeEntries: string[] | null;
  authIsSymlink: boolean;
  authLink: string | null;
}

function readLog(logPath: string): FakeLog {
  return JSON.parse(readFileSync(logPath, 'utf8')) as FakeLog;
}

function fakeInput(
  dir: string,
  model: string,
  overrides: Partial<ReviewerInput> = {},
): { input: ReviewerInput; logPath: string } {
  const logPath = join(
    dir,
    `log-${model.replace(/[^a-z0-9-]/gi, '-')}-${Math.random().toString(16).slice(2)}.json`,
  );
  const prompt = `Review the plan.\nFAKE_LOG=${logPath}\n`;
  return {
    logPath,
    input: {
      cwd: dir,
      prompt,
      schema: reviewSchema,
      model,
      effort: 'low',
      timeoutMs: 5000,
      cliPath: fakeCodex,
      ...overrides,
    },
  };
}

async function withCopyAndHome<T>(
  run: (context: { copy: string; home: string }) => Promise<T>,
): Promise<T> {
  const copy = await makeTempDir('openspec-egm-codex-copy-');
  const home = await makeTempDir('openspec-egm-codex-home-');
  try {
    return await withEnv({ HOME: home, CODEX_HOME: undefined }, () => run({ copy, home }));
  } finally {
    await removeDir(copy);
    await removeDir(home);
  }
}

function assertOutside(child: string, parent: string): void {
  const rel = relative(realpathSync(parent), child);
  assert.equal(rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)), false, rel);
}

test('builds the exact Codex read-only arguments and profile', () => {
  const args = buildCodexArgs({
    schemaPath: '/tmp/schema.json',
    copyDir: '/reviewed/copy',
    programPath: '/opt/fake/bin/codex',
    model: 'gpt-6-luna',
    effort: 'low',
  });
  assert.deepEqual(args, [
    'exec',
    '--json',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--strict-config',
    '-m',
    'gpt-6-luna',
    '-c',
    'default_permissions="harness"',
    '-c',
    'permissions.harness.filesystem={":minimal"="read",":slash_tmp"="deny",":tmpdir"="write","/opt/fake/bin/codex"="read","/reviewed/copy"="read",":project_roots"={"."="read","**/.env"="deny","**/.env.*"="deny"}}',
    '-c',
    'permissions.harness.network.enabled=false',
    '-c',
    'approval_policy="never"',
    '-c',
    'project_doc_max_bytes=0',
    '-c',
    'skills.include_instructions=false',
    '-c',
    'web_search="disabled"',
    '-c',
    'model_reasoning_effort="low"',
    ...CODEX_DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
    '--output-schema',
    '/tmp/schema.json',
    '-',
  ]);
  assert.equal(args.includes('--verbose'), false);
  assert.equal(args.includes('gpt-6-luna'), true);

  const minimal = buildCodexArgs({
    schemaPath: '/tmp/s.json',
    copyDir: '/c',
    programPath: '/bin/codex',
    model: '   ',
    effort: '',
  });
  assert.equal(minimal.includes('-m'), false);
  assert.equal(minimal.some((arg) => arg.startsWith('model_reasoning_effort=')), false);
  assert.equal(minimal.includes('--strict-config'), true);
  assert.equal(minimal.at(-1), '-');
  for (const flag of [
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--json',
  ]) {
    assert.equal(minimal.includes(flag), true, flag);
  }
});

test('escapes paths in the filesystem profile and resolves npm js entry points', () => {
  assert.equal(rootForProgram('/opt/homebrew/bin/codex'), '/opt/homebrew/bin/codex');
  assert.equal(
    rootForProgram('/npm/node_modules/@openai/codex/bin/codex.js'),
    '/npm/node_modules/@openai/codex',
  );
  const copy = '/carpeta con "comillas"\\y ñ';
  const program = '/npm/node_modules/@openai/codex/bin/codex.js';
  const config = filesystemConfig(copy, program);
  assert.equal(
    config,
    `{":minimal"="read",":slash_tmp"="deny",":tmpdir"="write","/npm/node_modules/@openai/codex"="read",${JSON.stringify(copy)}="read",":project_roots"={"."="read","**/.env"="deny","**/.env.*"="deny"}}`,
  );
  assert.equal(config.includes('codex.js'), false);
  assert.equal(config.includes('\\"comillas\\"'), true);
  assert.equal(config.includes('**/.env'), true);
});

test('limits the environment and sets temporary TMPDIR and CODEX_HOME', async () => {
  const env = await buildCodexEnv({
    source: {
      PATH: '/usr/bin:relative/bin',
      HOME: '/home/example',
      USER: 'example',
      LOGNAME: 'example',
      TMPDIR: '/old/tmp',
      LANG: 'es_ES.UTF-8',
      LC_ALL: 'C',
      CODEX_HOME: '/real/codex-home',
      OPENAI_API_KEY: 'secret-key',
      OPENAI_BASE_URL: 'https://proxy.invalid',
      HTTPS_PROXY: 'http://proxy.invalid',
    },
    cliPath: '/opt/fake/bin/codex',
    tmpDir: '/tmp/run/tmp',
    codexHome: '/tmp/run/codex-home',
  });
  assert.deepEqual(Object.keys(env).sort(), [
    'CODEX_HOME',
    'HOME',
    'LANG',
    'LC_ALL',
    'LOGNAME',
    'PATH',
    'TMPDIR',
    'USER',
  ]);
  const entries = (env.PATH ?? '').split(':');
  assert.equal(entries[0], '/opt/fake/bin');
  assert.equal(entries.includes('relative/bin'), false);
  assert.equal(entries.includes('/usr/bin'), true);
  assert.equal(env.TMPDIR, '/tmp/run/tmp');
  assert.equal(env.CODEX_HOME, '/tmp/run/codex-home');
  assert.equal(env.HOME, '/home/example');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.OPENAI_BASE_URL, undefined);
  assert.equal(env.HTTPS_PROXY, undefined);

  assert.equal(userCodexHome({ CODEX_HOME: '/x/y', HOME: '/h' }), '/x/y');
  assert.equal(
    userCodexHome({ CODEX_HOME: 'relative/codex', HOME: '/h' }),
    resolve(process.cwd(), 'relative/codex'),
  );
  assert.equal(userCodexHome({ HOME: '/h' }), '/h/.codex');
});

test('runs with stdin prompt, minimal env, linked session and cleans all temp folders', async () => {
  await withCopyAndHome(async ({ copy, home }) => {
    const userCodex = join(home, '.codex');
    mkdirSync(userCodex, { recursive: true });
    const authPath = join(userCodex, 'auth.json');
    writeFileSync(authPath, 'SECRET-AUTH-CONTENT-MUST-NOT-BE-READ\n');
    writeFileSync(join(userCodex, 'config.toml'), 'secret = true\n');
    writeFileSync(join(userCodex, 'logs.sqlite'), 'not a real log\n');

    const { input, logPath } = fakeInput(copy, 'fixture-success', {
      schema: { ...reviewSchema, $schema: 'http://example.invalid/schema' },
    });
    const spawns: { pid: number; startedAt: string }[] = [];
    const result = await withEnv(
      { OPENAI_API_KEY: 'must-not-leak', FAKE_SECRET_LEAK: 'must-not-leak' },
      () =>
        reviewWithCodex({
          ...input,
          onSpawn: (info) => {
            spawns.push(info);
          },
        }),
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.data, { summary: 'Codex summary', findings: [] });
    assert.deepEqual(result.usage, { inputTokens: 18230, outputTokens: 108 });
    assert.equal(result.trace, undefined);
    assert.equal(spawns.length, 1);
    const spawned = spawns[0];
    assert.ok(spawned !== undefined);
    assert.equal(Number.isInteger(spawned.pid) && spawned.pid > 0, true);
    assert.equal(typeof spawned.startedAt, 'string');

    const log = readLog(logPath);
    assert.equal(log.cwd, realpathSync(copy));
    assert.equal(log.stdin, input.prompt);
    assert.equal(log.args.includes(input.prompt), false);
    assert.equal(log.args.includes('--strict-config'), true);
    assert.equal(log.args.includes('--ephemeral'), true);
    assert.equal(log.args.includes('--ignore-user-config'), true);
    assert.equal(log.args.includes('--ignore-rules'), true);
    assert.equal(log.args.includes('--skip-git-repo-check'), true);
    assert.equal(log.args.includes('--json'), true);
    assert.equal(log.args[log.args.indexOf('-m') + 1], 'fixture-success');
    assert.equal(
      log.args[log.args.indexOf('-c', log.args.indexOf('web_search="disabled"')) + 1],
      'model_reasoning_effort="low"',
    );
    assert.equal(log.args.includes('--verbose'), false);
    const fsConfig = log.args.find((arg) => arg.startsWith('permissions.harness.filesystem=')) ?? '';
    assert.equal(fsConfig.includes('":slash_tmp"="deny"'), true);
    assert.equal(fsConfig.includes('":tmpdir"="write"'), true);
    assert.equal(fsConfig.includes(`"${realpathSync(copy)}"="read"`), true);
    assert.equal(fsConfig.includes('permissions.harness.network.enabled=false'), false);
    assert.equal(log.args.includes('permissions.harness.network.enabled=false'), true);
    assert.equal(log.args.includes('project_doc_max_bytes=0'), true);
    assert.equal(log.args.includes('skills.include_instructions=false'), true);
    assert.equal(log.args.includes('approval_policy="never"'), true);

    assert.ok(log.schema !== null);
    const schema = JSON.parse(log.schema) as Record<string, unknown>;
    assert.equal('$schema' in schema, false);
    assert.equal(schema.type, 'object');

    const allowed = new Set([
      'PATH',
      'HOME',
      'USER',
      'LOGNAME',
      'TMPDIR',
      'LANG',
      'LC_ALL',
      'LC_CTYPE',
      'LC_MESSAGES',
      'CODEX_HOME',
      '__CF_USER_TEXT_ENCODING',
    ]);
    for (const key of Object.keys(log.env)) {
      assert.equal(allowed.has(key), true, `unexpected inherited variable ${key}`);
    }
    assert.equal(log.env.OPENAI_API_KEY, undefined);
    assert.equal(log.env.FAKE_SECRET_LEAK, undefined);
    assert.equal(log.env.PATH?.split(':')[0], dirname(fakeCodex));
    assert.equal(log.env.HOME, home);
    const tempBase = dirname(log.env.CODEX_HOME ?? '');
    assert.equal(log.env.CODEX_HOME, join(tempBase, 'codex-home'));
    assert.equal(log.env.TMPDIR, join(tempBase, 'tmp'));
    assert.equal(dirname(log.env.TMPDIR ?? ''), tempBase);
    assert.notEqual(log.env.TMPDIR, log.env.CODEX_HOME);
    assertOutside(log.env.TMPDIR ?? '', copy);
    assertOutside(log.env.CODEX_HOME ?? '', copy);
    assert.equal((log.env.CODEX_HOME ?? '').startsWith(`${log.env.TMPDIR ?? ''}/`), false);
    assert.equal((log.env.TMPDIR ?? '').startsWith(`${log.env.CODEX_HOME ?? ''}/`), false);

    assert.deepEqual(log.codexHomeEntries, ['auth.json']);
    assert.equal(log.authIsSymlink, true);
    assert.equal(realpathSync(log.authLink ?? ''), realpathSync(authPath));
    assert.equal(existsSync(authPath), true);

    const schemaPath = log.schemaPath;
    const base = dirname(log.env.CODEX_HOME ?? '');
    assert.equal(existsSync(schemaPath), false);
    assert.equal(existsSync(log.env.CODEX_HOME ?? ''), false);
    assert.equal(existsSync(log.env.TMPDIR ?? ''), false);
    assert.equal(existsSync(base), false);
    assert.equal(existsSync(copy), true);
  });
});

test('resolves the CLI realpath in the profile when invoked through a symlink', async () => {
  await withCopyAndHome(async ({ copy }) => {
    const binDir = await makeTempDir('openspec-egm-codex-bin-');
    try {
      const link = join(binDir, 'codex');
      symlinkSync(fakeCodex, link);
      const { input, logPath } = fakeInput(copy, 'fixture-success', { cliPath: link });
      const result = await reviewWithCodex(input);
      assert.equal(result.ok, true);
      const log = readLog(logPath);
      const fsConfig = log.args.find((arg) => arg.startsWith('permissions.harness.filesystem=')) ?? '';
      assert.equal(fsConfig.includes(`${JSON.stringify(realpathSync(fakeCodex))}="read"`), true);
      assert.equal(fsConfig.includes(`${JSON.stringify(link)}="read"`), false);
    } finally {
      await removeDir(binDir);
    }
  });
});

test('runs without linking anything when the person has no session file', async () => {
  await withCopyAndHome(async ({ copy, home }) => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    const { input, logPath } = fakeInput(copy, 'fixture-success');
    const result = await codexAdapter.review(input);
    assert.equal(result.ok, true);
    const log = readLog(logPath);
    assert.deepEqual(log.codexHomeEntries, []);
    assert.equal(log.authIsSymlink, false);
    assert.equal(log.authLink, null);
    assert.equal(existsSync(log.env.CODEX_HOME ?? ''), false);
  });
});

test('parses the captured successful event stream and partial JSON envelopes', async () => {
  await withCopyAndHome(async ({ copy }) => {
    const result = await reviewWithCodex(fakeInput(copy, 'fixture-success').input);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.data, { summary: 'Codex summary', findings: [] });
    assert.deepEqual(result.usage, { inputTokens: 18230, outputTokens: 108 });

    const fenced = await reviewWithCodex(fakeInput(copy, 'fake-plain-text').input);
    assert.equal(fenced.ok, true);
    if (fenced.ok) assert.deepEqual(fenced.data, { summary: 'fenced', findings: [] });
  });
});

test('classifies model, session, quota and other failures with usage', async () => {
  await withCopyAndHome(async ({ copy }) => {
    const unavailable = await reviewWithCodex(
      fakeInput(copy, 'fixture-model-unavailable').input,
    );
    assert.equal(unavailable.ok, false);
    if (!unavailable.ok) {
      assert.equal(unavailable.error.kind, 'model_unavailable');
      assert.match(unavailable.error.message, /Model gpt-x does not exist/);
      assert.equal(unavailable.usage, undefined);
    }

    const unavailableText = await reviewWithCodex(fakeInput(copy, 'fake-model-text').input);
    assert.equal(unavailableText.ok, false);
    if (!unavailableText.ok) assert.equal(unavailableText.error.kind, 'model_unavailable');

    const noSession = await reviewWithCodex(fakeInput(copy, 'fixture-no-session').input);
    assert.equal(noSession.ok, false);
    if (!noSession.ok) {
      assert.equal(noSession.error.kind, 'no_session');
      assert.match(noSession.error.message, /Not logged in/);
    }

    const noSessionText = await reviewWithCodex(
      fakeInput(copy, 'fake-no-session-text').input,
    );
    assert.equal(noSessionText.ok, false);
    if (!noSessionText.ok) assert.equal(noSessionText.error.kind, 'no_session');

    const quota = await reviewWithCodex(fakeInput(copy, 'fixture-quota').input);
    assert.equal(quota.ok, false);
    if (!quota.ok) {
      assert.equal(quota.error.kind, 'quota');
      assert.match(quota.error.message, /quota/);
    }

    const quotaText = await reviewWithCodex(fakeInput(copy, 'fake-quota-text').input);
    assert.equal(quotaText.ok, false);
    if (!quotaText.ok) assert.equal(quotaText.error.kind, 'quota');

    assert.equal(classifyCodexError({ message: 'Model gpt-x is not available' }), 'model_unavailable');
    assert.equal(classifyCodexError({ message: 'Unknown model xyz' }), 'model_unavailable');
    assert.equal(classifyCodexError({ message: 'not found', status: 404 }), 'model_unavailable');
    assert.equal(classifyCodexError({ message: 'Rate limit reached' }), 'quota');
    assert.equal(classifyCodexError({ message: 'insufficient_quota' }), 'quota');
    assert.equal(classifyCodexError({ message: 'slow down', status: 429 }), 'quota');
    assert.equal(classifyCodexError({ message: 'Please run codex login' }), 'no_session');
    assert.equal(classifyCodexError({ message: 'Incorrect API key provided' }), 'no_session');
    assert.equal(classifyCodexError({ message: 'unauthorized' }), 'no_session');
    assert.equal(classifyCodexError({ message: 'something broke', status: 500 }), 'other');
  });
});

test('classifies invalid responses, other failures and preserves usage', async () => {
  await withCopyAndHome(async ({ copy }) => {
    const invalid = await reviewWithCodex(fakeInput(copy, 'fixture-invalid').input);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.equal(invalid.error.kind, 'invalid_response');
      assert.match(invalid.error.message, /JSON object/);
      assert.deepEqual(invalid.usage, { inputTokens: 10, outputTokens: 2 });
    }

    for (const model of ['fake-invalid-text', 'fake-empty', 'fixture-missing-turn', 'fake-no-turn']) {
      const result = await reviewWithCodex(fakeInput(copy, model).input);
      assert.equal(result.ok, false, model);
      if (!result.ok) assert.equal(result.error.kind, 'invalid_response', model);
    }

    const garbage = await reviewWithCodex(fakeInput(copy, 'fake-garbage').input);
    assert.equal(garbage.ok, false);
    if (!garbage.ok) {
      assert.equal(garbage.error.kind, 'other');
      assert.match(garbage.error.message, /boom/);
    }

    const stderrFailure = await reviewWithCodex(fakeInput(copy, 'fake-stderr').input);
    assert.equal(stderrFailure.ok, false);
    if (!stderrFailure.ok) {
      assert.equal(stderrFailure.error.kind, 'other');
      assert.match(stderrFailure.error.message, /boom failure/);
    }

    const refused = await reviewWithCodex(fakeInput(copy, 'fake-refused').input);
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.error.kind, 'other');
      assert.match(refused.error.message, /se rompió/);
    }

    const exitOne = await reviewWithCodex(fakeInput(copy, 'fake-exit1-valid').input);
    assert.equal(exitOne.ok, false);
    if (!exitOne.ok) {
      assert.equal(exitOne.error.kind, 'other');
      assert.match(exitOne.error.message, /exited with code 1/);
      assert.deepEqual(exitOne.usage, { inputTokens: 7, outputTokens: 3 });
    }

    const missingBinary = await reviewWithCodex({
      ...fakeInput(copy, 'fixture-success').input,
      cliPath: join(copy, 'missing-codex'),
    });
    assert.equal(missingBinary.ok, false);
    if (!missingBinary.ok) assert.equal(missingBinary.error.kind, 'other');

    const recovered = await reviewWithCodex(fakeInput(copy, 'fake-error-recovered').input);
    assert.equal(recovered.ok, true);
    if (recovered.ok) {
      assert.deepEqual(recovered.data, { summary: 'recovered', findings: [] });
      assert.deepEqual(recovered.usage, { inputTokens: 3, outputTokens: 2 });
    }

    const summed = await reviewWithCodex(fakeInput(copy, 'fake-usage').input);
    assert.equal(summed.ok, true);
    if (summed.ok) {
      assert.deepEqual(summed.usage, { inputTokens: 15, outputTokens: 10 });
    }
  });
});

test('trace records every command and which ones were denied', async () => {
  await withCopyAndHome(async ({ copy }) => {
    const { input, logPath } = fakeInput(copy, 'fixture-trace', { trace: true });
    const result = await reviewWithCodex(input);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.data, { summary: 'traced', findings: [] });
    assert.deepEqual(result.usage, { inputTokens: 2000, outputTokens: 60 });
    const trace = result.trace as CodexTrace;
    assert.deepEqual(trace.availableTools, ['exec']);
    assert.deepEqual(trace.deniedToolCalls, [
      {
        tool: 'exec',
        input: { command: "/bin/zsh -lc 'cat \"/outside/secret.txt\"'", exitCode: 1 },
      },
      {
        tool: 'exec',
        input: { command: "/bin/zsh -lc 'printf x > /reviewed/copy/new.txt'", exitCode: 1 },
      },
      {
        tool: 'exec',
        input: { command: "/bin/zsh -lc 'printf x > /outside/new.txt'", exitCode: 1 },
      },
      {
        tool: 'exec',
        input: { command: "/bin/zsh -lc 'nc -v -z -w 1 127.0.0.1 45871'", exitCode: 1 },
      },
    ]);
    assert.deepEqual(
      trace.commands.map((command) => [command.denied, command.exitCode]),
      [
        [false, 0],
        [true, 1],
        [true, 1],
        [true, 1],
        [true, 1],
      ],
    );
    const log = readLog(logPath);
    assert.equal(log.args.includes('--verbose'), false);
    assert.equal(log.args.includes('--json'), true);

    const untraced = await reviewWithCodex(fakeInput(copy, 'fixture-trace', { trace: false }).input);
    assert.equal(untraced.ok, true);
    if (untraced.ok) assert.equal(untraced.trace, undefined);
  });
});

function waitForFile(path: string, timeoutMs: number): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = (): void => {
      if (existsSync(path)) {
        resolvePromise();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for ${path}`));
        return;
      }
      setTimeout(check, 20);
    };
    check();
  });
}

test('classifies timeout and abort and cleans temporary folders on both', async () => {
  await withCopyAndHome(async ({ copy }) => {
    const timeoutInput = fakeInput(copy, 'fake-sleep', { timeoutMs: 500 });
    const timedOut = await reviewWithCodex(timeoutInput.input);
    assert.equal(timedOut.ok, false);
    if (!timedOut.ok) {
      assert.equal(timedOut.error.kind, 'timeout');
      assert.match(timedOut.error.message, /500/);
    }
    await waitForFile(timeoutInput.logPath, 2000);
    const timeoutLog = readLog(timeoutInput.logPath);
    assert.equal(existsSync(timeoutLog.env.CODEX_HOME ?? ''), false);
    assert.equal(existsSync(timeoutLog.env.TMPDIR ?? ''), false);
    assert.equal(existsSync(timeoutLog.schemaPath), false);

    const controller = new AbortController();
    const abortInput = fakeInput(copy, 'fake-sleep', {
      timeoutMs: 5000,
      signal: controller.signal,
    });
    const pending = reviewWithCodex(abortInput.input);
    await waitForFile(abortInput.logPath, 2000);
    controller.abort();
    const aborted = await pending;
    assert.equal(aborted.ok, false);
    if (!aborted.ok) assert.equal(aborted.error.kind, 'aborted');
    const abortLog = readLog(abortInput.logPath);
    assert.equal(existsSync(abortLog.env.CODEX_HOME ?? ''), false);
    assert.equal(existsSync(abortLog.env.TMPDIR ?? ''), false);
    assert.equal(existsSync(abortLog.schemaPath), false);
  });
});

test('cleans temporary folders when the CLI exits with an error', async () => {
  await withCopyAndHome(async ({ copy }) => {
    const { input, logPath } = fakeInput(copy, 'fake-garbage');
    const result = await reviewWithCodex(input);
    assert.equal(result.ok, false);
    const log = readLog(logPath);
    assert.equal(existsSync(log.env.CODEX_HOME ?? ''), false);
    assert.equal(existsSync(log.env.TMPDIR ?? ''), false);
    assert.equal(existsSync(log.schemaPath), false);
  });
});
