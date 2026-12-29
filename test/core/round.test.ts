import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { reviewerFindingKey, makeCheckFinding, reviewerId } from '../../src/core/findings.ts';
import { LiveProcessRegistry, type LiveProcessStorage } from '../../src/core/live-processes.ts';
import { computePlan } from '../../src/core/plan.ts';
import { processStartTime, run } from '../../src/core/process.ts';
import {
  DEFAULT_MAX_CONCURRENT,
  LimiterAbortError,
  createLimiter,
  sharedLimiter,
} from '../../src/core/queue.ts';
import { DEFAULT_REVIEW_TIMEOUT_MS, resumeRound, reviewersForMode, startRound } from '../../src/core/round.ts';
import type {
  ResumeRoundOptions,
  RoundHandle,
  StartRoundOptions,
} from '../../src/core/round.ts';
import { Store, type RoundRecord, type ReviewerRecord } from '../../src/core/store.ts';
import type { ReviewerAdapter, ReviewerInput, ReviewerResult } from '../../src/core/reviewers/types.ts';
import { installHelperScript } from '../helpers/scripts.ts';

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

interface Fixture {
  base: string;
  repo: string;
  change: string;
  changeDir: string;
  store: Store;
  tempRoot: string;
  vendorRoot: string;
  promptsDir: string;
  planHash: string;
}

