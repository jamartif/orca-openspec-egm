import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  computePlan,
  diffHashes,
  listPlanFiles,
  normalizePlanFile,
} from '../../src/core/plan.ts';

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'openspec-egm-plan-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function write(root: string, rel: string, content: string): void {
  const full = join(root, ...rel.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function makeChange(root: string): string {
  const change = join(root, 'change');
  write(change, 'proposal.md', '# Proposal\n');
  write(change, 'design.md', '# Design\n');
  write(change, 'tasks.md', '# Tasks\n- [ ] 1.1 first\n- [ ] 1.2 second\n');
  write(change, '.openspec.yaml', 'schema: spec-driven\n');
  write(change, 'specs/alpha/spec.md', '## Alpha\n');
  write(change, 'specs/beta/nested/spec.md', '## Beta\n');
  write(change, 'specs/alpha/notes.md', 'ignored\n');
  write(change, 'notes.md', 'ignored\n');
  return change;
}

test('lists the plan files sorted and ignores other files', () => {
  withTempDir((dir) => {
    const change = makeChange(dir);
    assert.deepEqual(listPlanFiles(change), [
      '.openspec.yaml',
      'design.md',
      'proposal.md',
      'specs/alpha/spec.md',
      'specs/beta/nested/spec.md',
      'tasks.md',
    ]);
    const plan = computePlan(change);
    assert.deepEqual(plan.files, listPlanFiles(change));
    assert.deepEqual(Object.keys(plan.fileHashes), plan.files);
    assert.match(plan.planHash, /^[0-9a-f]{64}$/);
    for (const hash of Object.values(plan.fileHashes)) {
      assert.match(hash, /^[0-9a-f]{64}$/);
    }
  });
});

test('marking tasks does not alter the plan hash or file hashes', () => {
  withTempDir((dir) => {
    const change = makeChange(dir);
    const before = computePlan(change);
    write(
      change,
      'tasks.md',
      '# Tasks\n- [x] 1.1 first\n- [X] 1.2 second\n',
    );
    const after = computePlan(change);
    assert.equal(after.planHash, before.planHash);
    assert.deepEqual(after.fileHashes, before.fileHashes);
    assert.equal(
      normalizePlanFile('tasks.md', '- [x] done\n  * [X] nested\n1. [x] ordered\n'),
      '- [ ] done\n  * [ ] nested\n1. [ ] ordered\n',
    );
    assert.equal(normalizePlanFile('proposal.md', '- [x] done\n'), '- [x] done\n');
  });
});

test('changing line endings does not alter the plan hash or file hashes', () => {
  withTempDir((dir) => {
    const change = makeChange(dir);
    const before = computePlan(change);
    write(change, 'proposal.md', '# Proposal\r\nline\r\n');
    write(change, 'design.md', '# Design\rline\r');
    const withCrlf = computePlan(change);
    write(change, 'proposal.md', '# Proposal\nline\n');
    write(change, 'design.md', '# Design\nline\n');
    const after = computePlan(change);
    assert.equal(withCrlf.planHash, after.planHash);
    assert.deepEqual(withCrlf.fileHashes, after.fileHashes);
    assert.notEqual(after.planHash, before.planHash);
  });
});

test('editing, adding or removing a plan file changes the plan hash', () => {
  withTempDir((dir) => {
    const change = makeChange(dir);
    const base = computePlan(change);

    write(change, 'proposal.md', '# Proposal edited\n');
    const edited = computePlan(change);
    assert.notEqual(edited.planHash, base.planHash);
    assert.notEqual(edited.fileHashes['proposal.md'], base.fileHashes['proposal.md']);
    assert.equal(edited.fileHashes['design.md'], base.fileHashes['design.md']);

    write(change, 'specs/gamma/spec.md', '## Gamma\n');
    const added = computePlan(change);
    assert.notEqual(added.planHash, edited.planHash);
    assert.equal(added.fileHashes['specs/gamma/spec.md'] !== undefined, true);

    unlinkSync(join(change, 'design.md'));
    const removed = computePlan(change);
    assert.notEqual(removed.planHash, added.planHash);
    assert.equal(removed.fileHashes['design.md'], undefined);
  });
});

test('path and content are framed unambiguously', () => {
  withTempDir((dir) => {
    const first = join(dir, 'first');
    const second = join(dir, 'second');
    write(first, 'specs/a/spec.md', 'same content');
    write(second, 'specs/b/spec.md', 'same content');
    assert.notEqual(computePlan(first).planHash, computePlan(second).planHash);
    write(first, 'specs/a/spec.md', 'same');
    write(first, 'specs/a/x.md', ' content');
    assert.equal(listPlanFiles(first).includes('specs/a/x.md'), false);
  });
});

test('diff reports added, removed and changed files', () => {
  const before = { 'a.md': '1', 'b.md': '2', 'c.md': '3' };
  const after = { 'b.md': '2', 'c.md': '4', 'd.md': '5' };
  assert.deepEqual(diffHashes(before, after), {
    added: ['d.md'],
    removed: ['a.md'],
    changed: ['c.md'],
  });
  assert.deepEqual(diffHashes(before, before), {
    added: [],
    removed: [],
    changed: [],
  });
});

test('does not follow symlinks out of the change folder', () => {
  withTempDir((dir) => {
    const change = makeChange(dir);
    const outside = join(dir, 'outside');
    write(outside, 'spec.md', 'OUTSIDE SPEC\n');
    write(outside, 'proposal.md', 'OUTSIDE PROPOSAL\n');

    unlinkSync(join(change, 'design.md'));
    symlinkSync(join(outside, 'proposal.md'), join(change, 'design.md'));
    symmetricSpecLink(outside, change);
    mkdirSync(join(change, 'specs', 'evil'), { recursive: true });
    symlinkSync(
      join(outside, 'spec.md'),
      join(change, 'specs', 'evil', 'spec.md'),
    );

    const before = computePlan(change);
    assert.equal(before.files.includes('design.md'), false);
    assert.equal(before.files.includes('specs/evil/spec.md'), false);
    assert.equal(before.files.includes('specs/alpha/spec.md'), true);

    write(outside, 'spec.md', 'OUTSIDE SPEC CHANGED\n');
    write(outside, 'proposal.md', 'OUTSIDE PROPOSAL CHANGED\n');
    const after = computePlan(change);
    assert.equal(after.planHash, before.planHash);
  });
});

function symmetricSpecLink(outside: string, change: string): void {
  const specsDir = join(change, 'specs');
  symlinkSync(outside, join(specsDir, 'linked-outside'));
}
