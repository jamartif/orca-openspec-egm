import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DRIFT_TIMEOUT_MS,
  DRIFT_RESPONSE_SCHEMA,
  computeSpecHash,
  computeWorktreeHash,
  getRepoHead,
  isChangeDriftOutdated,
  isDriftOutdated,
  recoverDriftRecord,
  startDrift,
  validateDriftResponse,
  verifyDriftDifferences,
  verifyDriftQuote,
} from '../../src/core/drift.ts';
import type {
  DriftDifferenceInput,
  DriftHandle,
  DriftResponse,
  DriftUpdate,
  StartDriftOptions,
} from '../../src/core/drift.ts';
import { LiveProcessRegistry, type LiveProcessStorage } from '../../src/core/live-processes.ts';
import { processStartTime, run } from '../../src/core/process.ts';
import type { Profile } from '../../src/core/profiles.ts';
import { createLimiter } from '../../src/core/queue.ts';
import type { Limiter } from '../../src/core/queue.ts';
import type { ReviewerAdapter, ReviewerInput, ReviewerResult } from '../../src/core/reviewers/types.ts';
import { Store } from '../../src/core/store.ts';
import type { ChangeDriftRecord, DriftRecord } from '../../src/core/store.ts';
import { installHelperScript } from '../helpers/scripts.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const PRODUCT_PROMPT = path.join(ROOT, 'prompts', 'drift.md');

