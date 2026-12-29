import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildClaudeArgs,
  buildClaudeEnv,
  claudeAdapter,
  CLAUDE_DENY_SETTINGS,
  reviewWithClaude,
} from '../../src/core/reviewers/claude.ts';
import type { ReviewerInput } from '../../src/core/reviewers/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fakeClaude = resolve(here, '..', 'helpers', 'fake-claude.mjs');

const reviewSchema = {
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
}

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'openspec-egm-claude-'));
  return (async () => {
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function fakeInput(
  dir: string,
  model: string,
  overrides: Partial<ReviewerInput> = {},
): { input: ReviewerInput; logPath: string } {
  const logPath = join(dir, `log-${model.replace(/[^a-z0-9-]/gi, '-')}-${Math.random().toString(16).slice(2)}.json`);
  const prompt = `Review the plan.\nFAKE_LOG=${logPath}\n`;
  return {
    logPath,
    input: {
      cwd: dir,
      prompt,
      schema: reviewSchema,
      model,
      effort: '',
      timeoutMs: 5000,
      cliPath: fakeClaude,
      ...overrides,
    },
  };
}

function readLog(logPath: string): FakeLog {
  return JSON.parse(readFileSync(logPath, 'utf8')) as FakeLog;
}

test('builds the exact D6 read-only arguments and strips the schema dialect', () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { summary: { type: 'string' } },
  };
  const args = buildClaudeArgs({ schema, model: 'sonnet', effort: 'high' });
  assert.deepEqual(args, [
    '-p',
    '--restricted',
    '--model',
    'sonnet',
    '--effort',
    'high',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--tools',
    'Read,Glob,Grep',
    '--output-format',
    'json',
    '--settings',
    CLAUDE_DENY_SETTINGS,
    '--json-schema',
    '{"type":"object","properties":{"summary":{"type":"string"}}}',
  ]);
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(args.includes('Review the plan.'), false);

  const minimal = buildClaudeArgs({ schema: { type: 'object' }, trace: true });
  assert.deepEqual(minimal.slice(0, 3), ['-p', '--restricted', '--setting-sources']);
  assert.equal(minimal.includes('--model'), false);
  assert.equal(minimal.includes('--effort'), false);
  const formatIndex = minimal.indexOf('--output-format');
  assert.equal(minimal[formatIndex + 1], 'stream-json');
  assert.equal(minimal[formatIndex + 2], '--verbose');
});

