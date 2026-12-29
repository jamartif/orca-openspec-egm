import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute } from 'node:path';
import {
  createReviewSnapshots,
  DEFAULT_SNAPSHOT_LIMITS,
  isSnapshotExcluded,
  SnapshotError,
} from '../../src/core/snapshot.ts';

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'openspec-egm-snapshot-'));
  return (async () => {
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function write(root: string, rel: string, content: string | Buffer): void {
  const full = join(root, ...rel.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function git(root: string, args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
}

async function expectSnapshotError(
  promise: Promise<unknown>,
  reason: string,
): Promise<SnapshotError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SnapshotError, `expected SnapshotError, got ${String(error)}`);
    assert.equal(error.reason, reason);
    return error;
  }
  assert.fail(`expected SnapshotError with reason ${reason}`);
}

test('creates full and plan-only copies excluding secrets, agent files, symlinks and oversized files', async () => {
  await withTempDir(async (root) => {
    const repo = join(root, 'repo');
    const tempRoot = join(root, 'tmp');
    mkdirSync(repo, { recursive: true });
    mkdirSync(tempRoot, { recursive: true });
    git(repo, ['init', '-q']);
    write(repo, '.gitignore', 'ignored.txt\nopenspec/\n');

    write(repo, 'tracked/visible.txt', 'visible code\n');
    write(repo, 'untracked.txt', 'untracked code\n');
    write(repo, 'ignored.txt', 'secret ignored\n');
    write(repo, 'deleted.txt', 'tracked then removed\n');
    git(repo, ['add', '.gitignore', 'tracked/visible.txt', 'deleted.txt']);
    unlinkSync(join(repo, 'deleted.txt'));

    const secretFiles = [
      '.env',
      'nested/.env.local',
      'certs/server.pem',
      'certs/client.key',
      'keystore.p12',
      'ssh/id_rsa',
      'ssh/id_ed25519.pub',
      'credentials.json',
      'config/credentials-prod.json',
      '.npmrc',
      '.netrc',
    ];
    for (const rel of secretFiles) write(repo, rel, 'secret\n');

    const agentFiles = [
      'CLAUDE.md',
      'nested/CLAUDE.md',
      'AGENTS.md',
      'nested/AGENTS.md',
      '.claude/settings.json',
      'nested/.claude/commands/review.md',
      '.codex/config.toml',
      'nested/.codex/rules.md',
      '.agents/notes.md',
      '.mcp.json',
      'nested/.mcp.json',
    ];
    for (const rel of agentFiles) write(repo, rel, 'agent instructions\n');

    write(repo, 'big.bin', Buffer.alloc(5 * 1024 * 1024 + 1, 1));
    write(repo, 'outside-secret.txt', 'outside\n');
    symlinkSync(join(repo, 'tracked/visible.txt'), join(repo, 'link-inside.txt'));
    symlinkSync(join(root, 'outside-secret.txt'), join(repo, 'link-outside.txt'));

    const changeDir = join(repo, 'openspec', 'changes', 'demo');
    write(changeDir, 'proposal.md', '# Proposal\n');
    write(changeDir, 'design.md', '# Design\n');
    write(changeDir, 'tasks.md', '# Tasks\n- [ ] 1.1 do it\n');
    write(changeDir, '.openspec.yaml', 'schema: spec-driven\n');
    write(changeDir, 'specs/foo/spec.md', '## Delta\n');
    write(repo, 'openspec/specs/foo/spec.md', '## Foo base\n');
    write(repo, 'openspec/specs/bar/spec.md', '## Bar untouched\n');

    const snapshots = await createReviewSnapshots({ repoRoot: repo, changeDir, tempRoot });
    try {
      const full = snapshots.full;
      const plan = snapshots.planOnly;
      assert.equal(existsSync(full.root), true);
      assert.equal(existsSync(plan.root), true);
      for (const copyRoot of [full.root, plan.root]) {
        const rel = relative(repo, copyRoot);
        assert.equal(rel.startsWith('..') || isAbsolute(rel), true);
        assert.equal(relative(tempRoot, copyRoot).startsWith('..'), false);
      }

      assert.equal(full.files.includes('tracked/visible.txt'), true);
      assert.equal(full.files.includes('untracked.txt'), true);
      assert.equal(full.files.includes('openspec/changes/demo/proposal.md'), true);
      assert.equal(full.files.includes('openspec/changes/demo/design.md'), true);
      assert.equal(full.files.includes('openspec/changes/demo/tasks.md'), true);
      assert.equal(full.files.includes('openspec/changes/demo/.openspec.yaml'), true);
      assert.equal(full.files.includes('openspec/changes/demo/specs/foo/spec.md'), true);
      assert.equal(full.files.includes('openspec/specs/foo/spec.md'), true);
      assert.equal(full.files.includes('openspec/specs/bar/spec.md'), false);
      assert.equal(full.files.includes('ignored.txt'), false);
      assert.equal(full.files.includes('deleted.txt'), false);
      assert.equal(full.files.includes('link-inside.txt'), false);
      assert.equal(full.files.includes('link-outside.txt'), false);
      assert.equal(full.files.includes('big.bin'), false);
      for (const rel of [...secretFiles, ...agentFiles]) {
        assert.equal(full.files.includes(rel), false, `${rel} should be excluded`);
        assert.equal(existsSync(join(full.root, ...rel.split('/'))), false);
      }
      assert.equal(existsSync(join(full.root, 'link-inside.txt')), false);
      assert.equal(existsSync(join(full.root, 'big.bin')), false);
      assert.equal(
        readFileSync(join(full.root, 'tracked', 'visible.txt'), 'utf8'),
        'visible code\n',
      );
      assert.equal(
        readFileSync(
          join(full.root, 'openspec', 'changes', 'demo', 'proposal.md'),
          'utf8',
        ),
        '# Proposal\n',
      );
      assert.equal(
        readFileSync(join(full.root, 'openspec', 'specs', 'foo', 'spec.md'), 'utf8'),
        '## Foo base\n',
      );

      assert.deepEqual(plan.files, [
        'openspec/changes/demo/.openspec.yaml',
        'openspec/changes/demo/design.md',
        'openspec/changes/demo/proposal.md',
        'openspec/changes/demo/specs/foo/spec.md',
        'openspec/changes/demo/tasks.md',
        'openspec/specs/foo/spec.md',
      ]);
      assert.equal(existsSync(join(plan.root, 'tracked', 'visible.txt')), false);
      assert.equal(existsSync(join(plan.root, 'untracked.txt')), false);
      assert.equal(existsSync(join(plan.root, 'big.bin')), false);
      assert.equal(existsSync(join(plan.root, '.env')), false);
      assert.equal(
        readFileSync(join(plan.root, 'openspec', 'specs', 'foo', 'spec.md'), 'utf8'),
        '## Foo base\n',
      );

      await snapshots.dispose();
      assert.equal(existsSync(full.root), false);
      assert.equal(existsSync(plan.root), false);
      await snapshots.dispose();
    } finally {
      await snapshots.dispose();
    }
  });
});

test('copies an explicitly listed ignored plan file and fails when one is missing', async () => {
  await withTempDir(async (root) => {
    const repo = join(root, 'repo');
    const tempRoot = join(root, 'tmp');
    mkdirSync(repo, { recursive: true });
    mkdirSync(tempRoot, { recursive: true });
    git(repo, ['init', '-q']);
    write(repo, '.gitignore', 'openspec/\n');
    write(repo, 'openspec/changes/demo/proposal.md', '# Ignored plan\n');
    write(repo, 'openspec/specs/foo/spec.md', '# Base spec\n');

    const snapshots = await createReviewSnapshots({
      repoRoot: repo,
      planFiles: ['openspec/changes/demo/proposal.md'],
      baseSpecs: ['openspec/specs/foo/spec.md'],
      tempRoot,
    });
    try {
      assert.equal(
        snapshots.full.files.includes('openspec/changes/demo/proposal.md'),
        true,
      );
      assert.equal(snapshots.full.files.includes('openspec/specs/foo/spec.md'), true);
      assert.equal(
        readFileSync(
          join(snapshots.planOnly.root, 'openspec', 'changes', 'demo', 'proposal.md'),
          'utf8',
        ),
        '# Ignored plan\n',
      );
    } finally {
      await snapshots.dispose();
    }

    await expectSnapshotError(
      createReviewSnapshots({
        repoRoot: repo,
        planFiles: ['openspec/changes/demo/missing.md'],
        tempRoot,
      }),
      'missing_file',
    );
    await expectSnapshotError(
      createReviewSnapshots({
        repoRoot: repo,
        planFiles: ['openspec/changes/demo/proposal.md'],
        baseSpecs: ['openspec/specs/missing/spec.md'],
        tempRoot,
      }),
      'missing_file',
    );
    assert.deepEqual(readdirSync(tempRoot), []);
  });
});

test('never escapes the repository and rejects unsafe explicit paths and symlinks', async () => {
  await withTempDir(async (root) => {
    const repo = join(root, 'repo');
    const tempRoot = join(root, 'tmp');
    mkdirSync(repo, { recursive: true });
    mkdirSync(tempRoot, { recursive: true });
    git(repo, ['init', '-q']);
    write(root, 'outside.md', '# Outside\n');
    write(repo, 'openspec/changes/demo/proposal.md', '# Plan\n');
    symlinkSync(join(root, 'outside.md'), join(repo, 'openspec/changes/demo/link.md'));

    await expectSnapshotError(
      createReviewSnapshots({ repoRoot: repo, planFiles: ['../outside.md'], tempRoot }),
      'unsafe_path',
    );
    await expectSnapshotError(
      createReviewSnapshots({ repoRoot: repo, planFiles: ['/etc/hosts'], tempRoot }),
      'unsafe_path',
    );
    await expectSnapshotError(
      createReviewSnapshots({
        repoRoot: repo,
        planFiles: ['openspec/changes/demo/link.md'],
        tempRoot,
      }),
      'unsafe_path',
    );
    await expectSnapshotError(
      createReviewSnapshots({
        repoRoot: repo,
        planFiles: ['openspec/changes/demo/proposal.md'],
        tempRoot: join(repo, 'inside-repo-tmp'),
      }),
      'unsafe_path',
    );
    assert.equal(existsSync(join(repo, 'inside-repo-tmp', 'orca-openspec-egm-code-x')), false);
    if (existsSync(join(repo, 'inside-repo-tmp'))) {
      assert.deepEqual(readdirSync(join(repo, 'inside-repo-tmp')), []);
    }
    assert.deepEqual(readdirSync(tempRoot), []);
  });
});

test('enforces injectable file, byte and per-file limits', async () => {
  await withTempDir(async (root) => {
    const repo = join(root, 'repo');
    const tempRoot = join(root, 'tmp');
    mkdirSync(repo, { recursive: true });
    mkdirSync(tempRoot, { recursive: true });
    git(repo, ['init', '-q']);
    write(repo, 'a.txt', '12345678');
    write(repo, 'b.txt', '12345678');
    write(repo, 'c.txt', 'x');

    await expectSnapshotError(
      createReviewSnapshots({
        repoRoot: repo,
        planFiles: ['a.txt'],
        tempRoot,
        limits: { maxFiles: 2 },
      }),
      'repo_too_large',
    );
    assert.deepEqual(readdirSync(tempRoot), []);

    await expectSnapshotError(
      createReviewSnapshots({
        repoRoot: repo,
        planFiles: ['a.txt'],
        tempRoot,
        limits: { maxBytes: 10 },
      }),
      'repo_too_large',
    );
    assert.deepEqual(readdirSync(tempRoot), []);

    const filtered = await createReviewSnapshots({
      repoRoot: repo,
      planFiles: ['a.txt'],
      tempRoot,
      limits: { maxFileBytes: 10 },
    });
    try {
      assert.equal(filtered.full.files.includes('a.txt'), true);
      assert.equal(filtered.full.files.includes('b.txt'), true);
      assert.equal(filtered.full.files.includes('c.txt'), true);
    } finally {
      await filtered.dispose();
    }

    write(repo, 'big.txt', '012345678901');
    const filteredBig = await createReviewSnapshots({
      repoRoot: repo,
      planFiles: ['a.txt'],
      tempRoot,
      limits: { maxFileBytes: 10 },
    });
    try {
      assert.equal(filteredBig.full.files.includes('big.txt'), false);
    } finally {
      await filteredBig.dispose();
    }

    await expectSnapshotError(
      createReviewSnapshots({
        repoRoot: repo,
        planFiles: ['big.txt'],
        tempRoot,
        limits: { maxFileBytes: 10 },
      }),
      'file_too_large',
    );
    assert.deepEqual(readdirSync(tempRoot), []);
    assert.equal(DEFAULT_SNAPSHOT_LIMITS.maxFiles, 50_000);
    assert.equal(DEFAULT_SNAPSHOT_LIMITS.maxBytes, 1024 * 1024 * 1024);
    assert.equal(DEFAULT_SNAPSHOT_LIMITS.maxFileBytes, 5 * 1024 * 1024);
  });
});

test('excluded names are matched at any depth', () => {
  assert.equal(isSnapshotExcluded('.env'), true);
  assert.equal(isSnapshotExcluded('a/.env.production'), true);
  assert.equal(isSnapshotExcluded('a/b/key.pem'), true);
  assert.equal(isSnapshotExcluded('a/b/id_ed25519'), true);
  assert.equal(isSnapshotExcluded('a/credentials-prod.json'), true);
  assert.equal(isSnapshotExcluded('.claude/settings.json'), true);
  assert.equal(isSnapshotExcluded('a/.codex/config.toml'), true);
  assert.equal(isSnapshotExcluded('a/.agents/instructions.md'), true);
  assert.equal(isSnapshotExcluded('a/CLAUDE.md'), true);
  assert.equal(isSnapshotExcluded('a/AGENTS.md'), true);
  assert.equal(isSnapshotExcluded('a/.mcp.json'), true);
  assert.equal(isSnapshotExcluded('src/claude.ts'), false);
  assert.equal(isSnapshotExcluded('README.md'), false);
});

test('cleans up created copies when a copy fails', async () => {
  await withTempDir(async (root) => {
    const repo = join(root, 'repo');
    const tempRoot = join(root, 'tmp');
    mkdirSync(repo, { recursive: true });
    mkdirSync(tempRoot, { recursive: true });
    git(repo, ['init', '-q']);
    write(repo, 'locked.txt', 'cannot read\n');
    chmodSync(join(repo, 'locked.txt'), 0o000);
    try {
      const result = await createReviewSnapshots({
        repoRoot: repo,
        planFiles: ['locked.txt'],
        tempRoot,
      }).then(
        (snapshots) => {
          void snapshots.dispose();
          return 'copied';
        },
        (error: unknown) => {
          assert.ok(error instanceof SnapshotError);
          assert.equal(error.reason, 'copy_failed');
          return 'failed';
        },
      );
      assert.equal(result, 'failed');
      assert.deepEqual(readdirSync(tempRoot), []);
    } finally {
      chmodSync(join(repo, 'locked.txt'), 0o600);
    }
  });
});