async function writeText(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

async function makeFixture(t: TestContext, change = 'demo'): Promise<Fixture> {
  const base = await mkdtemp(path.join(tmpdir(), 'orca-egm-round-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const tempRoot = path.join(base, 'tmp');
  const vendorRoot = path.join(base, 'vendor');
  const promptsDir = path.join(base, 'prompts');
  await mkdir(repo, { recursive: true });
  await mkdir(tempRoot, { recursive: true });
  const git = await run('git', ['-C', repo, 'init', '-q']);
  assert.equal(git.failure, null);
  assert.equal(git.code, 0);

  await writeText(path.join(repo, 'README.md'), '# Fixture\n');
  await writeText(path.join(repo, 'src', 'app.ts'), 'export const value = 1;\n');
  await writeText(
    path.join(repo, 'openspec', 'specs', change, 'spec.md'),
    '## Base\nBase requirement text.\n',
  );
  const changeDir = path.join(repo, 'openspec', 'changes', change);
  await writeText(path.join(changeDir, 'proposal.md'), '# Proposal\n\nProposal quote for review.\n');
  await writeText(path.join(changeDir, 'design.md'), '# Design\n\nDesign quote for review.\n');
  await writeText(path.join(changeDir, 'tasks.md'), '# Tasks\n- [ ] 1.1 Do the work\n');
  await writeText(path.join(changeDir, '.openspec.yaml'), 'schema: spec-driven\n');
  await writeText(
    path.join(changeDir, 'specs', change, 'spec.md'),
    '# Delta\n\nDelta requirement text.\n',
  );

  const roles = [
    'zoom_out',
    'inventive_catalyst',
    'comprehension',
    'design_critic',
    'style',
    'implementation_readiness',
    'codebase_details',
  ];
  for (const role of roles) {
    await writeText(path.join(vendorRoot, 'agents', `${role}.md`), `ROLE ${role}\n`);
  }
  const standards = ['zoom-out', 'feature-spec', 'implementation-readiness'];
  for (const standard of standards) {
    await writeText(
      path.join(vendorRoot, 'resources', 'document_standards', `${standard}-standard.md`),
      `STANDARD ${standard}\n`,
    );
  }
  await writeText(path.join(promptsDir, 'review-output.md'), 'OUTPUT review-output\n');

  const store = await Store.open(repo);
  const planHash = computePlan(changeDir).planHash;
  return { base, repo, change, changeDir, store, tempRoot, vendorRoot, promptsDir, planHash };
}

function startOptions(
  fixture: Fixture,
  mode: 'quick' | 'full',
  overrides: Partial<StartRoundOptions> = {},
): StartRoundOptions {
  return {
    store: fixture.store,
    change: fixture.change,
    changeDir: fixture.changeDir,
    vendorRoot: fixture.vendorRoot,
    promptsDir: fixture.promptsDir,
    planHash: fixture.planHash,
    mode,
    profile: { agent: 'claude', model: 'sonnet', effort: 'high' },
    tempRoot: fixture.tempRoot,
    limiter: createLimiter(3),
    timeoutMs: 5000,
    ...overrides,
  };
}

function resumeOptions(
  fixture: Fixture,
  roundId: string,
  overrides: Partial<ResumeRoundOptions> = {},
): ResumeRoundOptions {
  return {
    store: fixture.store,
    change: fixture.change,
    changeDir: fixture.changeDir,
    vendorRoot: fixture.vendorRoot,
    promptsDir: fixture.promptsDir,
    roundId,
    tempRoot: fixture.tempRoot,
    limiter: createLimiter(3),
    timeoutMs: 5000,
    ...overrides,
  };
}

function promptRole(prompt: string): string {
  const match = /^ROLE (\S+)/m.exec(prompt);
  return match?.[1] ?? 'unknown';
}

function promptSectionPaths(prompt: string, heading: string): string[] {
  const marker = `${heading}:\n`;
  const start = prompt.indexOf(marker);
  if (start < 0) return [];
  const rest = prompt.slice(start + marker.length);
  const end = rest.indexOf('\n\n');
  const block = end < 0 ? rest : rest.slice(0, end);
  return block
    .split('\n')
    .map((line) => (line.startsWith('- ') ? line.slice(2) : ''))
    .filter((line) => line.length > 0 && line !== '(none)');
}

function promptActive(prompt: string): string[] {
  return promptSectionPaths(prompt, 'ActiveScopeFiles');
}

function promptContext(prompt: string): string[] {
  return promptSectionPaths(prompt, 'ReadOnlyContextFiles');
}

function promptKey(prompt: string): string {
  const role = promptRole(prompt);
  let stage = 'unknown';
  if (role === 'zoom_out' || role === 'inventive_catalyst') stage = 'overview';
  else if (role === 'comprehension') stage = 'comprehension';
  else if (role === 'design_critic') stage = 'critique';
  else if (role === 'style') {
    stage = promptActive(prompt).some((file) => file.endsWith('/tasks.md'))
      ? 'preparation'
      : 'critique';
  } else if (role === 'implementation_readiness' || role === 'codebase_details') {
    stage = 'preparation';
  }
  return `${stage}:${role}`;
}

interface FindingInput {
  severity: 'blocker' | 'major' | 'nit';
  file: string;
  quote: string;
  problem: string;
  suggestion: string;
}

function validResponse(
  input: ReviewerInput,
  summary = 'ok',
  findings: FindingInput[] = [],
): ReviewerResult {
  const data: Record<string, unknown> = { summary, findings };
  if (promptRole(input.prompt) === 'comprehension') {
    data.whatThisProposes = 'It proposes a plugin.';
    data.howTheSystemWorks = 'It runs reviewers on a copy.';
  }
  return {
    ok: true,
    data,
    usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.002 },
  };
}

interface AdapterFixture {
  adapter: ReviewerAdapter;
  calls: ReviewerInput[];
}

function makeAdapter(
  handler: (input: ReviewerInput, calls: readonly ReviewerInput[]) => ReviewerResult | Promise<ReviewerResult>,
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

function fastAdapter(handler?: (input: ReviewerInput, calls: readonly ReviewerInput[]) => ReviewerResult): AdapterFixture {
  return makeAdapter(handler ?? ((input) => validResponse(input)));
}

async function snapshotLeftovers(tempRoot: string): Promise<string[]> {
  const names = await readdir(tempRoot);
  return names.filter((name) => name.startsWith('orca-openspec-egm-'));
}

function reviewerByKey(round: RoundRecord, key: string): ReviewerRecord {
  const record = round.reviewers.find(
    (reviewer) => `${reviewer.stage}:${reviewer.name}` === key,
  );
  assert.ok(record, `missing reviewer ${key}`);
  return record;
}

test('limiter is FIFO, caps concurrency and removes aborted waiters', async () => {
  const limiter = createLimiter(2);
  assert.equal(limiter.limit, 2);
  const started: number[] = [];
  const gates = new Map<number, () => void>();
  const task = (id: number): Promise<void> =>
    limiter.run(
      () =>
        new Promise<void>((resolve) => {
          started.push(id);
          gates.set(id, resolve);
        }),
    );

  const p1 = task(1);
  const p2 = task(2);
  const p3 = task(3);
  const p4 = task(4);
  await waitFor(() => started.length === 2);
  assert.deepEqual(started, [1, 2]);
  assert.equal(limiter.active, 2);
  assert.equal(limiter.waiting, 2);

  const controller = new AbortController();
  const p5 = taskWithSignal(limiter, 5, controller.signal, started, gates);
  controller.abort();
  await assert.rejects(p5, (error: unknown) => error instanceof LimiterAbortError);
  assert.equal(limiter.waiting, 2);

  gates.get(1)?.();
  await p1;
  await waitFor(() => started.length === 3);
  assert.deepEqual(started, [1, 2, 3]);
  gates.get(2)?.();
  await p2;
  await waitFor(() => started.length === 4);
  assert.deepEqual(started, [1, 2, 3, 4]);
  gates.get(3)?.();
  gates.get(4)?.();
  await Promise.all([p3, p4]);
  assert.equal(limiter.active, 0);
  assert.equal(limiter.waiting, 0);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(limiter.acquire(alreadyAborted.signal), LimiterAbortError);

  assert.equal(DEFAULT_MAX_CONCURRENT, 3);
  assert.equal(sharedLimiter.limit, 3);
});

function taskWithSignal(
  limiter: ReturnType<typeof createLimiter>,
  id: number,
  signal: AbortSignal,
  started: number[],
  gates: Map<number, () => void>,
): Promise<void> {
  return limiter.run(
    () =>
      new Promise<void>((resolve) => {
        started.push(id);
        gates.set(id, resolve);
      }),
    signal,
  );
}

test('quick mode runs two reviewers in EGM order and comprehension sees only the plan copy', async (t) => {
  const fixture = await makeFixture(t);
  const seen = new Map<string, { hasCode: boolean; hasProposal: boolean; hasCanonical: boolean }>();
  const { adapter, calls } = makeAdapter((input) => {
    seen.set(promptKey(input.prompt), {
      hasCode: existsSync(path.join(input.cwd, 'src', 'app.ts')),
      hasProposal: existsSync(
        path.join(input.cwd, 'openspec', 'changes', 'demo', 'proposal.md'),
      ),
      hasCanonical: existsSync(path.join(input.cwd, 'openspec', 'specs', 'demo', 'spec.md')),
    });
    return validResponse(input, 'checked');
  });
  const result = await startRound(
    startOptions(fixture, 'quick', {
      adapter,
      timeoutMs: 12_345,
      profile: { agent: 'claude', model: 'sonnet', effort: 'high' },
    }),
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const round = await result.handle.done;

  assert.deepEqual(
    reviewersForMode('quick').map((spec) => `${spec.stage}:${spec.name}`),
    ['comprehension:comprehension', 'critique:design_critic'],
  );
  assert.equal(round.status, 'finished');
  assert.deepEqual(
    round.reviewers.map((reviewer) => `${reviewer.stage}:${reviewer.name}`),
    ['comprehension:comprehension', 'critique:design_critic'],
  );
  for (const reviewer of round.reviewers) {
    assert.equal(reviewer.status, 'finished');
    assert.equal(reviewer.cli, 'claude');
    assert.equal(reviewer.model, 'sonnet');
    assert.equal(reviewer.effort, 'high');
    assert.equal(reviewer.error, null);
    assert.equal(reviewer.summary, 'checked');
    assert.deepEqual(reviewer.usage, { inputTokens: 10, outputTokens: 4, costUsd: 0.002 });
  }
  const comprehension = reviewerByKey(round, 'comprehension:comprehension');
  assert.equal(comprehension.whatThisProposes, 'It proposes a plugin.');
  assert.equal(comprehension.howTheSystemWorks, 'It runs reviewers on a copy.');
  assert.equal(typeof round.startedAt, 'string');
  assert.equal(typeof round.finishedAt, 'string');

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => promptKey(call.prompt)), [
    'comprehension:comprehension',
    'critique:design_critic',
  ]);
  const comprehensionCall = calls[0];
  const criticCall = calls[1];
  assert.ok(comprehensionCall && criticCall);
  assert.equal(comprehensionCall.timeoutMs, 12_345);
  assert.equal(comprehensionCall.model, 'sonnet');
  assert.equal(comprehensionCall.effort, 'high');
  assert.equal(JSON.stringify(comprehensionCall.schema).includes('whatThisProposes'), true);
  assert.equal(JSON.stringify(criticCall.schema).includes('whatThisProposes'), false);
  assert.notEqual(comprehensionCall.cwd, criticCall.cwd);
  assert.deepEqual(seen.get('comprehension:comprehension'), {
    hasCode: false,
    hasProposal: true,
    hasCanonical: true,
  });
  assert.deepEqual(seen.get('critique:design_critic'), {
    hasCode: true,
    hasProposal: true,
    hasCanonical: true,
  });

  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
  const stored = await fixture.store.readRound(fixture.change, round.id);
  assert.equal(stored.value?.status, 'finished');
  assert.equal(DEFAULT_REVIEW_TIMEOUT_MS, 600_000);
});

test('full mode runs eight reviewers in EGM order with at most three at once and builds scoped prompts', async (t) => {
  const fixture = await makeFixture(t);
  const pending: { input: ReviewerInput; gate: Deferred<ReviewerResult>; hasCode: boolean }[] = [];
  let active = 0;
  let maxActive = 0;
  const adapter: ReviewerAdapter = {
    cli: 'claude',
    review: async (input) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const gate = deferred<ReviewerResult>();
      pending.push({
        input,
        gate,
        hasCode: existsSync(path.join(input.cwd, 'src', 'app.ts')),
      });
      try {
        return await gate.promise;
      } finally {
        active -= 1;
      }
    },
  };
  const result = await startRound(startOptions(fixture, 'full', { adapter }));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const handle = result.handle;
  assert.equal(reviewersForMode('full').length, 8);
  assert.equal(handle.record.reviewers.length, 8);

  const expectedKeys = [
    'overview:zoom_out',
    'overview:inventive_catalyst',
    'comprehension:comprehension',
    'critique:design_critic',
    'critique:style',
    'preparation:implementation_readiness',
    'preparation:codebase_details',
    'preparation:style',
  ];

  await waitFor(() => pending.length === 3, 5000, 'three reviewers to start');
  await delay(40);
  assert.equal(pending.length, 3);
  assert.equal(maxActive, 3);
  assert.deepEqual(
    pending.map((item) => promptKey(item.input.prompt)),
    expectedKeys.slice(0, 3),
  );

  for (let index = 0; index < 8; index += 1) {
    await waitFor(() => pending.length > index, 5000, `reviewer ${String(index)} to start`);
    const current = pending[index];
    assert.ok(current);
    assert.equal(promptKey(current.input.prompt), expectedKeys[index]);
    current.gate.resolve(validResponse(current.input, `summary-${String(index)}`));
    if (index < 7) {
      await waitFor(() => pending.length > index + 1, 5000, `reviewer ${String(index + 1)} to start`);
    }
  }
  const round = await handle.done;
  assert.equal(round.status, 'finished');
  assert.equal(round.reviewers.every((reviewer) => reviewer.status === 'finished'), true);
  assert.equal(pending.length, 8);
  assert.equal(maxActive, 3);

  const styleRecords = round.reviewers.filter((reviewer) => reviewer.name === 'style');
  assert.deepEqual(
    styleRecords.map((reviewer) => reviewer.stage),
    ['critique', 'preparation'],
  );

  const featureActive = [
    'openspec/changes/demo/design.md',
    'openspec/changes/demo/proposal.md',
    'openspec/changes/demo/specs/demo/spec.md',
  ];
  const featureContext = ['openspec/specs/demo/spec.md'];
  const allActive = [
    'openspec/changes/demo/.openspec.yaml',
    'openspec/changes/demo/design.md',
    'openspec/changes/demo/proposal.md',
    'openspec/changes/demo/specs/demo/spec.md',
    'openspec/changes/demo/tasks.md',
  ];
  const prepActive = ['openspec/changes/demo/tasks.md'];
  const prepContext = [
    'openspec/changes/demo/.openspec.yaml',
    'openspec/changes/demo/design.md',
    'openspec/changes/demo/proposal.md',
    'openspec/changes/demo/specs/demo/spec.md',
    'openspec/specs/demo/spec.md',
  ];

  for (const item of pending) {
    const key = promptKey(item.input.prompt);
    const prompt = item.input.prompt;
    const roleIndex = prompt.indexOf(`ROLE ${promptRole(prompt)}`);
    const modeIndex = prompt.indexOf('Mode: REVIEW');
    const activeIndex = prompt.indexOf('ActiveScopeFiles:');
    const outputIndex = prompt.indexOf('OUTPUT review-output');
    assert.equal(roleIndex, 0, `${key} role first`);
    assert.ok(modeIndex > roleIndex, `${key} has Mode: REVIEW`);
    assert.ok(activeIndex > modeIndex, `${key} scope after Mode`);
    assert.ok(outputIndex > activeIndex, `${key} output last`);

    if (key === 'overview:zoom_out') {
      const standardIndex = prompt.indexOf('STANDARD zoom-out');
      assert.ok(standardIndex > roleIndex && standardIndex < modeIndex);
    } else if (key === 'critique:design_critic') {
      const standardIndex = prompt.indexOf('STANDARD feature-spec');
      assert.ok(standardIndex > roleIndex && standardIndex < modeIndex);
    } else if (key === 'preparation:implementation_readiness' || key === 'preparation:codebase_details') {
      const standardIndex = prompt.indexOf('STANDARD implementation-readiness');
      assert.ok(standardIndex > roleIndex && standardIndex < modeIndex);
    } else {
      assert.equal(prompt.includes('STANDARD '), false, `${key} has no standard`);
    }

    if (key === 'comprehension:comprehension') {
      assert.deepEqual(promptActive(prompt), allActive);
      assert.deepEqual(promptContext(prompt), featureContext);
      assert.equal(item.hasCode, false);
    } else if (key.startsWith('preparation:')) {
      assert.deepEqual(promptActive(prompt), prepActive);
      assert.deepEqual(promptContext(prompt), prepContext);
      assert.equal(item.hasCode, true);
    } else {
      assert.deepEqual(promptActive(prompt), featureActive);
      assert.deepEqual(promptContext(prompt), featureContext);
      assert.equal(item.hasCode, true);
    }
  }
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('the limiter can be shared across concurrent rounds', async (t) => {
  const fixture = await makeFixture(t);
  const limiter = createLimiter(3);
  const pending: { input: ReviewerInput; gate: Deferred<ReviewerResult> }[] = [];
  let active = 0;
  let maxActive = 0;
  const adapter: ReviewerAdapter = {
    cli: 'claude',
    review: async (input) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const gate = deferred<ReviewerResult>();
      pending.push({ input, gate });
      try {
        return await gate.promise;
      } finally {
        active -= 1;
      }
    },
  };
  const first = await startRound(startOptions(fixture, 'quick', { adapter, limiter }));
  assert.equal(first.ok, true);
  const second = await startRound(startOptions(fixture, 'quick', { adapter, limiter }));
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.reason, 'round_running');
  // A different change in the same repository can run concurrently.
  const changeDir2 = path.join(fixture.repo, 'openspec', 'changes', 'other');
  await writeText(path.join(changeDir2, 'proposal.md'), '# Other\n\nOther quote.\n');
  await writeText(path.join(changeDir2, 'design.md'), '# Other design\n');
  await writeText(path.join(changeDir2, 'tasks.md'), '# Tasks\n- [ ] 1.1 x\n');
  await writeText(path.join(changeDir2, '.openspec.yaml'), 'schema: spec-driven\n');
  await writeText(path.join(changeDir2, 'specs', 'other', 'spec.md'), '# Delta\n');
  const otherHash = computePlan(changeDir2).planHash;
  const other = await startRound(
    startOptions(fixture, 'quick', {
      adapter,
      limiter,
      change: 'other',
      changeDir: changeDir2,
      planHash: otherHash,
    }),
  );
  assert.equal(other.ok, true);
  if (!first.ok || !other.ok) return;

  await waitFor(() => pending.length === 3, 5000, 'shared limiter to fill');
  await delay(30);
  assert.equal(pending.length, 3);
  assert.equal(maxActive, 3);

  for (let index = 0; index < 4; index += 1) {
    await waitFor(() => pending.length > index, 5000, `call ${String(index)}`);
    const item = pending[index];
    assert.ok(item);
    item.gate.resolve(validResponse(item.input));
  }
  const [roundOne, roundTwo] = await Promise.all([first.handle.done, other.handle.done]);
  assert.equal(roundOne.status, 'finished');
  assert.equal(roundTwo.status, 'finished');
  assert.equal(pending.length, 4);
  assert.equal(maxActive, 3);
});

test('stores automatic checks as history and verifies quotes from the copied plan', async (t) => {
  const fixture = await makeFixture(t);
  const check = makeCheckFinding({
    code: 'missing_requirement',
    object: 'demo',
    severity: 'major',
    file: 'tasks.md',
    problem: 'A requirement is missing',
  });
  const { adapter } = fastAdapter((input) => {
    if (promptRole(input.prompt) === 'comprehension') {
      return validResponse(input, 'reviewed', [
        {
          severity: 'major',
          file: 'openspec/changes/demo/proposal.md',
          quote: 'Proposal quote for review.',
          problem: 'Clearer wording needed',
          suggestion: 'Clarify it',
        },
        {
          severity: 'nit',
          file: 'openspec/changes/demo/design.md',
          quote: 'Design\n  quote   for review.',
          problem: 'Whitespace tolerant quote',
          suggestion: 'None',
        },
        {
          severity: 'blocker',
          file: 'openspec/changes/demo/proposal.md',
          quote: 'This quote is not in the plan.',
          problem: 'Invented',
          suggestion: 'Remove',
        },
      ]);
    }
    return validResponse(input);
  });
  const started = await startRound(startOptions(fixture, 'quick', { adapter, checks: [check] }));
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const round = await started.handle.done;
  assert.equal(round.status, 'finished');

  const storedCheck = round.findings.find((finding) => finding.source === 'check');
  assert.ok(storedCheck);
  assert.equal(storedCheck.key, check.key);
  assert.equal(storedCheck.verified, true);
  assert.equal(storedCheck.severity, 'major');
  assert.equal(storedCheck.reports[0]?.reviewer, 'missing_requirement');

  const valid = round.findings.find((finding) => finding.quote === 'Proposal quote for review.');
  assert.ok(valid);
  assert.equal(valid.key, reviewerFindingKey('openspec/changes/demo/proposal.md', 'Proposal quote for review.'));
  assert.equal(valid.verified, true);
  assert.equal(valid.reports[0]?.reviewer, reviewerId('comprehension', 'comprehension'));

  const whitespace = round.findings.find((finding) => finding.quote.includes('Design'));
  assert.ok(whitespace);
  assert.equal(whitespace.verified, true);

  const invented = round.findings.find((finding) => finding.quote === 'This quote is not in the plan.');
  assert.ok(invented);
  assert.equal(invented.verified, false);
  assert.equal(invented.severity, 'blocker');
  assert.equal(round.findings.length, 4);

  const stored = await fixture.store.readRound(fixture.change, round.id);
  assert.equal(stored.value?.findings.length, 4);
  assert.equal(stored.value?.findings.some((finding) => finding.source === 'check'), true);
});

test('saves partial results as they arrive, serialises round writes and calls onProgress', async (t) => {
  const fixture = await makeFixture(t);
  const designGate = deferred<ReviewerResult>();
  let designInput: ReviewerInput | null = null;
  const { adapter } = makeAdapter(async (input) => {
    if (promptRole(input.prompt) === 'comprehension') {
      return validResponse(input, 'comprehension done', [
        {
          severity: 'nit',
          file: 'openspec/changes/demo/proposal.md',
          quote: 'Proposal quote for review.',
          problem: 'Tiny wording issue',
          suggestion: 'Tweak',
        },
      ]);
    }
    designInput = input;
    return designGate.promise;
  });

  let activeWrites = 0;
  let maxActiveWrites = 0;
  const writeSnapshots: RoundRecord[] = [];
  const originalWrite = fixture.store.writeRound.bind(fixture.store);
  fixture.store.writeRound = async (change, record) => {
    activeWrites += 1;
    maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
    writeSnapshots.push(structuredClone(record));
    await delay(15);
    try {
      await originalWrite(change, record);
    } finally {
      activeWrites -= 1;
    }
  };

  const progress: RoundRecord[] = [];
  const started = await startRound(
    startOptions(fixture, 'quick', {
      adapter,
      onProgress: (round) => {
        progress.push(round);
      },
    }),
  );
  assert.equal(started.ok, true);
  if (!started.ok) return;

  await waitFor(async () => {
    if (designInput === null) return false;
    const stored = await fixture.store.readRound(fixture.change, started.handle.roundId);
    const value = stored.value;
    if (!value) return false;
    const comprehension = value.reviewers.find((reviewer) => reviewer.name === 'comprehension');
    const design = value.reviewers.find((reviewer) => reviewer.name === 'design_critic');
    return (
      value.status === 'running' &&
      comprehension?.status === 'finished' &&
      design !== undefined &&
      design.status === 'running'
    );
  }, 5000, 'partial result to be saved');
  assert.equal(maxActiveWrites, 1);

  const partial = progress.find(
    (round) =>
      round.status === 'running' &&
      round.reviewers.some(
        (reviewer) => reviewer.name === 'comprehension' && reviewer.status === 'finished',
      ) &&
      round.reviewers.some(
        (reviewer) => reviewer.name === 'design_critic' && reviewer.status === 'running',
      ),
  );
  assert.ok(partial);
  const partialWrites = writeSnapshots.find(
    (stored) =>
      stored.status === 'running' &&
      stored.reviewers.some(
        (reviewer) => reviewer.name === 'comprehension' && reviewer.status === 'finished',
      ),
  );
  assert.ok(partialWrites);

  assert.ok(designInput);
  designGate.resolve(validResponse(designInput, 'design done'));
  const final = await started.handle.done;
  assert.equal(final.status, 'finished');
  assert.equal(maxActiveWrites, 1);
  assert.equal(activeWrites, 0);
  const lastProgress = progress[progress.length - 1];
  assert.ok(lastProgress);
  assert.equal(lastProgress.status, 'finished');
  assert.equal(lastProgress.findings.length, 1);
  assert.equal(final.findings[0]?.verified, true);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('retries timeout, invalid_response and other once before accepting the result', async (t) => {
  const fixture = await makeFixture(t);
  for (const kind of ['timeout', 'invalid_response', 'other'] as const) {
    const { adapter, calls } = makeAdapter((input) => {
      if (promptRole(input.prompt) === 'comprehension') {
        const comprehensionCalls = calls.filter(
          (call) => promptRole(call.prompt) === 'comprehension',
        ).length;
        if (comprehensionCalls === 1) {
          return { ok: false, error: { kind, message: `${kind} on first try` } };
        }
      }
      return validResponse(input, `recovered-${kind}`);
    });
    const started = await startRound(startOptions(fixture, 'quick', { adapter }));
    assert.equal(started.ok, true);
    if (!started.ok) return;
    const round = await started.handle.done;
    assert.equal(round.status, 'finished', kind);
    const comprehension = reviewerByKey(round, 'comprehension:comprehension');
    const design = reviewerByKey(round, 'critique:design_critic');
    assert.equal(comprehension.status, 'finished');
    assert.equal(comprehension.summary, `recovered-${kind}`);
    assert.equal(design.status, 'finished');
    assert.equal(
      calls.filter((call) => promptRole(call.prompt) === 'comprehension').length,
      2,
      kind,
    );
    assert.equal(
      calls.filter((call) => promptRole(call.prompt) === 'design_critic').length,
      1,
      kind,
    );
    assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
  }
});

test('fails a reviewer after two invalid responses, keeps other findings and resumes only the failed reviewer', async (t) => {
  const fixture = await makeFixture(t);
  let designCalls = 0;
  const { adapter, calls } = makeAdapter((input) => {
    if (promptRole(input.prompt) === 'comprehension') {
      return validResponse(input, 'kept', [
        {
          severity: 'major',
          file: 'openspec/changes/demo/proposal.md',
          quote: 'Proposal quote for review.',
          problem: 'Original problem',
          suggestion: 'Fix it',
        },
      ]);
    }
    designCalls += 1;
    if (designCalls <= 2) {
      return { ok: true, data: { summary: 1, findings: [] }, usage: {} };
    }
    return validResponse(input, 'design fixed', [
      {
        severity: 'nit',
        file: 'openspec/changes/demo/design.md',
        quote: 'Design quote for review.',
        problem: 'New problem',
        suggestion: 'Adjust it',
      },
    ]);
  });
  const started = await startRound(startOptions(fixture, 'quick', { adapter }));
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const round = await started.handle.done;
  assert.equal(round.status, 'incomplete');
  const comprehension = reviewerByKey(round, 'comprehension:comprehension');
  const design = reviewerByKey(round, 'critique:design_critic');
  assert.equal(comprehension.status, 'finished');
  assert.equal(comprehension.summary, 'kept');
  assert.equal(design.status, 'failed');
  assert.match(design.error ?? '', /invalid_response/);
  assert.equal(designCalls, 2);
  assert.equal(calls.length, 3);
  assert.equal(round.findings.length, 1);
  assert.equal(round.findings[0]?.verified, true);
  assert.equal(round.findings[0]?.reports[0]?.reviewer, 'comprehension:comprehension');
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
  const storedIncomplete = await fixture.store.readRound(fixture.change, round.id);
  assert.equal(storedIncomplete.value?.status, 'incomplete');
  const originalStartedAt = round.startedAt;

  const resumed = await resumeRound(resumeOptions(fixture, round.id, { adapter }));
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  const finished = await resumed.handle.done;
  assert.equal(finished.status, 'finished');
  assert.equal(finished.id, round.id);
  assert.equal(finished.startedAt, originalStartedAt);
  assert.equal(finished.mode, 'quick');
  assert.equal(finished.planHash, fixture.planHash);
  assert.equal(reviewerByKey(finished, 'comprehension:comprehension').summary, 'kept');
  assert.equal(reviewerByKey(finished, 'comprehension:comprehension').status, 'finished');
  const finishedDesign = reviewerByKey(finished, 'critique:design_critic');
  assert.equal(finishedDesign.status, 'finished');
  assert.equal(finishedDesign.summary, 'design fixed');
  assert.equal(finishedDesign.error, null);
  assert.equal(finishedDesign.model, 'sonnet');
  assert.equal(finishedDesign.effort, 'high');
  assert.equal(calls.length, 4);
  assert.equal(
    calls.filter((call) => promptRole(call.prompt) === 'comprehension').length,
    1,
  );
  const resumedCall = calls[3];
  assert.ok(resumedCall);
  assert.equal(promptRole(resumedCall.prompt), 'design_critic');
  assert.equal(resumedCall.model, 'sonnet');
  assert.equal(resumedCall.effort, 'high');
  assert.equal(finished.findings.length, 2);
  assert.equal(finished.findings.every((finding) => finding.verified), true);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  const again = await resumeRound(resumeOptions(fixture, round.id, { adapter }));
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.reason, 'round_not_resumable');
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('does not retry no_session, quota or model_unavailable and stops queued reviewers', async (t) => {
  const fixture = await makeFixture(t);
  for (const kind of ['quota', 'no_session', 'model_unavailable'] as const) {
    const { adapter, calls } = makeAdapter((input) => {
      if (promptKey(input.prompt) === 'overview:zoom_out') {
        return { ok: false, error: { kind, message: `${kind} failure` } };
      }
      return validResponse(input, `ok-${kind}`);
    });
    const started = await startRound(startOptions(fixture, 'full', { adapter }));
    assert.equal(started.ok, true);
    if (!started.ok) return;
    const round = await started.handle.done;
    assert.equal(round.status, 'incomplete', kind);
    const zoom = reviewerByKey(round, 'overview:zoom_out');
    assert.equal(zoom.status, 'failed');
    assert.match(zoom.error ?? '', new RegExp(kind));
    assert.equal(
      calls.filter((call) => promptKey(call.prompt) === 'overview:zoom_out').length,
      1,
      kind,
    );
    const calledKeys = calls.map((call) => promptKey(call.prompt));
    assert.equal(calledKeys.every((key) =>
      ['overview:zoom_out', 'overview:inventive_catalyst', 'comprehension:comprehension'].includes(key),
    ), true, calledKeys.join(', '));
    for (const key of [
      'critique:design_critic',
      'critique:style',
      'preparation:implementation_readiness',
      'preparation:codebase_details',
      'preparation:style',
    ]) {
      assert.equal(reviewerByKey(round, key).status, 'pending', `${kind} ${key}`);
    }
    assert.equal(round.reviewers.some((reviewer) => reviewer.status === 'running'), false);
    assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
  }
});

test('resumes after a fatal error and retries only the reviewers without a result', async (t) => {
  const fixture = await makeFixture(t);
  let comprehensionCalls = 0;
  const first = makeAdapter((input) => {
    if (promptRole(input.prompt) === 'comprehension') {
      comprehensionCalls += 1;
      return { ok: false, error: { kind: 'quota', message: 'usage limit reached' } };
    }
    return validResponse(input, 'design kept');
  });
  const started = await startRound(startOptions(fixture, 'quick', { adapter: first.adapter }));
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const round = await started.handle.done;
  assert.equal(round.status, 'incomplete');
  assert.equal(comprehensionCalls, 1);
  assert.equal(reviewerByKey(round, 'comprehension:comprehension').status, 'failed');
  const designBefore = reviewerByKey(round, 'critique:design_critic');
  assert.equal(designBefore.status === 'finished' || designBefore.status === 'pending', true);

  const second = makeAdapter((input) => validResponse(input, 'recovered'));
  const resumed = await resumeRound(
    resumeOptions(fixture, round.id, { adapter: second.adapter }),
  );
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  const finished = await resumed.handle.done;
  assert.equal(finished.status, 'finished');
  assert.equal(
    second.calls.filter((call) => promptRole(call.prompt) === 'comprehension').length,
    1,
  );
  assert.equal(reviewerByKey(finished, 'comprehension:comprehension').summary, 'recovered');
  assert.equal(reviewerByKey(finished, 'critique:design_critic').status, 'finished');
  assert.notEqual(reviewerByKey(finished, 'critique:design_critic').summary, null);
});

test('cancels an active round, keeps partial results, and can resume the pending reviewer', async (t) => {
  const fixture = await makeFixture(t);
  let designStarted = false;
  let designAborted = false;
  const { adapter } = makeAdapter((input) => {
    if (promptRole(input.prompt) === 'comprehension') {
      return validResponse(input, 'partial kept', [
        {
          severity: 'major',
          file: 'openspec/changes/demo/proposal.md',
          quote: 'Proposal quote for review.',
          problem: 'Kept problem',
          suggestion: 'Keep suggestion',
        },
      ]);
    }
    designStarted = true;
    return new Promise<ReviewerResult>((resolve) => {
      const finish = (): void => {
        designAborted = true;
        resolve({ ok: false, error: { kind: 'aborted', message: 'aborted by cancel' } });
      };
      if (input.signal?.aborted) finish();
      else input.signal?.addEventListener('abort', finish, { once: true });
    });
  });
  const started = await startRound(startOptions(fixture, 'quick', { adapter }));
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await waitFor(async () => {
    if (!designStarted) return false;
    const stored = await fixture.store.readRound(fixture.change, started.handle.roundId);
    const value = stored.value;
    return (
      value?.status === 'running' &&
      value.reviewers.some(
        (reviewer) => reviewer.name === 'comprehension' && reviewer.status === 'finished',
      ) &&
      value.reviewers.some(
        (reviewer) => reviewer.name === 'design_critic' && reviewer.status === 'running',
      )
    );
  }, 5000, 'partial result before cancel');

  const cancelled = await started.handle.cancel();
  assert.equal(designAborted, true);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(typeof cancelled.finishedAt, 'string');
  const comprehension = reviewerByKey(cancelled, 'comprehension:comprehension');
  const design = reviewerByKey(cancelled, 'critique:design_critic');
  assert.equal(comprehension.status, 'finished');
  assert.equal(comprehension.summary, 'partial kept');
  assert.equal(design.status, 'pending');
  assert.equal(design.error, null);
  assert.equal(cancelled.findings.length, 1);
  assert.equal(cancelled.findings[0]?.verified, true);
  const stored = await fixture.store.readRound(fixture.change, cancelled.id);
  assert.equal(stored.value?.status, 'cancelled');
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
  assert.deepEqual(await started.handle.cancel(), cancelled);

  const fixed = makeAdapter((input) => validResponse(input, 'design resumed'));
  const resumed = await resumeRound(
    resumeOptions(fixture, cancelled.id, { adapter: fixed.adapter }),
  );
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  const finished = await resumed.handle.done;
  assert.equal(finished.status, 'finished');
  assert.equal(fixed.calls.length, 1);
  assert.equal(promptRole(fixed.calls[0]?.prompt ?? ''), 'design_critic');
  assert.equal(reviewerByKey(finished, 'comprehension:comprehension').summary, 'partial kept');
  assert.equal(reviewerByKey(finished, 'critique:design_critic').summary, 'design resumed');
  assert.equal(finished.findings.length, 1);
});

test('cancel releases queued reviewers without launching them', async (t) => {
  const fixture = await makeFixture(t);
  const { adapter, calls } = makeAdapter(
    (input) =>
      new Promise<ReviewerResult>((resolve) => {
        const finish = (): void => {
          resolve({ ok: false, error: { kind: 'aborted', message: 'cancelled' } });
        };
        if (input.signal?.aborted) finish();
        else input.signal?.addEventListener('abort', finish, { once: true });
      }),
  );
  const started = await startRound(startOptions(fixture, 'full', { adapter }));
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await waitFor(() => calls.length === 3, 5000, 'first three reviewers to start');
  await delay(30);
  assert.equal(calls.length, 3);
  const final = await started.handle.cancel();
  assert.equal(final.status, 'cancelled');
  assert.equal(calls.length, 3);
  assert.equal(final.reviewers.every((reviewer) => reviewer.status === 'pending'), true);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});

test('cancel kills real reviewer processes and clears live-process entries and snapshots', async (t) => {
  const fixture = await makeFixture(t);
  const cliPath = await installHelperScript(
    'fake-round-cli.mjs',
    path.join(fixture.base, 'bin'),
    'claude',
  );
  const pidDir = path.join(fixture.base, 'pids');
  await mkdir(pidDir, { recursive: true });
  const pidPrefix = path.join(pidDir, 'p');
  let raw: string | null = null;
  const storage: LiveProcessStorage = {
    get: () => raw,
    set: (value) => {
      raw = value;
    },
  };
  const live = new LiveProcessRegistry(storage);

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

  try {
    let started: RoundHandle | null = null;
    const result = await startRound(
      startOptions(fixture, 'quick', {
        adapter: undefined,
        profile: { agent: 'claude', model: `sleep|${pidPrefix}`, effort: '' },
        cliPaths: { claude: cliPath },
        liveProcesses: live,
        limiter: createLimiter(3),
        timeoutMs: 60_000,
      }),
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    started = result.handle;

    let entries: Awaited<ReturnType<LiveProcessRegistry['list']>> = [];
    await waitFor(async () => {
      entries = await live.list();
      return entries.length === 2 && (await collectPids()).length === 4;
    }, 10_000, 'real reviewer processes to be tracked');

    assert.equal(entries.length, 2);
    for (const entry of entries) {
      assert.equal(Number.isInteger(entry.pid) && entry.pid > 0, true);
      assert.equal(entry.startedAt.length > 0, true);
      assert.equal(entry.snapshotDirs.length, 2);
      for (const dir of entry.snapshotDirs) {
        assert.equal(path.dirname(path.resolve(dir)), path.resolve(fixture.tempRoot));
        assert.equal(path.basename(dir).startsWith('orca-openspec-egm-'), true);
      }
      assert.deepEqual(entry.record, {
        kind: 'round',
        repoRoot: fixture.store.repoDir,
        change: 'demo',
        id: started.roundId,
      });
    }
    const pids = await collectPids();
    assert.equal(pids.length, 4);
    for (const pid of pids) {
      assert.notEqual(await processStartTime(pid), null, `pid ${String(pid)} should be alive`);
    }

    const final = await started.cancel();
    assert.equal(final.status, 'cancelled');
    await waitFor(async () => {
      for (const pid of pids) {
        if ((await processStartTime(pid)) !== null) return false;
      }
      return true;
    }, 8000, 'real reviewer process groups to exit');
    assert.deepEqual(await live.list(), []);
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

test('refuses when an agent is busy, a round is running, the plan hash changed or the repo is too large', async (t) => {
  const fixture = await makeFixture(t);
  const { adapter, calls } = fastAdapter();
  const busy = await startRound(
    startOptions(fixture, 'quick', { adapter, agentBusy: true }),
  );
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.equal(busy.reason, 'agent_busy');
  const asyncBusy = await startRound(
    startOptions(fixture, 'quick', { adapter, agentBusy: async () => true }),
  );
  assert.equal(asyncBusy.ok, false);
  if (!asyncBusy.ok) assert.equal(asyncBusy.reason, 'agent_busy');
  assert.equal(calls.length, 0);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
  assert.equal((await fixture.store.listRounds('demo')).values.length, 0);

  const mismatch = await startRound(
    startOptions(fixture, 'quick', { adapter, planHash: 'wrong-hash' }),
  );
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.reason, 'plan_changed');
  assert.equal(calls.length, 0);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
  assert.equal((await fixture.store.listRounds('demo')).values.length, 0);

  const tooLarge = await startRound(
    startOptions(fixture, 'quick', { adapter, snapshotLimits: { maxFiles: 1 } }),
  );
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) assert.equal(tooLarge.reason, 'repo_too_large');
  assert.equal(calls.length, 0);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  const gate = deferred<ReviewerResult>();
  const slow = makeAdapter(() => gate.promise);
  const running = await startRound(
    startOptions(fixture, 'quick', { adapter: slow.adapter, limiter: createLimiter(3) }),
  );
  assert.equal(running.ok, true);
  if (!running.ok) return;
  const second = await startRound(
    startOptions(fixture, 'quick', { adapter, limiter: createLimiter(3) }),
  );
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.reason, 'round_running');
  const resumeRunning = await resumeRound(
    resumeOptions(fixture, running.handle.roundId, { adapter }),
  );
  assert.equal(resumeRunning.ok, false);
  if (!resumeRunning.ok) assert.equal(resumeRunning.reason, 'round_running');
  await running.handle.cancel();
  assert.equal((await fixture.store.readRound(fixture.change, running.handle.roundId)).value?.status, 'cancelled');

  const storedRunning = await fixture.store.readRound(fixture.change, running.handle.roundId);
  const asRunning = storedRunning.value;
  assert.ok(asRunning);
  await fixture.store.writeRound(fixture.change, { ...asRunning, status: 'running', finishedAt: null });
  const blockedByStored = await startRound(startOptions(fixture, 'quick', { adapter }));
  assert.equal(blockedByStored.ok, false);
  if (!blockedByStored.ok) assert.equal(blockedByStored.reason, 'round_running');
  const resumeStoredRunning = await resumeRound(
    resumeOptions(fixture, running.handle.roundId, { adapter }),
  );
  assert.equal(resumeStoredRunning.ok, false);
  if (!resumeStoredRunning.ok) assert.equal(resumeStoredRunning.reason, 'round_running');
});

test('finishes over the snapshot when the plan changes mid-round and verifies quotes against the copy', async (t) => {
  const fixture = await makeFixture(t);
  const pending: { input: ReviewerInput; gate: Deferred<ReviewerResult> }[] = [];
  const { adapter } = makeAdapter((input) => {
    const gate = deferred<ReviewerResult>();
    pending.push({ input, gate });
    return gate.promise;
  });
  const started = await startRound(startOptions(fixture, 'quick', { adapter }));
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await waitFor(() => pending.length === 2, 5000, 'both reviewers to start');
  const originalFileHashes = computePlan(fixture.changeDir).fileHashes;

  const designRepo = path.join(fixture.changeDir, 'design.md');
  await writeText(designRepo, '# Design\n\nChanged design text after snapshot.\n');
  const comprehensionCopy = path.join(
    pending[0]?.input.cwd ?? '',
    'openspec',
    'changes',
    'demo',
    'design.md',
  );
  assert.match(await readFile(comprehensionCopy, 'utf8'), /Design quote for review/);

  const comprehensionItem = pending[0];
  const designItem = pending[1];
  assert.ok(comprehensionItem && designItem);
  comprehensionItem.gate.resolve(
    validResponse(comprehensionItem.input, 'on copy', [
      {
        severity: 'major',
        file: 'openspec/changes/demo/design.md',
        quote: 'Design quote for review.',
        problem: 'Quoted from copy',
        suggestion: 'Change',
      },
    ]),
  );
  designItem.gate.resolve(validResponse(designItem.input, 'on copy too'));
  const round = await started.handle.done;
  assert.equal(round.status, 'finished');
  assert.equal(round.planHash, fixture.planHash);
  assert.notEqual(computePlan(fixture.changeDir).planHash, fixture.planHash);
  assert.equal(round.findings.length, 1);
  assert.equal(round.findings[0]?.verified, true);
  assert.deepEqual(round.fileHashes, originalFileHashes);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  const second = await makeFixture(t, 'second');
  let invalidCalls = 0;
  const failing = makeAdapter((input) => {
    if (promptRole(input.prompt) === 'design_critic') {
      invalidCalls += 1;
      if (invalidCalls <= 2) return { ok: true, data: { summary: 9 }, usage: {} };
    }
    return validResponse(input);
  });
  const incompleteStart = await startRound(startOptions(second, 'quick', { adapter: failing.adapter }));
  assert.equal(incompleteStart.ok, true);
  if (!incompleteStart.ok) return;
  const incomplete = await incompleteStart.handle.done;
  assert.equal(incomplete.status, 'incomplete');
  assert.deepEqual(await snapshotLeftovers(second.tempRoot), []);

  await writeText(path.join(second.changeDir, 'design.md'), '# Design\n\nChanged later.\n');
  const refused = await resumeRound(
    resumeOptions(second, incomplete.id, { adapter: fastAdapter().adapter }),
  );
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.reason, 'plan_changed');
  assert.deepEqual(await snapshotLeftovers(second.tempRoot), []);
  assert.equal((await second.store.readRound(second.change, incomplete.id)).value?.status, 'incomplete');
});

test('resumes interrupted rounds and refuses resuming a busy or unchanged finished round', async (t) => {
  const fixture = await makeFixture(t);
  let designInvalid = 0;
  const failing = makeAdapter((input) => {
    if (promptRole(input.prompt) === 'design_critic') {
      designInvalid += 1;
      if (designInvalid <= 2) return { ok: true, data: { summary: 0 }, usage: {} };
    }
    return validResponse(input);
  });
  const started = await startRound(startOptions(fixture, 'quick', { adapter: failing.adapter }));
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const incomplete = await started.handle.done;
  assert.equal(incomplete.status, 'incomplete');
  await fixture.store.writeRound(fixture.change, {
    ...incomplete,
    status: 'interrupted',
    finishedAt: null,
  });

  const busy = await resumeRound(
    resumeOptions(fixture, incomplete.id, { adapter: fastAdapter().adapter, agentBusy: true }),
  );
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.equal(busy.reason, 'agent_busy');
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  const fixed = makeAdapter((input) => validResponse(input, 'resumed interrupted'));
  const resumed = await resumeRound(
    resumeOptions(fixture, incomplete.id, { adapter: fixed.adapter }),
  );
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  const finished = await resumed.handle.done;
  assert.equal(finished.status, 'finished');
  assert.equal(fixed.calls.length, 1);
  assert.equal(promptRole(fixed.calls[0]?.prompt ?? ''), 'design_critic');
  assert.equal(finished.findings.length, 0);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);

  const missing = await resumeRound(
    resumeOptions(fixture, 'does-not-exist', { adapter: fixed.adapter }),
  );
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, 'round_not_found');
});


test('a storage failure stops the other reviewers and leaves a round that can be resumed', async (t) => {
  const fixture = await makeFixture(t);
  let aborted = false;
  const { adapter } = makeAdapter((input) => {
    if (promptRole(input.prompt) === 'comprehension') return validResponse(input);
    return new Promise<ReviewerResult>((resolve) => {
      const finish = (): void => {
        aborted = true;
        resolve({ ok: false, error: { kind: 'aborted', message: 'aborted' } });
      };
      if (input.signal?.aborted) finish();
      else input.signal?.addEventListener('abort', finish, { once: true });
    });
  });
  const originalWrite = fixture.store.writeRound.bind(fixture.store);
  let failed = false;
  fixture.store.writeRound = async (change, round) => {
    if (!failed && round.reviewers.some((reviewer) => reviewer.status === 'finished')) {
      failed = true;
      throw new Error('disk full');
    }
    await originalWrite(change, round);
  };
  const started = await startRound(startOptions(fixture, 'quick', { adapter }));
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await assert.rejects(started.handle.done, /disk full/);
  assert.equal(aborted, true);
  const stored = (await fixture.store.readRound(fixture.change, started.handle.roundId)).value;
  assert.equal(stored?.status, 'incomplete');
  assert.equal(stored?.reviewers.some((reviewer) => reviewer.status === 'running'), false);
  assert.deepEqual(await snapshotLeftovers(fixture.tempRoot), []);
});