test('limits the environment to what the CLI needs and strips credentials and proxies', async () => {
  const env = await buildClaudeEnv({
    source: {
      PATH: '/usr/bin:relative/bin',
      HOME: '/home/example',
      USER: 'example',
      LOGNAME: 'example',
      TMPDIR: '/tmp/example',
      LANG: 'es_ES.UTF-8',
      LC_ALL: 'C',
      ANTHROPIC_API_KEY: 'secret-key',
      ANTHROPIC_AUTH_TOKEN: 'secret-token',
      HTTPS_PROXY: 'http://proxy.invalid',
      CLAUDE_CODE_USE_BEDROCK: '1',
    },
    cliPath: '/opt/fake/bin/claude',
  });
  assert.deepEqual(Object.keys(env).sort(), [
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
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.equal(env.HOME, '/home/example');
});

test('runs the fake CLI with stdin prompt, arguments, usage and trace logging', async () => {
  await withTempDir(async (dir) => {
    const previousKey = process.env.ANTHROPIC_API_KEY;
    const previousExtra = process.env.FAKE_SECRET_LEAK;
    process.env.ANTHROPIC_API_KEY = 'must-not-leak';
    process.env.FAKE_SECRET_LEAK = 'must-not-leak';
    try {
      const { input, logPath } = fakeInput(dir, 'fixture-success', {
        effort: 'medium',
        schema: { $schema: 'http://example.invalid/schema', ...reviewSchema },
      });
      const spawns: { pid: number; startedAt: string }[] = [];
      const result = await reviewWithClaude({
        ...input,
        onSpawn: (info) => {
          spawns.push(info);
        },
      });
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.deepEqual(result.data, { summary: 'ALPHA-TOKEN-123' });
      assert.deepEqual(result.usage, {
        inputTokens: 4 + 11137 + 852,
        outputTokens: 312,
        costUsd: 0.00043817,
      });
      assert.equal(result.trace, undefined);
      assert.equal(spawns.length, 1);
      const spawned = spawns[0];
      assert.ok(spawned !== undefined);
      assert.equal(Number.isInteger(spawned.pid) && spawned.pid > 0, true);
      assert.equal(typeof spawned.startedAt, 'string');

      const log = readLog(logPath);
      assert.equal(log.cwd, realpathSync(dir));
      assert.equal(log.stdin, input.prompt);
      assert.equal(log.args.includes(input.prompt), false);
      assert.equal(log.args.includes('-p'), true);
      assert.equal(log.args.includes('--restricted'), true);
      assert.equal(log.args.includes('--setting-sources'), true);
      assert.equal(log.args.includes('--strict-mcp-config'), true);
      assert.equal(log.args.includes('--disable-slash-commands'), true);
      assert.equal(log.args.includes('--no-session-persistence'), true);
      assert.equal(log.args.includes('--tools'), true);
      assert.equal(log.args[log.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
      assert.equal(log.args[log.args.indexOf('--model') + 1], 'fixture-success');
      assert.equal(log.args[log.args.indexOf('--effort') + 1], 'medium');
      assert.equal(log.args[log.args.indexOf('--output-format') + 1], 'json');
      assert.equal(log.args[log.args.indexOf('--settings') + 1], CLAUDE_DENY_SETTINGS);
      const schemaArg = log.args[log.args.indexOf('--json-schema') + 1] ?? '';
      assert.equal(schemaArg.includes('$schema'), false);

      const env = log.env;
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
        '__CF_USER_TEXT_ENCODING',
      ]);
      for (const key of Object.keys(env)) {
        assert.equal(allowed.has(key), true, `unexpected inherited variable ${key}`);
      }
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.equal(env.FAKE_SECRET_LEAK, undefined);
      assert.equal(env.PATH?.split(':')[0], dirname(fakeClaude));
    } finally {
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
      if (previousExtra === undefined) delete process.env.FAKE_SECRET_LEAK;
      else process.env.FAKE_SECRET_LEAK = previousExtra;
    }
  });
});

test('parses the real successful output fixture', async () => {
  await withTempDir(async (dir) => {
    const { input } = fakeInput(dir, 'fixture-success');
    const result = await claudeAdapter.review(input);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.data, { summary: 'ALPHA-TOKEN-123' });
    assert.equal(result.usage.inputTokens, 11993);
    assert.equal(result.usage.outputTokens, 312);
  });
});

test('classifies unavailable model, no session and quota errors', async () => {
  await withTempDir(async (dir) => {
    const unavailable = await reviewWithClaude(fakeInput(dir, 'fixture-model-unavailable').input);
    assert.equal(unavailable.ok, false);
    if (unavailable.ok) return;
    assert.equal(unavailable.error.kind, 'model_unavailable');
    assert.match(unavailable.error.message, /selected model/);
    assert.equal(unavailable.usage, undefined);

    const missing = await reviewWithClaude(fakeInput(dir, 'does-not-exist').input);
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error.kind, 'model_unavailable');

    const noSession = await reviewWithClaude(fakeInput(dir, 'fixture-no-session').input);
    assert.equal(noSession.ok, false);
    if (noSession.ok) return;
    assert.equal(noSession.error.kind, 'no_session');
    assert.match(noSession.error.message, /Not logged in/);

    const noSessionText = await reviewWithClaude(fakeInput(dir, 'fake-no-session-text').input);
    assert.equal(noSessionText.ok, false);
    if (!noSessionText.ok) assert.equal(noSessionText.error.kind, 'no_session');

    const modelText = await reviewWithClaude(fakeInput(dir, 'fake-model-text').input);
    assert.equal(modelText.ok, false);
    if (!modelText.ok) assert.equal(modelText.error.kind, 'model_unavailable');

    const quota = await reviewWithClaude(fakeInput(dir, 'fixture-quota').input);
    assert.equal(quota.ok, false);
    if (quota.ok) return;
    assert.equal(quota.error.kind, 'quota');
    assert.match(quota.error.message, /usage limit/i);

    const syntheticQuota = await reviewWithClaude(fakeInput(dir, 'fake-quota').input);
    assert.equal(syntheticQuota.ok, false);
    if (!syntheticQuota.ok) assert.equal(syntheticQuota.error.kind, 'quota');
  });
});

