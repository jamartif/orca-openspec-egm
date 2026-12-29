import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { run } from '../../src/core/process.ts';
import {
  Store,
  registryPath,
  type ApprovalRecord,
  type ChangeDriftRecord,
  type DecisionsRecord,
  type DriftRecord,
  type RoundRecord,
  type SessionRecord,
} from '../../src/core/store.ts';

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await run('git', args, { cwd, timeoutMs: 30_000, maxOutputBytes: 10 * 1024 * 1024 });
  if (result.failure !== null || result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.error || result.failure || String(result.code)}`);
  }
  return result.stdout;
}

async function gitStatus(cwd: string): Promise<string> {
  return (await git(cwd, ['status', '--porcelain', '--untracked-files=all'])).trim();
}

interface RepoFixture {
  base: string;
  repo: string;
  gitDir: string;
  store: Store;
}

async function makeRepo(t: TestContext): Promise<RepoFixture> {
  const base = await mkdtemp(path.join(tmpdir(), 'orca-egm-store-'));
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const repo = path.join(base, 'repo');
  await mkdir(repo, { recursive: true });
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'Test User']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  await writeFile(path.join(repo, 'README.md'), '# Fixture\n', 'utf8');
  await git(repo, ['add', 'README.md']);
  await git(repo, ['commit', '-m', 'initial']);
  const gitDir = (await git(repo, ['rev-parse', '--absolute-git-dir'])).trim();
  const store = await Store.open(repo);
  return { base, repo, gitDir, store };
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else files.push(full);
  }
  return files;
}

function makeRound(id: string, startedAt: string, overrides: Partial<RoundRecord> = {}): RoundRecord {
  return {
    version: 1,
    id,
    mode: 'full',
    planHash: 'plan-hash-1',
    fileHashes: { 'proposal.md': 'abc', 'tasks.md': 'def' },
    status: 'finished',
    startedAt,
    finishedAt: startedAt,
    reviewers: [
      {
        stage: 'comprehension',
        name: 'comprehension',
        cli: 'claude',
        model: 'sonnet',
        effort: '',
        status: 'finished',
        error: null,
        usage: { input_tokens: 10, output_tokens: 20 },
        summary: 'Everything is clear',
        whatThisProposes: 'A plugin',
        howTheSystemWorks: 'It runs reviewers',
      },
    ],
    findings: [
      {
        key: 'r:["proposal.md","quoted text"]',
        source: 'reviewer',
        severity: 'major',
        file: 'proposal.md',
        quote: 'quoted text',
        verified: true,
        reports: [{ reviewer: 'comprehension:comprehension', problem: 'Unclear', suggestion: 'Clarify' }],
      },
    ],
    ...overrides,
  };
}

function makeSession(): SessionRecord {
  return {
    version: 1,
    drafter: {
      terminalId: 'term-1',
      agent: 'claude',
      model: 'sonnet',
      effort: '',
      startedAt: '2026-12-29T10:00:00.000Z',
    },
    implementer: {
      terminalId: 'term-2',
      agent: 'codex',
      model: 'gpt-5',
      effort: 'high',
      startedAt: '2026-12-29T11:00:00.000Z',
      sentAt: '2026-12-29T11:00:05.000Z',
    },
    jobs: [
      {
        phase: 'draft',
        agent: 'claude',
        model: 'sonnet',
        effort: '',
        at: '2026-12-29T10:00:00.000Z',
      },
    ],
  };
}

function makeDecisions(): DecisionsRecord {
  return {
    version: 1,
    decisions: {
      'r:["proposal.md","quoted text"]': {
        decision: 'dismissed',
        reason: 'Not a real issue',
        severity: 'major',
        reviewers: ['comprehension:comprehension'],
        planHash: 'plan-hash-1',
        roundId: '2026-12-29T10-00-00Z',
        at: '2026-12-29T10:10:00.000Z',
      },
    },
  };
}

function makeApproval(): ApprovalRecord {
  return {
    version: 1,
    planHash: 'plan-hash-1',
    fileHashes: { 'proposal.md': 'abc', 'tasks.md': 'def' },
    reviewMode: 'full',
    roundId: '2026-12-29T10-00-00Z',
    at: '2026-12-29T10:20:00.000Z',
  };
}

function makeDrift(): DriftRecord {
  return {
    version: 1,
    cli: 'claude',
    model: 'sonnet',
    effort: '',
    specHash: 'spec-hash-1',
    head: '0123456789abcdef',
    worktreeHash: 'worktree-hash-1',
    at: '2026-12-29T12:00:00.000Z',
    status: 'differences',
    error: null,
    differences: [
      {
        requirement: 'Compare with code',
        kind: 'deviation',
        priority: 'high',
        specSays: 'It checks a quote',
        codeDoes: 'It skips the quote',
        file: 'src/core/drift.ts',
        quote: 'return true',
        action: 'code',
        verified: true,
      },
    ],
  };
}

test('locates the registry in the Git directory and keeps git status clean', async (t) => {
  const { repo, gitDir, store } = await makeRepo(t);
  assert.equal(store.registryDir, registryPath(gitDir));
  assert.equal(store.registryDir, path.join(gitDir, 'orca-openspec-egm', 'v1'));

  const round = makeRound('2026-12-29T10-00-00Z', '2026-12-29T10:00:00.000Z');
  await store.writeSession('change-one', makeSession());
  await store.writeRound('change-one', round);
  await store.writeDecisions('change-one', makeDecisions());
  await store.writeApproval('change-one', makeApproval());
  await store.writePrompt('change-one', 'draft', '# Draft prompt\nFollow the skill.\n');
  await store.writeAccepted('change-one', '# Accepted findings\n\n- One\n');
  await store.writeCapabilityDrift('spec-drift', makeDrift());
  const changeDrift: ChangeDriftRecord = { version: 1, capabilities: { 'spec-drift': makeDrift() } };
  await store.writeChangeDrift('change-one', changeDrift);

  assert.equal(await gitStatus(repo), '');
  assert.equal((await store.readSession('change-one')).value?.drafter?.terminalId, 'term-1');
  assert.deepEqual((await store.readRound('change-one', round.id)).value, round);
  assert.deepEqual((await store.readDecisions('change-one')).value, makeDecisions());
  assert.deepEqual((await store.readApproval('change-one')).value, makeApproval());
  assert.equal((await store.readPrompt('change-one', 'draft')).value, '# Draft prompt\nFollow the skill.\n');
  assert.equal((await store.readAccepted('change-one')).value, '# Accepted findings\n\n- One\n');
  assert.deepEqual((await store.readCapabilityDrift('spec-drift')).value, makeDrift());
  assert.deepEqual((await store.readChangeDrift('change-one')).value, changeDrift);

  const files = await listFiles(store.registryDir);
  assert.ok(files.some((file) => file.endsWith(path.join('changes', 'change-one', 'session.json'))));
  assert.ok(files.some((file) => file.endsWith(path.join('changes', 'change-one', 'rounds', `${round.id}.json`))));
  assert.ok(files.some((file) => file.endsWith(path.join('changes', 'change-one', 'prompt-draft.md'))));
  assert.ok(files.some((file) => file.endsWith(path.join('changes', 'change-one', 'accepted.md'))));
  assert.ok(files.some((file) => file.endsWith(path.join('drift', 'capabilities', 'spec-drift.json'))));
  assert.ok(files.some((file) => file.endsWith(path.join('drift', 'changes', 'change-one.json'))));
  assert.deepEqual(files.filter((file) => file.includes('.tmp')), []);
  assert.deepEqual(files.filter((file) => file.includes('.damaged')), []);

  await store.writeAccepted('change-one', 'replaced\n');
  assert.equal((await store.readAccepted('change-one')).value, 'replaced\n');
  assert.equal(await gitStatus(repo), '');
});

test('uses a separate registry in a linked worktree and keeps both worktrees clean', async (t) => {
  const { base, repo, gitDir, store } = await makeRepo(t);
  const worktree = path.join(base, 'linked');
  await git(repo, ['worktree', 'add', '-b', 'linked-branch', worktree]);

  const linkedGitDir = (await git(worktree, ['rev-parse', '--absolute-git-dir'])).trim();
  assert.notEqual(linkedGitDir, gitDir);
  const linkedStore = await Store.open(worktree);
  assert.equal(linkedStore.registryDir, registryPath(linkedGitDir));
  assert.notEqual(linkedStore.registryDir, store.registryDir);

  const round = makeRound('2026-12-29T11-00-00Z', '2026-12-29T11:00:00.000Z');
  await linkedStore.writeRound('change-one', round);
  await linkedStore.writeApproval('change-one', makeApproval());
  assert.equal((await store.readRound('change-one', round.id)).value, null);
  assert.equal((await store.readApproval('change-one')).value, null);
  assert.equal((await linkedStore.readRound('change-one', round.id)).value?.id, round.id);

  await store.writeSession('change-one', makeSession());
  assert.equal((await linkedStore.readSession('change-one')).value, null);

  assert.equal(await gitStatus(repo), '');
  assert.equal(await gitStatus(worktree), '');
  assert.ok((await listFiles(linkedStore.registryDir)).length > 0);
});

test('rejects change, capability, round and phase names that could escape the registry', async (t) => {
  const { repo, store } = await makeRepo(t);

  for (const bad of ['', '.', '..', '../escape', 'a/b', 'a\\b', '.hidden']) {
    assert.throws(() => store.changeDir(bad));
    assert.throws(() => store.changeDriftPath(bad));
    await assert.rejects(store.writeSession(bad, makeSession()));
    await assert.rejects(store.writeAccepted(bad, 'x'));
  }
  for (const bad of ['', '..', '../round', 'a/b', '.hidden']) {
    assert.throws(() => store.roundPath('change-one', bad));
    await assert.rejects(store.readRound('change-one', bad));
  }
  for (const bad of ['', '..', '../cap', 'a/b']) {
    assert.throws(() => store.capabilityDriftPath(bad));
    await assert.rejects(store.writeCapabilityDrift(bad, makeDrift()));
  }
  for (const bad of ['../phase', 'draft/../../x', '']) {
    assert.throws(() => store.promptPath('change-one', bad));
    await assert.rejects(store.writePrompt('change-one', bad, 'x'));
  }

  assert.equal(await gitStatus(repo), '');
  const existing = await readdir(store.registryDir).catch(() => []);
  assert.deepEqual(existing, []);
});

test('preserves damaged files as .damaged, never overwrites an earlier damaged copy and treats them as absent', async (t) => {
  const { repo, store } = await makeRepo(t);

  await store.writeApproval('change-one', makeApproval());
  const approvalPath = store.approvalPath('change-one');
  await writeFile(approvalPath, '{not json', 'utf8');

  const first = await store.readApproval('change-one');
  assert.equal(first.value, null);
  assert.match(first.warning ?? '', /damaged/);
  assert.match(first.warning ?? '', /approval\.json\.damaged/);
  assert.equal(await readFile(`${approvalPath}.damaged`, 'utf8'), '{not json');
  await assert.rejects(readFile(approvalPath, 'utf8'));

  await store.writeApproval('change-one', makeApproval());
  await writeFile(approvalPath, JSON.stringify({ ...makeApproval(), version: 2 }), 'utf8');
  const second = await store.readApproval('change-one');
  assert.equal(second.value, null);
  assert.match(second.warning ?? '', /version must be 1/);
  assert.equal(await readFile(`${approvalPath}.damaged`, 'utf8'), '{not json');
  const secondContent = await readFile(`${approvalPath}.damaged.1`, 'utf8');
  assert.match(secondContent, /"version":2/);
  await assert.rejects(readFile(approvalPath, 'utf8'));

  await store.writeApproval('change-one', makeApproval());
  const restored = await store.readApproval('change-one');
  assert.equal(restored.warning, null);
  assert.equal(restored.value?.planHash, 'plan-hash-1');

  const firstRound = makeRound('2026-12-29T10-00-00Z', '2026-12-29T10:00:00.000Z');
  const secondRound = makeRound('2026-12-29T11-00-00Z', '2026-12-29T11:00:00.000Z');
  await store.writeRound('change-one', firstRound);
  await store.writeRound('change-one', secondRound);
  await writeFile(store.roundPath('change-one', firstRound.id), '{bad', 'utf8');

  const listed = await store.listRounds('change-one');
  assert.deepEqual(
    listed.values.map((round) => round.id),
    [secondRound.id],
  );
  assert.equal(listed.warnings.length, 1);
  assert.ok(listed.warnings[0]?.includes(`${firstRound.id}.json.damaged`));
  assert.equal(await readFile(`${store.roundPath('change-one', firstRound.id)}.damaged`, 'utf8'), '{bad');

  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    await store.writeSession('change-one', makeSession());
    const sessionPath = store.sessionPath('change-one');
    await chmod(sessionPath, 0o000);
    const unreadable = await store.readSession('change-one');
    assert.equal(unreadable.value, null);
    assert.ok(unreadable.warning !== null);
    await assert.rejects(readFile(sessionPath, 'utf8'));
    await chmod(`${sessionPath}.damaged`, 0o600);
    assert.equal(
      await readFile(`${sessionPath}.damaged`, 'utf8').then((text) => (JSON.parse(text) as { version: number }).version),
      1,
    );
  }

  assert.equal(await gitStatus(repo), '');
});

test('lists rounds newest first and writes prompts and accepted findings byte for byte', async (t) => {
  const { store } = await makeRepo(t);
  const oldest = makeRound('2026-12-20T10-00-00Z', '2026-12-20T10:00:00.000Z');
  const middle = makeRound('2026-12-21T10-00-00Z', '2026-12-21T10:00:00.000Z');
  const newest = makeRound('2026-12-22T10-00-00Z', '2026-12-22T10:00:00.000Z');
  await store.writeRound('change-one', middle);
  await store.writeRound('change-one', oldest);
  await store.writeRound('change-one', newest);

  const { values, warnings } = await store.listRounds('change-one');
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    values.map((round) => round.id),
    [newest.id, middle.id, oldest.id],
  );
  assert.deepEqual(await store.listRounds('missing-change'), { values: [], warnings: [] });

  const prompt = 'Line one\n\nLine two with áéí.\n';
  await store.writePrompt('change-one', 'fix', prompt);
  assert.equal((await store.readPrompt('change-one', 'fix')).value, prompt);
  assert.equal(await readFile(store.promptPath('change-one', 'fix'), 'utf8'), prompt);
  assert.equal((await store.readPrompt('change-one', 'implement')).value, null);

  await store.writeAccepted('change-one', '## Accepted\n\n- blocker: quote\n');
  assert.match((await store.readAccepted('change-one')).value ?? '', /blocker: quote/);
  assert.equal((await store.readAccepted('missing-change')).value, null);
});

test('validates record shapes on write and read', async (t) => {
  const { store } = await makeRepo(t);

  const minimalSession: SessionRecord = { version: 1, jobs: [] };
  await store.writeSession('change-one', minimalSession);
  assert.deepEqual((await store.readSession('change-one')).value, minimalSession);

  const badSession = { ...makeSession(), version: 2 };
  await assert.rejects(store.writeSession('change-one', badSession as unknown as SessionRecord));
  assert.equal((await store.readSession('change-one')).value?.version, 1);

  for (const severity of ['blocker', 'major'] as const) {
    const decisions: DecisionsRecord = {
      version: 1,
      decisions: {
        [`r:["proposal.md","text-${severity}"]`]: {
          decision: 'dismissed',
          reason: '   ',
          severity,
          reviewers: ['stage:name'],
          planHash: 'plan-hash-1',
          roundId: 'round-1',
          at: '2026-12-29T10:00:00.000Z',
        },
      },
    };
    await assert.rejects(store.writeDecisions('change-one', decisions));
    await assert.rejects(readFile(store.decisionsPath('change-one'), 'utf8'));
  }

  const dismissedNit: DecisionsRecord = {
    version: 1,
    decisions: {
      'r:["proposal.md","nit"]': {
        decision: 'dismissed',
        reason: '',
        severity: 'nit',
        reviewers: ['stage:name'],
        planHash: 'plan-hash-1',
        roundId: 'round-1',
        at: '2026-12-29T10:00:00.000Z',
      },
    },
  };
  await store.writeDecisions('change-one', dismissedNit);
  assert.equal((await store.readDecisions('change-one')).value?.decisions['r:["proposal.md","nit"]']?.reason, '');

  const badRound = { ...makeRound('bad-round', '2026-12-29T10:00:00.000Z'), mode: 'slow' };
  await assert.rejects(store.writeRound('change-one', badRound as unknown as RoundRecord));

  const badDrift = { ...makeDrift(), status: 'stale' };
  await assert.rejects(store.writeCapabilityDrift('spec-drift', badDrift as unknown as DriftRecord));

  const badApproval = { ...makeApproval(), reviewMode: 'partial' };
  await assert.rejects(store.writeApproval('change-one', badApproval as unknown as ApprovalRecord));

  const badChangeDrift = { version: 1, capabilities: { '../escape': makeDrift() } };
  await assert.rejects(store.writeChangeDrift('change-one', badChangeDrift as unknown as ChangeDriftRecord));
});

test('failed writes leave the previous file intact and no temporary files behind', async (t) => {
  const { store } = await makeRepo(t);
  const original = makeSession();
  await store.writeSession('change-one', original);

  const replacement: SessionRecord = {
    ...original,
    jobs: [
      ...(original.jobs ?? []),
      {
        phase: 'fix',
        agent: 'claude',
        model: 'opus',
        effort: 'high',
        at: '2026-12-29T12:00:00.000Z',
      },
    ],
  };
  await assert.rejects(
    store.writeSession('change-one', { ...replacement, version: 2 } as unknown as SessionRecord),
  );
  assert.deepEqual((await store.readSession('change-one')).value, original);

  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const dir = store.changeDir('change-one');
    await chmod(dir, 0o500);
    try {
      await assert.rejects(store.writeSession('change-one', replacement));
    } finally {
      await chmod(dir, 0o700);
    }
    assert.deepEqual((await store.readSession('change-one')).value, original);
  }

  const files = await listFiles(store.registryDir);
  assert.deepEqual(files.filter((file) => file.includes('.tmp')), []);
  assert.ok((await store.readSession('change-one')).value !== null);
});

test('removes a change registry including its change drift without touching other records', async (t) => {
  const { store } = await makeRepo(t);
  const round = makeRound('2026-12-29T10-00-00Z', '2026-12-29T10:00:00.000Z');

  await store.writeSession('archived', makeSession());
  await store.writeRound('archived', round);
  await store.writeDecisions('archived', makeDecisions());
  await store.writeApproval('archived', makeApproval());
  await store.writePrompt('archived', 'draft', 'prompt');
  await store.writeAccepted('archived', 'accepted');
  await store.writeChangeDrift('archived', { version: 1, capabilities: { 'spec-drift': makeDrift() } });
  await store.writeChangeDrift('other', { version: 1, capabilities: {} });
  await store.writeCapabilityDrift('spec-drift', makeDrift());

  await store.removeChange('archived');
  assert.equal((await store.readSession('archived')).value, null);
  assert.equal((await store.readRound('archived', round.id)).value, null);
  assert.equal((await store.readDecisions('archived')).value, null);
  assert.equal((await store.readApproval('archived')).value, null);
  assert.equal((await store.readPrompt('archived', 'draft')).value, null);
  assert.equal((await store.readAccepted('archived')).value, null);
  assert.equal((await store.readChangeDrift('archived')).value, null);
  assert.equal((await store.readChangeDrift('other')).value?.version, 1);
  assert.equal((await store.readCapabilityDrift('spec-drift')).value?.specHash, 'spec-hash-1');
  await assert.rejects(readdir(store.changeDir('archived')));

  await store.writeSession('archived', makeSession());
  assert.equal((await store.readSession('archived')).value?.drafter?.terminalId, 'term-1');
  assert.equal((await store.readApproval('archived')).value, null);
  assert.equal((await store.readDecisions('archived')).value, null);
  await store.removeChange('never-existed');
});