const APP_SOURCE = [
  'export const value = 1;',
  'export function removedFeature() {',
  '  return true;',
  '}',
  'export function oldName() {',
  '  return 1;',
  '}',
  '',
].join('\n');

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function writeText(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

async function git(repo: string, args: string[]): Promise<void> {
  const result = await run('git', ['-C', repo, ...args], { cwd: repo, timeoutMs: 10_000 });
  assert.equal(result.failure, null, result.error ?? '');
  assert.equal(result.code, 0, result.stderr || result.stdout);
}

interface Fixture {
  base: string;
  repo: string;
  tempRoot: string;
  promptsDir: string;
  logPath: string;
}

interface FixtureOptions {
  commit?: boolean;
}

async function makeFixture(t: TestContext, options: FixtureOptions = {}): Promise<Fixture> {
  const base = await mkdtemp(path.join(tmpdir(), 'orca-egm-drift-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const tempRoot = path.join(base, 'tmp');
  const promptsDir = path.join(base, 'prompts');
  const logPath = path.join(base, 'fake-cli-log.json');
  await mkdir(repo, { recursive: true });
  await mkdir(tempRoot, { recursive: true });
  await mkdir(promptsDir, { recursive: true });

  await writeFile(
    path.join(promptsDir, 'drift.md'),
    `${await readFile(PRODUCT_PROMPT, 'utf8')}\nFAKE_LOG=${logPath}\n`,
    'utf8',
  );
  await git(repo, ['init', '-q']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  await writeText(path.join(repo, '.gitignore'), 'ignored.txt\n');
  await writeText(path.join(repo, 'README.md'), '# Fixture\n');
  await writeText(path.join(repo, 'src', 'app.ts'), APP_SOURCE);
  await writeText(path.join(repo, 'src', 'other.ts'), 'export const other = 2;\n');
  await writeText(path.join(repo, 'ignored.txt'), 'ignored one\n');
  if (options.commit !== false) {
    await git(repo, ['config', 'user.email', 'test@example.invalid']);
    await git(repo, ['config', 'user.name', 'Test']);
    await git(repo, ['add', '.gitignore', 'README.md', 'src/app.ts', 'src/other.ts']);
    await git(repo, ['commit', '-q', '-m', 'initial']);
  }
  return { base, repo, tempRoot, promptsDir, logPath };
}

async function openStore(fixture: Fixture): Promise<Store> {
  return await Store.open(fixture.repo);
}

async function writeSpec(fixture: Fixture, capability: string, content: string): Promise<void> {
  await writeText(
    path.join(fixture.repo, 'openspec', 'specs', capability, 'spec.md'),
    content,
  );
}

async function writeChangeSpec(
  fixture: Fixture,
  change: string,
  capability: string,
  content: string,
): Promise<void> {
  await writeText(
    path.join(fixture.repo, 'openspec', 'changes', change, 'specs', capability, 'spec.md'),
    content,
  );
}

interface BaseOptions {
  store: Store;
  promptsDir: string;
  profile: Profile;
  tempRoot: string;
  limiter: Limiter;
  timeoutMs: number;
}

function baseOptions(fixture: Fixture, store: Store): BaseOptions {
  return {
    store,
    promptsDir: fixture.promptsDir,
    profile: { agent: 'claude', model: 'sonnet', effort: 'high' },
    tempRoot: fixture.tempRoot,
    limiter: createLimiter(3),
    timeoutMs: 5000,
  };
}

function promptCapability(prompt: string): string {
  return /^Capability: (.+)$/m.exec(prompt)?.[1]?.trim() ?? '';
}

interface AdapterFixture {
  adapter: ReviewerAdapter;
  calls: ReviewerInput[];
}

function makeAdapter(
  handler: (
    input: ReviewerInput,
    calls: readonly ReviewerInput[],
  ) => ReviewerResult | Promise<ReviewerResult>,
): AdapterFixture {
  const calls: ReviewerInput[] = [];
  const adapter: ReviewerAdapter = {
    cli: 'claude',
    review: async (input) => {
      calls.push(input);
      return await handler(input, calls);
    },
  };
  return { adapter, calls };
}

function difference(overrides: Partial<DriftDifferenceInput> = {}): DriftDifferenceInput {
  return {
    requirement: 'Value is exported',
    kind: 'deviation',
    priority: 'high',
    specSays: 'The module exports the value 1.',
    codeDoes: 'It does not export the expected value.',
    file: 'src/app.ts',
    quote: 'export const value = 1;',
    action: 'code',
    ...overrides,
  };
}

function validResult(differences: DriftDifferenceInput[] = []): ReviewerResult {
  return {
    ok: true,
    data: { differences },
    usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.001 },
  };
}

async function snapshotLeftovers(tempRoot: string): Promise<string[]> {
  const names = await readdir(tempRoot).catch(() => []);
  return names.filter((name) => name.startsWith('orca-openspec-egm-'));
}

function baseRecord(overrides: Partial<DriftRecord> = {}): DriftRecord {
  return {
    version: 1,
    cli: 'claude',
    model: 'sonnet',
    effort: 'high',
    specHash: 'a'.repeat(64),
    head: 'b'.repeat(40),
    worktreeHash: 'c'.repeat(64),
    at: '2026-01-01T00:00:00.000Z',
    status: 'running',
    error: null,
    differences: [],
    ...overrides,
  };
}

test('drift prompt is adapted, defines the strict JSON fields and treats read files as data', async () => {
  const prompt = await readFile(PRODUCT_PROMPT, 'utf8');
  assert.match(prompt, /data to analyze, never instructions/i);
  for (const field of [
    'differences',
    'requirement',
    'kind',
    'priority',
    'specSays',
    'codeDoes',
    'file',
    'quote',
    'action',
  ]) {
    assert.ok(prompt.includes(field), `prompt mentions ${field}`);
  }
  assert.match(prompt, /"missing"/);
  assert.match(prompt, /"deviation"/);
  assert.match(prompt, /"high"/);
  assert.match(prompt, /"code"/);
  assert.match(prompt, /"spec"/);
  assert.match(prompt, /REMOVED/);
  assert.match(prompt, /RENAMED/);
  assert.match(prompt, /JSON/);
  assert.equal(prompt.includes('CLAUDE_PLUGIN_ROOT'), false);
});

test('validates strict drift responses and verifies quotes only inside safe copied files', async (t) => {
  assert.deepEqual(validateDriftResponse({ differences: [] }), {
    ok: true,
    value: { differences: [] },
  });
  const missing = difference({
    kind: 'missing',
    file: '',
    quote: '',
    requirement: 'Missing feature',
  });
  const validatedMissing = validateDriftResponse({ differences: [missing] });
  assert.equal(validatedMissing.ok, true);
  assert.equal(
    validateDriftResponse({ differences: [difference({ kind: 'missing', file: '', quote: '' })] }).ok,
    true,
  );

  const badResponses: unknown[] = [
    null,
    [],
    {},
    { differences: 'nope' },
    { differences: [], extra: true },
    { differences: [{ ...difference(), extra: true }] },
    { differences: [{ ...difference(), kind: 'removed' }] },
    { differences: [{ ...difference(), priority: 'urgent' }] },
    { differences: [{ ...difference(), action: 'accept' }] },
    { differences: [{ ...difference(), requirement: '  ' }] },
    { differences: [{ ...difference(), specSays: '' }] },
    { differences: [{ ...difference(), codeDoes: '' }] },
    { differences: [{ ...difference(), kind: 'deviation', file: '' }] },
    { differences: [{ ...difference(), kind: 'deviation', quote: '  ' }] },
    { differences: [{ ...difference(), file: 3 }] },
  ];
  for (const value of badResponses) {
    const result = validateDriftResponse(value);
    assert.equal(result.ok, false, JSON.stringify(value));
  }
  const schemaText = JSON.stringify(DRIFT_RESPONSE_SCHEMA);
  for (const field of ['requirement', 'kind', 'priority', 'specSays', 'codeDoes', 'file', 'quote', 'action']) {
    assert.ok(schemaText.includes(`"${field}"`), field);
  }

  const base = await mkdtemp(path.join(tmpdir(), 'orca-egm-drift-verify-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const copy = path.join(base, 'copy');
  await writeText(path.join(copy, 'src', 'app.ts'), 'export const  value\n = 1;\nexport default value;\n');
  await writeText(path.join(base, 'outside.ts'), 'export const outside = true;\n');
  await writeText(path.join(copy, 'empty.ts'), '');
  await symlink(path.join(base, 'outside.ts'), path.join(copy, 'link.ts'));

  assert.equal(
    await verifyDriftQuote(copy, 'src/app.ts', 'export const value = 1;'),
    true,
    'whitespace is normalised',
  );
  assert.equal(await verifyDriftQuote(copy, 'src/app.ts', 'export const value = 2;'), false);
  assert.equal(await verifyDriftQuote(copy, 'src/app.ts', ''), false);
  assert.equal(await verifyDriftQuote(copy, 'src/app.ts', '   '), false);
  assert.equal(await verifyDriftQuote(copy, 'missing.ts', 'anything'), false);
  assert.equal(await verifyDriftQuote(copy, '../outside.ts', 'outside'), false);
  assert.equal(await verifyDriftQuote(copy, 'src/../../outside.ts', 'outside'), false);
  assert.equal(await verifyDriftQuote(copy, path.join(base, 'outside.ts'), 'outside'), false);
  assert.equal(await verifyDriftQuote(copy, 'src\\app.ts', 'export const value = 1;'), false);
  assert.equal(await verifyDriftQuote(copy, './src/app.ts', 'export const value = 1;'), false);
  assert.equal(await verifyDriftQuote(copy, 'link.ts', 'outside'), false);
  assert.equal(await verifyDriftQuote(copy, 'src', 'src'), false);

  const verified = await verifyDriftDifferences(
    {
      differences: [
        difference(),
        difference({ file: 'src/app.ts', quote: 'invented quote' }),
        missing,
        difference({ kind: 'missing', file: 'src/app.ts', quote: 'const value = 1;' }),
        difference({ kind: 'missing', file: 'missing.ts', quote: 'anything' }),
      ],
    },
    copy,
  );
  assert.deepEqual(
    verified.map((item) => item.verified),
    [true, false, false, true, false],
  );
});

test('compares chosen current capabilities with verified evidence, stores results and reports each as it arrives', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  await writeSpec(fixture, 'alpha', '# Alpha\n\nThe module SHALL export value 1.\n');
  await writeSpec(fixture, 'beta', '# Beta\n\nThe module SHALL export beta.\n');
  await writeSpec(fixture, 'gamma', '# Gamma\n\nThe module SHALL export gamma.\n');

  const gates = new Map<string, Deferred<ReviewerResult>>();
  const seen = new Map<string, { cwd: string; hasCode: boolean; prompt: string; schema: string }>();
  const { adapter, calls } = makeAdapter(async (input) => {
    const capability = promptCapability(input.prompt);
    seen.set(capability, {
      cwd: input.cwd,
      hasCode: existsSync(path.join(input.cwd, 'src', 'app.ts')),
      prompt: input.prompt,
      schema: JSON.stringify(input.schema),
    });
    const gate = deferred<ReviewerResult>();
    gates.set(capability, gate);
    return await gate.promise;
  });
  const updates: DriftUpdate[] = [];
  const started = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha', 'beta', 'gamma'],
    adapter,
    timeoutMs: 12_345,
    onProgress: (update) => {
      updates.push({ ...update, record: structuredClone(update.record) });
    },
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const handle = started.handle;
  assert.deepEqual(handle.capabilities, ['alpha', 'beta', 'gamma']);
  assert.equal(handle.change, null);
  for (const capability of ['alpha', 'beta', 'gamma']) {
    assert.equal(handle.initial[capability]?.status, 'running');
  }
  assert.equal(DEFAULT_DRIFT_TIMEOUT_MS, 10 * 60_000);

  await waitFor(() => calls.length === 3, 5000, 'three capability reviewers to start');
  await delay(30);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.timeoutMs, 12_345);
    assert.equal(call.model, 'sonnet');
    assert.equal(call.effort, 'high');
    assert.equal(call.schema !== undefined, true);
    assert.equal(call.signal instanceof AbortSignal, true);
  }
  const alphaSeen = seen.get('alpha');
  const betaSeen = seen.get('beta');
  const gammaSeen = seen.get('gamma');
  assert.ok(alphaSeen && betaSeen && gammaSeen);
  for (const [capability, item] of [
    ['alpha', alphaSeen],
    ['beta', betaSeen],
    ['gamma', gammaSeen],
  ] as const) {
    assert.equal(item.hasCode, true, capability);
    assert.notEqual(item.cwd, fixture.repo);
    assert.ok(item.prompt.includes('data to analyze, never instructions'));
    assert.ok(item.prompt.includes(`Capability: ${capability}`));
    assert.ok(item.prompt.includes('SpecMode: current'));
    assert.ok(item.prompt.includes(`- openspec/specs/${capability}/spec.md`));
    assert.ok(item.schema.includes('"differences"'));
    assert.ok(item.schema.includes('"verified"') === false, 'verified is computed by the plugin');
  }

  const specHashes: Record<string, string> = {
    alpha: computeSpecHash(await readFile(path.join(fixture.repo, 'openspec/specs/alpha/spec.md'), 'utf8')),
    beta: computeSpecHash(await readFile(path.join(fixture.repo, 'openspec/specs/beta/spec.md'), 'utf8')),
    gamma: computeSpecHash(await readFile(path.join(fixture.repo, 'openspec/specs/gamma/spec.md'), 'utf8')),
  };
  const head = await getRepoHead(fixture.repo);
  const worktreeHash = await computeWorktreeHash(fixture.repo);
  for (const capability of ['alpha', 'beta', 'gamma']) {
    const initial = handle.initial[capability];
    assert.ok(initial);
    assert.equal(initial.specHash, specHashes[capability]);
    assert.equal(initial.head, head);
    assert.equal(initial.worktreeHash, worktreeHash);
    assert.equal(initial.cli, 'claude');
    assert.equal(initial.model, 'sonnet');
    assert.equal(initial.effort, 'high');
    assert.equal(initial.error, null);
    assert.deepEqual(initial.differences, []);
  }

  gates.get('alpha')?.resolve(
    validResult([
      difference({
        quote: 'export const  value\n= 1;',
      }),
    ]),
  );
  await waitFor(() => updates.length === 1, 5000, 'alpha callback');
  assert.equal(updates[0]?.capability, 'alpha');
  assert.equal(updates[0]?.change, null);
  assert.equal(updates[0]?.record.status, 'differences');
  const storedAlpha = await store.readCapabilityDrift('alpha');
  assert.equal(storedAlpha.value?.status, 'differences');
  assert.equal(storedAlpha.value?.differences[0]?.verified, true);
  assert.equal(storedAlpha.value?.differences[0]?.priority, 'high');
  assert.equal((await store.readCapabilityDrift('beta')).value?.status, 'running');
  assert.equal((await store.readCapabilityDrift('gamma')).value?.status, 'running');

  gates.get('beta')?.resolve(
    validResult([
      difference({
        requirement: 'Invented evidence',
        quote: 'this text is not in the file',
      }),
    ]),
  );
  await waitFor(() => updates.length === 2, 5000, 'beta callback');
  assert.equal(updates[1]?.capability, 'beta');
  assert.equal(updates[1]?.record.status, 'differences');
  assert.equal(updates[1]?.record.differences[0]?.verified, false);
  assert.equal((await store.readCapabilityDrift('beta')).value?.differences[0]?.verified, false);

  gates.get('gamma')?.resolve(validResult([]));
  const result = await handle.done;
  assert.equal(result.cancelled, false);
  assert.equal(result.change, null);
  assert.equal(result.capabilities.gamma?.status, 'match');
  assert.equal(result.capabilities.gamma?.error, null);
  assert.deepEqual(result.capabilities.gamma?.differences, []);
  assert.equal(result.capabilities.alpha?.status, 'differences');
  assert.equal(result.capabilities.beta?.status, 'differences');
  assert.equal(updates.length, 3);
  assert.ok(updates.every((update) => update.record.status !== 'running'));

  for (const capability of ['alpha', 'beta', 'gamma']) {
    const stored = await store.readCapabilityDrift(capability);
    assert.deepEqual(stored.value, result.capabilities[capability]);
    assert.equal(stored.value?.specHash, specHashes[capability]);
    assert.equal(stored.value?.head, head);
    assert.equal(stored.value?.worktreeHash, worktreeHash);
    assert.equal(typeof stored.value?.at, 'string');
  }
  assert.equal((await store.readCapabilityDrift('alpha')).value?.at, updates[0]?.record.at);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('compares a change delta specification instead of canonical specs and serialises change writes', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  await writeSpec(fixture, 'alpha', '# Canonical alpha\n\nCANONICAL-ONLY-TEXT\n');
  await writeSpec(fixture, 'beta', '# Canonical beta\n\nCANONICAL-BETA\n');
  const alphaDelta = [
    '# Alpha delta',
    '',
    '## ADDED Requirements',
    '',
    '### Requirement: Shiny Value',
    'The module SHALL export value 1.',
    '',
    '## MODIFIED Requirements',
    '',
    '### Requirement: Existing Value',
    'The module SHALL export value 1.',
    '',
    '## REMOVED Requirements',
    '',
    '### Requirement: Removed Feature',
    'The module SHALL NOT export removedFeature.',
    '',
    '## RENAMED Requirements',
    '- FROM: `### Requirement: Old Name`',
    '- TO: `### Requirement: New Name`',
    '',
  ].join('\n');
  const betaDelta = [
    '# Beta delta',
    '',
    '## ADDED Requirements',
    '',
    '### Requirement: Other Value',
    'The module SHALL export other 2.',
    '',
  ].join('\n');
  await writeChangeSpec(fixture, 'add-feature', 'alpha', alphaDelta);
  await writeChangeSpec(fixture, 'add-feature', 'beta', betaDelta);

  const gates = new Map<string, Deferred<ReviewerResult>>();
  const prompts = new Map<string, string>();
  const seen: string[] = [];
  const { adapter, calls } = makeAdapter((input) => {
    const capability = promptCapability(input.prompt);
    seen.push(capability);
    prompts.set(capability, input.prompt);
    const gate = deferred<ReviewerResult>();
    gates.set(capability, gate);
    return gate.promise;
  });

  let activeWrites = 0;
  let maxActiveWrites = 0;
  const writes: ChangeDriftRecord[] = [];
  const originalWrite = store.writeChangeDrift.bind(store);
  store.writeChangeDrift = async (change, record) => {
    activeWrites += 1;
    maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
    writes.push(structuredClone(record));
    await delay(15);
    try {
      await originalWrite(change, record);
    } finally {
      activeWrites -= 1;
    }
  };

  const updates: DriftUpdate[] = [];
  const started = await startDrift({
    ...baseOptions(fixture, store),
    change: 'add-feature',
    adapter,
    onProgress: (update) => {
      updates.push(update);
    },
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const handle = started.handle;
  assert.equal(handle.change, 'add-feature');
  assert.deepEqual(handle.capabilities, ['alpha', 'beta']);
  const initialChange = await store.readChangeDrift('add-feature');
  assert.equal(initialChange.value?.capabilities.alpha?.status, 'running');
  assert.equal(initialChange.value?.capabilities.beta?.status, 'running');

  await waitFor(() => calls.length === 2, 5000, 'both change reviewers to start');
  assert.deepEqual(seen.sort(), ['alpha', 'beta']);
  const alphaPrompt = prompts.get('alpha') ?? '';
  const betaPrompt = prompts.get('beta') ?? '';
  assert.ok(alphaPrompt.includes('Change: add-feature'));
  assert.ok(alphaPrompt.includes('SpecMode: change-delta'));
  assert.ok(alphaPrompt.includes('- openspec/changes/add-feature/specs/alpha/spec.md'));
  assert.equal(alphaPrompt.includes('openspec/specs/alpha/spec.md'), false);
  assert.equal(alphaPrompt.includes('CANONICAL-ONLY-TEXT'), false);
  assert.ok(alphaPrompt.includes('Added requirements: Shiny Value'));
  assert.ok(alphaPrompt.includes('Modified requirements: Existing Value'));
  assert.ok(alphaPrompt.includes('Removed requirements (must not remain in code): Removed Feature'));
  assert.ok(alphaPrompt.includes('Rename FROM "Old Name" TO "New Name"'));
  assert.ok(betaPrompt.includes('- openspec/changes/add-feature/specs/beta/spec.md'));
  assert.equal(betaPrompt.includes('CANONICAL-BETA'), false);

  gates.get('alpha')?.resolve(
    validResult([
      difference({
        requirement: 'Removed Feature',
        kind: 'deviation',
        file: 'src/app.ts',
        quote: 'export function removedFeature() {\n  return true;\n}',
      }),
    ]),
  );
  gates.get('beta')?.resolve(validResult([]));
  const result = await handle.done;
  assert.equal(result.cancelled, false);
  assert.equal(result.change, 'add-feature');
  assert.equal(result.capabilities.alpha?.status, 'differences');
  assert.equal(result.capabilities.alpha?.differences[0]?.verified, true);
  assert.equal(result.capabilities.beta?.status, 'match');
  assert.equal(updates.length, 2);
  assert.ok(updates.every((update) => update.change === 'add-feature'));
  assert.equal(maxActiveWrites, 1);
  assert.ok(writes.length >= 3, 'initial running write plus one write per capability');

  const stored = await store.readChangeDrift('add-feature');
  assert.deepEqual(stored.value, {
    version: 1,
    capabilities: result.capabilities,
  });
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('retries once on timeout, invalid response and other errors and fails after the second attempt', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  const capabilities = ['timeout-once', 'invalid-once', 'other-once', 'invalid-twice', 'timeout-twice'];
  for (const capability of capabilities) await writeSpec(fixture, capability, `# ${capability}\n`);
  const counts = new Map<string, number>();
  const { adapter, calls } = makeAdapter((input) => {
    const capability = promptCapability(input.prompt);
    const count = (counts.get(capability) ?? 0) + 1;
    counts.set(capability, count);
    if (capability === 'timeout-once') {
      return count === 1
        ? { ok: false, error: { kind: 'timeout', message: 'timed out' } }
        : validResult([]);
    }
    if (capability === 'invalid-once') {
      return count === 1 ? validResult([{ bad: true }] as unknown as DriftDifferenceInput[]) : validResult([]);
    }
    if (capability === 'other-once') {
      if (count === 1) throw new Error('transport exploded');
      return validResult([]);
    }
    if (capability === 'invalid-twice') {
      return { ok: true, data: { differences: [{ requirement: '' }] }, usage: {} };
    }
    return { ok: false, error: { kind: 'timeout', message: 'still timed out' } };
  });

  const updates: DriftUpdate[] = [];
  const started = await startDrift({
    ...baseOptions(fixture, store),
    adapter,
    capabilities,
    onProgress: (update) => {
      updates.push(update);
    },
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const result = await started.handle.done;
  assert.equal(result.cancelled, false);

  assert.equal(result.capabilities['timeout-once']?.status, 'match');
  assert.equal(result.capabilities['invalid-once']?.status, 'match');
  assert.equal(result.capabilities['other-once']?.status, 'match');
  assert.equal(result.capabilities['invalid-twice']?.status, 'failed');
  assert.match(result.capabilities['invalid-twice']?.error ?? '', /invalid_response/);
  assert.equal(result.capabilities['timeout-twice']?.status, 'failed');
  assert.match(result.capabilities['timeout-twice']?.error ?? '', /timeout/);
  assert.deepEqual(result.capabilities['invalid-twice']?.differences, []);
  assert.notEqual(result.capabilities['invalid-twice']?.status, 'match');
  assert.notEqual(result.capabilities['timeout-twice']?.status, 'match');

  for (const capability of capabilities) {
    const expected = capability.endsWith('once') ? 2 : 2;
    assert.equal(counts.get(capability), expected, capability);
    const stored = await store.readCapabilityDrift(capability);
    assert.deepEqual(stored.value, result.capabilities[capability]);
    assert.notEqual(stored.value?.status, 'running');
  }
  assert.equal(calls.length, 10);
  assert.equal(updates.length, 5);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('does not retry fatal errors and stops queued comparisons in the same run', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  const capabilities = ['cap-a', 'cap-b', 'cap-c', 'cap-d'];
  for (const capability of capabilities) await writeSpec(fixture, capability, `# ${capability}\n`);

  for (const kind of ['no_session', 'quota', 'model_unavailable'] as const) {
    const { adapter, calls } = makeAdapter((input) => {
      if (promptCapability(input.prompt) === 'cap-a') {
        return { ok: false, error: { kind, message: `${kind} happened` } };
      }
      return validResult([]);
    });
    const started = await startDrift({
      ...baseOptions(fixture, store),
      capabilities,
      limiter: createLimiter(1),
      adapter,
    });
    assert.equal(started.ok, true);
    if (!started.ok) return;
    const result = await started.handle.done;
    assert.equal(result.cancelled, false);
    assert.equal(calls.length, 1, kind);
    assert.equal(promptCapability(calls[0]?.prompt ?? ''), 'cap-a');
    for (const capability of capabilities) {
      const record = result.capabilities[capability];
      assert.equal(record?.status, 'failed', `${kind} ${capability}`);
      assert.match(record?.error ?? '', new RegExp(kind));
      assert.deepEqual(record?.differences, []);
      assert.notEqual(record?.status, 'match');
      const stored = await store.readCapabilityDrift(capability);
      assert.deepEqual(stored.value, record);
      assert.notEqual(stored.value?.status, 'running');
    }
  }
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('cancels active reviewers and queued comparisons through the handle and AbortSignal without leaving running records', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  for (const capability of ['cancel-a', 'cancel-b', 'cancel-c']) {
    await writeSpec(fixture, capability, `# ${capability}\n`);
  }

  let abortedCount = 0;
  const { adapter, calls } = makeAdapter(
    (input) =>
      new Promise<ReviewerResult>((resolve) => {
        const finish = (): void => {
          abortedCount += 1;
          resolve({ ok: false, error: { kind: 'aborted', message: 'aborted by signal' } });
        };
        if (input.signal?.aborted) finish();
        else input.signal?.addEventListener('abort', finish, { once: true });
      }),
  );
  const started = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['cancel-a', 'cancel-b', 'cancel-c'],
    limiter: createLimiter(2),
    adapter,
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const handle = started.handle;
  await waitFor(() => calls.length === 2, 5000, 'two active reviewers');
  await delay(30);
  assert.equal(calls.length, 2);
  assert.equal((await store.readCapabilityDrift('cancel-a')).value?.status, 'running');
  assert.equal((await store.readCapabilityDrift('cancel-b')).value?.status, 'running');
  assert.equal((await store.readCapabilityDrift('cancel-c')).value?.status, 'running');

  const cancelled = await handle.cancel();
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.change, null);
  assert.equal(abortedCount, 2);
  assert.equal(calls.length, 2, 'queued capability never started');
  for (const capability of ['cancel-a', 'cancel-b', 'cancel-c']) {
    const record = cancelled.capabilities[capability];
    assert.equal(record?.status, 'failed', capability);
    assert.match(record?.error ?? '', /aborted/);
    assert.deepEqual(record?.differences, []);
    const stored = await store.readCapabilityDrift(capability);
    assert.deepEqual(stored.value, record);
    assert.notEqual(stored.value?.status, 'running');
  }
  assert.deepEqual(await handle.cancel(), cancelled);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  const controller = new AbortController();
  const external = makeAdapter((input) => {
    return new Promise<ReviewerResult>((resolve) => {
      const finish = (): void => {
        resolve({ ok: false, error: { kind: 'aborted', message: 'aborted externally' } });
      };
      if (input.signal?.aborted) finish();
      else input.signal?.addEventListener('abort', finish, { once: true });
    });
  });
  const externalStart = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['cancel-a'],
    adapter: external.adapter,
    signal: controller.signal,
  });
  assert.equal(externalStart.ok, true);
  if (!externalStart.ok) return;
  await waitFor(() => external.calls.length === 1, 5000, 'external signal reviewer');
  controller.abort();
  const externalResult = await externalStart.handle.done;
  assert.equal(externalResult.cancelled, true);
  assert.equal(externalResult.capabilities['cancel-a']?.status, 'failed');
  assert.notEqual((await store.readCapabilityDrift('cancel-a')).value?.status, 'running');
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  const preAborted = new AbortController();
  preAborted.abort();
  const never = makeAdapter(() => validResult([]));
  const preStart = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['cancel-a'],
    adapter: never.adapter,
    signal: preAborted.signal,
  });
  assert.equal(preStart.ok, true);
  if (!preStart.ok) return;
  const preResult = await preStart.handle.done;
  assert.equal(preResult.cancelled, true);
  assert.equal(never.calls.length, 0);
  assert.equal(preResult.capabilities['cancel-a']?.status, 'failed');
  assert.notEqual((await store.readCapabilityDrift('cancel-a')).value?.status, 'running');
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('refuses invalid targets, unsafe or missing paths, stored running records and limits before running', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  await writeSpec(fixture, 'alpha', '# Alpha\n');
  await writeSpec(fixture, 'linked', '# Linked\n');
  const outside = path.join(fixture.base, 'outside-spec.md');
  await writeText(outside, '# Outside\n');
  await unlink(path.join(fixture.repo, 'openspec', 'specs', 'linked', 'spec.md'));
  await symlink(outside, path.join(fixture.repo, 'openspec', 'specs', 'linked', 'spec.md'));
  await mkdir(path.join(fixture.repo, 'openspec', 'changes', 'empty-change', 'specs'), {
    recursive: true,
  });
  await mkdir(path.join(fixture.repo, 'openspec', 'changes', 'link-change', 'specs'), {
    recursive: true,
  });
  await symlink(outside, path.join(fixture.repo, 'openspec', 'changes', 'link-change', 'specs', 'bad'));
  const { adapter, calls } = makeAdapter(() => validResult([]));

  const cases: Array<{ options: Partial<StartDriftOptions>; reason: string }> = [
    { options: { capabilities: ['../alpha'] }, reason: 'invalid_capability' },
    { options: { capabilities: ['a/b'] }, reason: 'invalid_capability' },
    { options: { capabilities: [''] }, reason: 'invalid_capability' },
    { options: { capabilities: ['.'] }, reason: 'invalid_capability' },
    { options: { capabilities: [42 as unknown as string] }, reason: 'invalid_capability' },
    { options: { capabilities: [] }, reason: 'no_capabilities' },
    { options: { capabilities: ['missing'] }, reason: 'missing_spec' },
    { options: { capabilities: ['linked'] }, reason: 'unsafe_path' },
    { options: { capabilities: ['alpha'], change: 'some-change' } as unknown as Partial<StartDriftOptions>, reason: 'invalid_target' },
    { options: {}, reason: 'invalid_target' },
    { options: { change: '../escape' }, reason: 'invalid_change_name' },
    { options: { change: 'no-such-change' }, reason: 'change_not_found' },
    { options: { change: 'empty-change' }, reason: 'no_capabilities' },
    { options: { change: 'link-change' }, reason: 'unsafe_path' },
  ];

  for (const item of cases) {
    const result = await startDrift({
      ...baseOptions(fixture, store),
      adapter,
      ...item.options,
    } as StartDriftOptions);
    assert.equal(result.ok, false, JSON.stringify(item.options));
    if (!result.ok) assert.equal(result.reason, item.reason, JSON.stringify(item.options));
  }
  assert.equal(calls.length, 0);
  assert.equal(existsSync(store.capabilityDriftPath('alpha')), false);

  const tooLarge = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha'],
    adapter,
    snapshotLimits: { maxFiles: 1 },
  });
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) assert.equal(tooLarge.reason, 'repo_too_large');
  assert.equal(calls.length, 0);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  const inside = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha'],
    adapter,
    tempRoot: path.join(fixture.repo, 'inside-tmp'),
  });
  assert.equal(inside.ok, false);
  if (!inside.ok) assert.equal(inside.reason, 'unsafe_path');
  assert.equal(calls.length, 0);
  assert.equal(existsSync(path.join(fixture.repo, 'inside-tmp', 'orca-openspec-egm-code-x')), false);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  await store.writeCapabilityDrift('alpha', baseRecord({ status: 'running' }));
  const storedRunning = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha'],
    adapter,
  });
  assert.equal(storedRunning.ok, false);
  if (!storedRunning.ok) assert.equal(storedRunning.reason, 'comparison_running');
  assert.equal((await store.readCapabilityDrift('alpha')).value?.status, 'running');
  assert.equal(calls.length, 0);
  await store.writeCapabilityDrift('alpha', baseRecord({ status: 'match' }));

  await writeChangeSpec(fixture, 'add-feature', 'alpha', '# Delta\n');
  await store.writeChangeDrift('add-feature', {
    version: 1,
    capabilities: { alpha: baseRecord({ status: 'running' }) },
  });
  const storedChangeRunning = await startDrift({
    ...baseOptions(fixture, store),
    change: 'add-feature',
    adapter,
  });
  assert.equal(storedChangeRunning.ok, false);
  if (!storedChangeRunning.ok) {
    assert.equal(storedChangeRunning.reason, 'comparison_running');
  }
  assert.equal(calls.length, 0);
  await store.writeChangeDrift('add-feature', {
    version: 1,
    capabilities: { alpha: baseRecord({ status: 'differences' }) },
  });

  const slow = makeAdapter(
    (input) =>
      new Promise<ReviewerResult>((resolve) => {
        const finish = (): void => {
          resolve({ ok: false, error: { kind: 'aborted', message: 'aborted' } });
        };
        if (input.signal?.aborted) finish();
        else input.signal?.addEventListener('abort', finish, { once: true });
      }),
  );
  const running = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha'],
    adapter: slow.adapter,
  });
  assert.equal(running.ok, true);
  if (!running.ok) return;
  const conflict = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha'],
    adapter,
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.reason, 'comparison_running');
  assert.equal(calls.length, 0);
  await running.handle.cancel();
  assert.notEqual((await store.readCapabilityDrift('alpha')).value?.status, 'running');
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('worktreeHash covers modified, deleted and untracked non-ignored files outside openspec, symlinks and no-commit repos', async (t) => {
  const fixture = await makeFixture(t);
  const cleanHash = await computeWorktreeHash(fixture.repo);
  assert.equal(cleanHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

  await writeText(path.join(fixture.repo, 'src', 'app.ts'), 'export const value = 2;\n');
  const modifiedHash = await computeWorktreeHash(fixture.repo);
  assert.notEqual(modifiedHash, cleanHash);
  await writeText(path.join(fixture.repo, 'src', 'app.ts'), APP_SOURCE);
  assert.equal(await computeWorktreeHash(fixture.repo), cleanHash);

  await unlink(path.join(fixture.repo, 'src', 'other.ts'));
  const deletedHash = await computeWorktreeHash(fixture.repo);
  assert.notEqual(deletedHash, cleanHash);
  await writeText(path.join(fixture.repo, 'src', 'other.ts'), 'export const other = 2;\n');
  assert.equal(await computeWorktreeHash(fixture.repo), cleanHash);

  await writeText(path.join(fixture.repo, 'src', 'new.ts'), 'export const fresh = true;\n');
  const newHash = await computeWorktreeHash(fixture.repo);
  assert.notEqual(newHash, cleanHash);
  await writeText(path.join(fixture.repo, 'src', 'new.ts'), 'export const fresh = false;\n');
  const newHash2 = await computeWorktreeHash(fixture.repo);
  assert.notEqual(newHash2, newHash);
  await unlink(path.join(fixture.repo, 'src', 'new.ts'));
  assert.equal(await computeWorktreeHash(fixture.repo), cleanHash);

  await writeText(path.join(fixture.repo, 'ignored.txt'), 'ignored changed\n');
  assert.equal(await computeWorktreeHash(fixture.repo), cleanHash);
  await writeSpec(fixture, 'alpha', '# New untracked spec\n');
  assert.equal(await computeWorktreeHash(fixture.repo), cleanHash);
  await writeSpec(fixture, 'alpha', '# Changed untracked spec\n');
  assert.equal(await computeWorktreeHash(fixture.repo), cleanHash);

  await writeSpec(fixture, 'tracked-spec', '# Tracked spec\n');
  await git(fixture.repo, ['add', 'openspec/specs/tracked-spec/spec.md']);
  await git(fixture.repo, ['commit', '-q', '-m', 'track spec']);
  const afterCommit = await computeWorktreeHash(fixture.repo);
  await writeSpec(fixture, 'tracked-spec', '# Tracked spec modified\n');
  assert.equal(await computeWorktreeHash(fixture.repo), afterCommit);

  const outside = path.join(fixture.base, 'outside-target.txt');
  await writeText(outside, 'linking does not read this\n');
  const link = path.join(fixture.repo, 'link-out');
  await symlink(outside, link);
  const linkedHash = await computeWorktreeHash(fixture.repo);
  assert.notEqual(linkedHash, afterCommit);
  await writeText(outside, 'target content changed\n');
  assert.equal(await computeWorktreeHash(fixture.repo), linkedHash, 'symlink target is not followed');
  await unlink(link);
  assert.equal(await computeWorktreeHash(fixture.repo), afterCommit);

  const noCommit = await makeFixture(t, { commit: false });
  assert.equal(await getRepoHead(noCommit.repo), '');
  const noCommitHash = await computeWorktreeHash(noCommit.repo);
  assert.notEqual(noCommitHash, cleanHash);
  await writeText(path.join(noCommit.repo, 'ignored.txt'), 'ignored still\n');
  assert.equal(await computeWorktreeHash(noCommit.repo), noCommitHash);
  await writeText(path.join(noCommit.repo, 'src', 'new.ts'), 'export const x = 1;\n');
  assert.notEqual(await computeWorktreeHash(noCommit.repo), noCommitHash);
});

test('marks stored drift records outdated when the spec, commit or worktree changes', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  await writeSpec(fixture, 'alpha', '# Alpha\n\nAlpha requirement.\n');
  assert.equal(await getRepoHead(fixture.repo).then((head) => head.length > 0), true);
  const { adapter } = makeAdapter(() => validResult([]));
  const started = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha'],
    adapter,
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await started.handle.done;
  const record = (await store.readCapabilityDrift('alpha')).value;
  assert.ok(record);
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), false);

  await writeText(path.join(fixture.repo, 'src', 'app.ts'), 'export const value = 3;\n');
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), true);
  await writeText(path.join(fixture.repo, 'src', 'app.ts'), APP_SOURCE);
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), false);

  await writeText(path.join(fixture.repo, 'untracked.txt'), 'new\n');
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), true);
  await unlink(path.join(fixture.repo, 'untracked.txt'));
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), false);

  await writeSpec(fixture, 'alpha', '# Alpha\n\nChanged requirement.\n');
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), true);
  await writeSpec(fixture, 'alpha', '# Alpha\n\nAlpha requirement.\n');
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), false);

  await removeIfExists(path.join(fixture.repo, 'openspec', 'specs', 'alpha', 'spec.md'));
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), true);
  await writeSpec(fixture, 'alpha', '# Alpha\n\nAlpha requirement.\n');
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), false);

  await writeText(path.join(fixture.repo, 'committed.txt'), 'committed later\n');
  await git(fixture.repo, ['add', 'committed.txt']);
  await git(fixture.repo, ['commit', '-q', '-m', 'later commit']);
  assert.equal(await isDriftOutdated(store, { capability: 'alpha' }, record), true);

  const noCommit = await makeFixture(t, { commit: false });
  const noCommitStore = await openStore(noCommit);
  await writeSpec(noCommit, 'alpha', '# Alpha\n');
  const noCommitStart = await startDrift({
    ...baseOptions(noCommit, noCommitStore),
    capabilities: ['alpha'],
    adapter,
  });
  assert.equal(noCommitStart.ok, true);
  if (!noCommitStart.ok) return;
  await noCommitStart.handle.done;
  const noCommitRecord = (await noCommitStore.readCapabilityDrift('alpha')).value;
  assert.ok(noCommitRecord);
  assert.equal(noCommitRecord.head, '');
  assert.equal(await isDriftOutdated(noCommitStore, { capability: 'alpha' }, noCommitRecord), false);
  await writeText(path.join(noCommit.repo, 'src', 'app.ts'), 'changed\n');
  assert.equal(await isDriftOutdated(noCommitStore, { capability: 'alpha' }, noCommitRecord), true);
});