test('classifies invalid responses, other failures and accepts JSON despite exit code 1', async () => {
  await withTempDir(async (dir) => {
    for (const model of ['fake-invalid', 'fake-empty']) {
      const result = await reviewWithClaude(fakeInput(dir, model).input);
      assert.equal(result.ok, false, model);
      if (!result.ok) assert.equal(result.error.kind, 'invalid_response', model);
    }

    const garbage = await reviewWithClaude(fakeInput(dir, 'fake-garbage').input);
    assert.equal(garbage.ok, false);
    if (!garbage.ok) {
      assert.equal(garbage.error.kind, 'other');
      assert.match(garbage.error.message, /boom/);
    }

    const stderrFailure = await reviewWithClaude(fakeInput(dir, 'fake-stderr').input);
    assert.equal(stderrFailure.ok, false);
    if (!stderrFailure.ok) {
      assert.equal(stderrFailure.error.kind, 'other');
      assert.match(stderrFailure.error.message, /boom failure/);
    }

    const exitOneValid = await reviewWithClaude(fakeInput(dir, 'fake-exit1-valid').input);
    assert.equal(exitOneValid.ok, true);
    if (exitOneValid.ok) assert.deepEqual(exitOneValid.data, { summary: 'ok', findings: [] });

    const missingBinary = await reviewWithClaude({
      ...fakeInput(dir, 'fixture-success').input,
      cliPath: join(dir, 'missing-claude'),
    });
    assert.equal(missingBinary.ok, false);
    if (!missingBinary.ok) assert.equal(missingBinary.error.kind, 'other');
  });
});

test('classifies timeout and abort', async () => {
  await withTempDir(async (dir) => {
    const timedOut = await reviewWithClaude(
      fakeInput(dir, 'fake-sleep', { timeoutMs: 150 }).input,
    );
    assert.equal(timedOut.ok, false);
    if (!timedOut.ok) {
      assert.equal(timedOut.error.kind, 'timeout');
      assert.match(timedOut.error.message, /150/);
    }

    const controller = new AbortController();
    const pending = reviewWithClaude(
      fakeInput(dir, 'fake-sleep', { timeoutMs: 5000, signal: controller.signal }).input,
    );
    setTimeout(() => controller.abort(), 80);
    const aborted = await pending;
    assert.equal(aborted.ok, false);
    if (!aborted.ok) assert.equal(aborted.error.kind, 'aborted');
  });
});

test('trace mode uses stream-json --verbose and extracts tools and denied calls', async () => {
  await withTempDir(async (dir) => {
    const { input, logPath } = fakeInput(dir, 'fake-trace', { trace: true });
    const result = await reviewWithClaude(input);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.data, { summary: 'traced', findings: [] });
    assert.deepEqual(result.trace, {
      availableTools: ['Read', 'Glob', 'Grep'],
      deniedToolCalls: [
        { tool: 'Read', input: { file_path: '/outside/secret.txt' } },
        { tool: 'Glob', input: { pattern: '/outside/*' } },
      ],
    });
    const log = readLog(logPath);
    assert.equal(log.args[log.args.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(log.args.includes('--verbose'), true);
  });
});