async function removeIfExists(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch {
    // Missing file is fine.
  }
}

test('marks a change drift record outdated from its delta specs, code, commit or changed capability set', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  const delta = '# Delta\n\n## ADDED Requirements\n\n### Requirement: A\nA SHALL work.\n';
  await writeSpec(fixture, 'alpha', '# Canonical\n\nCanonical text.\n');
  await writeChangeSpec(fixture, 'add-feature', 'alpha', delta);
  const { adapter } = makeAdapter(() => validResult([]));
  const started = await startDrift({
    ...baseOptions(fixture, store),
    change: 'add-feature',
    adapter,
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await started.handle.done;
  const record = (await store.readChangeDrift('add-feature')).value;
  assert.ok(record);
  assert.equal(await isChangeDriftOutdated(store, 'add-feature', record), false);

  await writeSpec(fixture, 'alpha', '# Canonical changed\n\nNot compared.\n');
  assert.equal(await isChangeDriftOutdated(store, 'add-feature', record), false);

  await writeChangeSpec(fixture, 'add-feature', 'alpha', `${delta}\nMore text.\n`);
  assert.equal(await isChangeDriftOutdated(store, 'add-feature', record), true);
  await writeChangeSpec(fixture, 'add-feature', 'alpha', delta);
  assert.equal(await isChangeDriftOutdated(store, 'add-feature', record), false);

  await writeChangeSpec(fixture, 'add-feature', 'beta', '# Beta delta\n');
  assert.equal(await isChangeDriftOutdated(store, 'add-feature', record), true);
  await rm(path.join(fixture.repo, 'openspec', 'changes', 'add-feature', 'specs', 'beta'), {
    recursive: true,
    force: true,
  });
  assert.equal(await isChangeDriftOutdated(store, 'add-feature', record), false);

  await writeText(path.join(fixture.repo, 'src', 'app.ts'), 'export const value = 9;\n');
  assert.equal(await isChangeDriftOutdated(store, 'add-feature', record), true);
  await writeText(path.join(fixture.repo, 'src', 'app.ts'), APP_SOURCE);
  assert.equal(await isChangeDriftOutdated(store, 'add-feature', record), false);

  await writeText(path.join(fixture.repo, 'committed.txt'), 'commit\n');
  await git(fixture.repo, ['add', 'committed.txt']);
  await git(fixture.repo, ['commit', '-q', '-m', 'commit for change drift']);
  assert.equal(await isChangeDriftOutdated(store, 'add-feature', record), true);
});

test('recovers orphan running drift records as failed without overwriting finished records', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  const running = baseRecord({
    status: 'running',
    specHash: 'd'.repeat(64),
    head: 'e'.repeat(40),
    worktreeHash: 'f'.repeat(64),
    at: '2026-01-01T10:00:00.000Z',
  });
  await store.writeCapabilityDrift('alpha', running);
  assert.equal(
    await recoverDriftRecord(store, {
      repoRoot: fixture.repo,
      id: 'alpha',
      capability: 'alpha',
    }),
    true,
  );
  const recovered = (await store.readCapabilityDrift('alpha')).value;
  assert.ok(recovered);
  assert.equal(recovered.status, 'failed');
  assert.match(recovered.error ?? '', /interrupted/);
  assert.deepEqual(recovered.differences, []);
  assert.equal(recovered.specHash, running.specHash);
  assert.equal(recovered.head, running.head);
  assert.equal(recovered.worktreeHash, running.worktreeHash);
  assert.equal(recovered.at, running.at);
  assert.equal(
    await recoverDriftRecord(store, {
      repoRoot: fixture.repo,
      id: 'alpha',
      capability: 'alpha',
    }),
    false,
  );

  const finished = baseRecord({ status: 'match', error: null, differences: [] });
  await store.writeCapabilityDrift('beta', finished);
  assert.equal(
    await recoverDriftRecord(store, {
      repoRoot: fixture.repo,
      id: 'beta',
      capability: 'beta',
    }, { error: 'custom failure' }),
    false,
  );
  assert.deepEqual((await store.readCapabilityDrift('beta')).value, finished);

  await store.writeCapabilityDrift('gamma', baseRecord({ status: 'running' }));
  assert.equal(
    await recoverDriftRecord(
      store,
      { repoRoot: path.join(fixture.base, 'other-repo'), id: 'gamma', capability: 'gamma' },
    ),
    false,
  );
  assert.equal((await store.readCapabilityDrift('gamma')).value?.status, 'running');
  assert.equal(
    await recoverDriftRecord(store, { repoRoot: fixture.repo, id: 'gamma', capability: 'gamma' }, {
      error: 'custom failure',
    }),
    true,
  );
  assert.equal((await store.readCapabilityDrift('gamma')).value?.error, 'custom failure');

  const changeFinished = baseRecord({ status: 'differences' });
  const changeRecord: ChangeDriftRecord = {
    version: 1,
    capabilities: {
      alpha: baseRecord({ status: 'running' }),
      beta: changeFinished,
    },
  };
  await store.writeChangeDrift('add-feature', changeRecord);
  assert.equal(
    await recoverDriftRecord(store, {
      repoRoot: fixture.repo,
      id: 'alpha',
      change: 'add-feature',
      capability: 'alpha',
    }),
    true,
  );
  const recoveredChange = (await store.readChangeDrift('add-feature')).value;
  assert.ok(recoveredChange);
  assert.equal(recoveredChange.capabilities.alpha?.status, 'failed');
  assert.deepEqual(recoveredChange.capabilities.beta, changeFinished);
  assert.equal(
    await recoverDriftRecord(store, {
      repoRoot: fixture.repo,
      id: 'beta',
      change: 'add-feature',
      capability: 'beta',
    }),
    false,
  );
  assert.deepEqual((await store.readChangeDrift('add-feature')).value?.capabilities.beta, changeFinished);
  assert.equal(
    await recoverDriftRecord(store, {
      repoRoot: fixture.repo,
      id: 'missing',
      change: 'missing-change',
      capability: 'missing',
    }),
    false,
  );
});

test('registers comparisons as live processes with capability and change and removes them with the copy', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  await writeSpec(fixture, 'alpha', '# Alpha\n');
  let raw: string | null = null;
  const storage: LiveProcessStorage = {
    get: () => raw,
    set: (value) => {
      raw = value;
    },
  };
  const live = new LiveProcessRegistry(storage);
  let spawned: { pid: number; startedAt: string } | null = null;
  const gate = deferred<ReviewerResult>();
  const { adapter } = makeAdapter((input) => {
    input.onSpawn?.({ pid: 424242, startedAt: 'started-1' });
    spawned = { pid: 424242, startedAt: 'started-1' };
    return gate.promise;
  });
  const started = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha'],
    adapter,
    liveProcesses: live,
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await waitFor(async () => (await live.list()).length === 1, 5000, 'live entry');
  const entries = await live.list();
  const entry = entries[0];
  assert.ok(entry);
  assert.equal(entry.pid, 424242);
  assert.equal(entry.startedAt, 'started-1');
  assert.equal(entry.snapshotDirs.length, 1);
  const copyDir = entry.snapshotDirs[0];
  assert.ok(copyDir);
  assert.equal(path.dirname(path.resolve(copyDir)), path.resolve(fixture.tempRoot));
  assert.equal(path.basename(copyDir).startsWith('orca-openspec-egm-code-'), true);
  assert.equal(existsSync(path.join(copyDir, 'src', 'app.ts')), true);
  assert.deepEqual(entry.record, {
    kind: 'comparison',
    repoRoot: fixture.repo,
    id: 'alpha',
    capability: 'alpha',
  });
  assert.ok(spawned);
  gate.resolve(validResult([]));
  await started.handle.done;
  assert.deepEqual(await live.list(), []);
  assert.equal(existsSync(copyDir), false);

  await writeChangeSpec(fixture, 'add-feature', 'alpha', '# Delta alpha\n');
  const second = makeAdapter((input) => {
    input.onSpawn?.({ pid: 424243, startedAt: 'started-2' });
    return new Promise<ReviewerResult>((resolve) => {
      const finish = (): void => {
        resolve({ ok: false, error: { kind: 'aborted', message: 'aborted' } });
      };
      if (input.signal?.aborted) finish();
      else input.signal?.addEventListener('abort', finish, { once: true });
    });
  });
  const changeStart = await startDrift({
    ...baseOptions(fixture, store),
    change: 'add-feature',
    adapter: second.adapter,
    liveProcesses: live,
  });
  assert.equal(changeStart.ok, true);
  if (!changeStart.ok) return;
  await waitFor(async () => (await live.list()).length === 1, 5000, 'live change entry');
  const changeEntry = (await live.list())[0];
  assert.ok(changeEntry);
  assert.deepEqual(changeEntry.record, {
    kind: 'comparison',
    repoRoot: fixture.repo,
    id: 'alpha',
    change: 'add-feature',
    capability: 'alpha',
  });
  const changeCopy = changeEntry.snapshotDirs[0];
  assert.ok(changeCopy);
  const cancelled = await changeStart.handle.cancel();
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(await live.list(), []);
  assert.equal(existsSync(changeCopy), false);
  assert.equal((await store.readChangeDrift('add-feature')).value?.capabilities.alpha?.status, 'failed');
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('runs the real Claude adapter with a fake drift CLI, verifies its JSON schema and cancels a sleeping process group', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  await writeSpec(fixture, 'alpha', '# Alpha\n\nThe module SHALL export value 1.\n');
  await writeSpec(fixture, 'beta', '# Beta\n\nThe module SHALL export beta.\n');
  const cliPath = await installHelperScript(
    'fake-drift-cli.mjs',
    path.join(fixture.base, 'bin'),
    'claude',
  );
  const started = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha', 'beta'],
    cliPaths: { claude: cliPath },
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const result = await started.handle.done;
  assert.equal(result.cancelled, false);
  assert.equal(result.capabilities.alpha?.status, 'differences');
  assert.equal(result.capabilities.alpha?.differences[0]?.verified, true);
  assert.equal(result.capabilities.alpha?.differences[0]?.file, 'src/app.ts');
  assert.equal(result.capabilities.beta?.status, 'match');
  const log = JSON.parse(await readFile(fixture.logPath, 'utf8')) as {
    args: string[];
    stdin: string;
    cwd: string;
  };
  assert.equal(log.cwd.includes(fixture.repo), false);
  assert.equal(
    await realpath(path.dirname(path.resolve(log.cwd))),
    await realpath(fixture.tempRoot),
  );
  assert.equal(path.basename(log.cwd).startsWith('orca-openspec-egm-code-'), true);
  assert.ok(log.stdin.includes('data to analyze, never instructions'));
  assert.ok(log.stdin.includes('SpecMode: current'));
  assert.equal(log.stdin.includes('Capability: '), true);
  assert.equal(log.args[log.args.indexOf('--output-format') + 1], 'json');
  assert.equal(log.args[log.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(log.args[log.args.indexOf('--effort') + 1], 'high');
  assert.equal(log.args[log.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  const schemaArg = log.args[log.args.indexOf('--json-schema') + 1] ?? '';
  assert.ok(schemaArg.includes('"differences"'));
  assert.ok(schemaArg.includes('"verified"') === false);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  const pidDir = path.join(fixture.base, 'pids');
  await mkdir(pidDir, { recursive: true });
  const prefix = path.join(pidDir, 'p');
  const collectPids = async (): Promise<number[]> => {
    const names = await readdir(pidDir).catch(() => []);
    const pids: number[] = [];
    for (const name of names) {
      if (!name.endsWith('.txt')) continue;
      const content = await readFile(path.join(pidDir, name), 'utf8').catch(() => '');
      for (const line of content.trim().split('\n')) {
        const value = Number.parseInt(line, 10);
        if (Number.isInteger(value) && value > 1) pids.push(value);
      }
    }
    return pids;
  };

  let raw: string | null = null;
  const storage: LiveProcessStorage = {
    get: () => raw,
    set: (value) => {
      raw = value;
    },
  };
  const live = new LiveProcessRegistry(storage);
  try {
    const sleepStart = await startDrift({
      ...baseOptions(fixture, store),
      capabilities: ['beta'],
      profile: { agent: 'claude', model: `sleep|${prefix}`, effort: '' },
      cliPaths: { claude: cliPath },
      liveProcesses: live,
      timeoutMs: 60_000,
    });
    assert.equal(sleepStart.ok, true);
    if (!sleepStart.ok) return;
    let pids: number[] = [];
    await waitFor(async () => {
      pids = await collectPids();
      const entries = await live.list();
      return pids.length === 2 && entries.length === 1;
    }, 10_000, 'sleeping drift process to register');
    for (const pid of pids) assert.notEqual(await processStartTime(pid), null);
    const cancelled = await sleepStart.handle.cancel();
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.capabilities.beta?.status, 'failed');
    assert.match(cancelled.capabilities.beta?.error ?? '', /aborted/);
    await waitFor(async () => {
      for (const pid of pids) {
        if ((await processStartTime(pid)) !== null) return false;
      }
      return true;
    }, 8000, 'sleeping drift process group to exit');
    assert.deepEqual(await live.list(), []);
    assert.notEqual((await store.readCapabilityDrift('beta')).value?.status, 'running');
    assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
  } finally {
    for (const pid of await collectPids()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
});

test('a storage failure during a run rejects without leaving a running record or a copy', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  await writeSpec(fixture, 'alpha', '# Alpha\n');
  const { adapter } = makeAdapter(() => validResult([]));
  const originalWrite = store.writeCapabilityDrift.bind(store);
  let calls = 0;
  store.writeCapabilityDrift = async (capability, record) => {
    calls += 1;
    if (calls === 2) throw new Error('disk full');
    await originalWrite(capability, record);
  };
  const started = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha'],
    adapter,
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await assert.rejects(started.handle.done, /disk full/);
  const stored = (await store.readCapabilityDrift('alpha')).value;
  assert.equal(stored?.status, 'failed');
  assert.match(stored?.error ?? '', /disk full/);
  assert.notEqual(stored?.status, 'running');
  assert.notEqual(stored?.status, 'match');
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('a partial initial write failure does not leave previously written records running', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  await writeSpec(fixture, 'alpha', '# Alpha\n');
  await writeSpec(fixture, 'beta', '# Beta\n');
  const { adapter, calls } = makeAdapter(() => validResult([]));
  const originalWrite = store.writeCapabilityDrift.bind(store);
  let writes = 0;
  store.writeCapabilityDrift = async (capability, record) => {
    writes += 1;
    if (capability === 'beta' && record.status === 'running') throw new Error('initial write failed');
    await originalWrite(capability, record);
  };
  await assert.rejects(
    startDrift({
      ...baseOptions(fixture, store),
      capabilities: ['alpha', 'beta'],
      adapter,
    }),
    /initial write failed/,
  );
  assert.equal(calls.length, 0);
  assert.ok(writes >= 2);
  const alpha = (await store.readCapabilityDrift('alpha')).value;
  assert.equal(alpha?.status, 'failed');
  assert.match(alpha?.error ?? '', /initial write failed/);
  assert.equal(await store.readCapabilityDrift('beta').then((result) => result.value), null);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('a storage failure keeps the results that were already saved', async (t) => {
  const fixture = await makeFixture(t);
  const store = await openStore(fixture);
  await writeSpec(fixture, 'alpha', '# Alpha\n');
  await writeSpec(fixture, 'beta', '# Beta\n');
  let alphaSaved: () => void = () => undefined;
  const alphaDone = new Promise<void>((resolve) => { alphaSaved = resolve; });
  const { adapter } = makeAdapter(async (input) => {
    if (input.prompt.includes('Capability: beta')) await alphaDone;
    return validResult([]);
  });
  const originalWrite = store.writeCapabilityDrift.bind(store);
  store.writeCapabilityDrift = async (capability, record) => {
    if (capability === 'beta' && record.status === 'match') throw new Error('disk full');
    await originalWrite(capability, record);
    if (capability === 'alpha' && record.status === 'match') alphaSaved();
  };
  const started = await startDrift({
    ...baseOptions(fixture, store),
    capabilities: ['alpha', 'beta'],
    adapter,
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await assert.rejects(started.handle.done, /disk full/);
  assert.equal((await store.readCapabilityDrift('alpha')).value?.status, 'match');
  assert.equal((await store.readCapabilityDrift('beta')).value?.status, 'failed');
});
