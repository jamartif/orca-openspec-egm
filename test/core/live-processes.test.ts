import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  LiveProcessRegistry,
  type LiveProcessEntry,
  type LiveProcessStorage,
  type OrphanOutcome,
} from '../../src/core/live-processes.ts';
import { processStartTime, run } from '../../src/core/process.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await delay(20);
  }
  return condition();
}

async function makeTemp(t: TestContext, prefix = 'orca-egm-live-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function spawnSleeper(
  t: TestContext,
): Promise<{ pid: number; startedAt: string; done: Promise<unknown> }> {
  let settle: (info: { pid: number; startedAt: string }) => void = () => undefined;
  const spawnInfo = new Promise<{ pid: number; startedAt: string }>((resolve) => {
    settle = resolve;
  });
  const done = run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    timeoutMs: 10_000,
    onSpawn: (info) => settle(info),
  });
  const info = await Promise.race([
    spawnInfo,
    delay(3000).then(() => {
      throw new Error('sleeper process did not start');
    }),
  ]);
  t.after(async () => {
    try {
      process.kill(info.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    await done.catch(() => undefined);
  });
  return { ...info, done };
}

function entry(overrides: Partial<LiveProcessEntry> & { pid: number }): LiveProcessEntry {
  return {
    pid: overrides.pid,
    startedAt: overrides.startedAt ?? `start-${String(overrides.pid)}`,
    snapshotDirs: overrides.snapshotDirs ?? [],
    record: overrides.record ?? {
      kind: 'round',
      repoRoot: '/repo',
      change: 'demo',
      id: 'round-1',
    },
  };
}

test('serialises concurrent updates so entries are not lost', async () => {
  let raw: string | null = null;
  let inFlight = 0;
  let maxInFlight = 0;
  const storage: LiveProcessStorage = {
    async get() {
      await delay(3);
      return raw;
    },
    async set(value) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(8);
      raw = value;
      inFlight -= 1;
    },
  };
  const registry = new LiveProcessRegistry(storage);

  const entries = [entry({ pid: 101 }), entry({ pid: 102 }), entry({ pid: 103 })];
  await Promise.all(entries.map((item) => registry.add(item)));
  assert.equal(maxInFlight, 1);
  const listed = await registry.list();
  assert.deepEqual(listed.map((item) => item.pid).sort(), [101, 102, 103]);

  await Promise.all([
    registry.remove(101, 'start-101'),
    registry.add(entry({ pid: 104 })),
    registry.remove(102, 'start-102'),
    registry.add(entry({ pid: 105 })),
  ]);
  const after = await registry.list();
  assert.deepEqual(after.map((item) => item.pid).sort(), [103, 104, 105]);
  assert.equal(maxInFlight, 1);

  await registry.remove(103, 'wrong-start');
  assert.equal((await registry.list()).length, 3);
});

test('treats missing or corrupt storage as an empty list', async () => {
  for (const raw of [null, '', 'not json', '{"version":99,"processes":[]}', '{"processes":"no"}']) {
    const registry = new LiveProcessRegistry({
      get: () => raw,
      set: () => undefined,
    });
    assert.deepEqual(await registry.list(), []);
  }
  let stored = '';
  const registry = new LiveProcessRegistry({
    get: () => stored,
    set: (value) => {
      stored = value;
    },
  });
  await registry.add(entry({ pid: 7 }));
  const parsed = JSON.parse(stored) as { version: number; processes: LiveProcessEntry[] };
  assert.equal(parsed.version, 1);
  assert.equal(parsed.processes.length, 1);
  assert.equal(parsed.processes[0]?.pid, 7);
  assert.deepEqual(parsed.processes[0]?.record, {
    kind: 'round',
    repoRoot: '/repo',
    change: 'demo',
    id: 'round-1',
  });
});

test('recover kills matching survivors, removes only safe snapshot folders and reports records', async (t) => {
  const tempRoot = await makeTemp(t);
  const otherRoot = await makeTemp(t, 'orca-egm-other-');
  let raw: string | null = null;
  const registry = new LiveProcessRegistry({
    get: () => raw,
    set: (value) => {
      raw = value;
    },
  });

  const valid = path.join(tempRoot, 'orca-openspec-egm-code-valid');
  const parent = path.join(tempRoot, 'orca-openspec-egm-parent');
  const nested = path.join(parent, 'child');
  const wrongPrefix = path.join(tempRoot, 'not-ours');
  const outside = path.join(otherRoot, 'orca-openspec-egm-code-outside');
  const linkTarget = path.join(otherRoot, 'orca-openspec-egm-link-target');
  const link = path.join(tempRoot, 'orca-openspec-egm-link');
  await mkdir(valid, { recursive: true });
  await mkdir(nested, { recursive: true });
  await mkdir(wrongPrefix, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(linkTarget, { recursive: true });
  await symlink(linkTarget, link);

  const sleeper = await spawnSleeper(t);

  await registry.add(
    entry({
      pid: sleeper.pid,
      startedAt: sleeper.startedAt,
      snapshotDirs: [valid, wrongPrefix, nested, outside, link],
      record: { kind: 'round', repoRoot: '/repo', change: 'demo', id: 'round-9' },
    }),
  );
  await registry.add(
    entry({
      pid: 2_000_000,
      startedAt: 'stale-start',
      snapshotDirs: [valid, valid],
      record: { kind: 'round', repoRoot: '/repo', change: 'demo', id: 'round-9' },
    }),
  );
  await registry.add(
    entry({
      pid: 2_000_001,
      startedAt: 'stale-compare',
      snapshotDirs: [],
      record: { kind: 'comparison', repoRoot: '/repo', capability: 'demo-cap', id: 'demo-cap' },
    }),
  );

  const callbacks: { kind: string; id: string; outcome: OrphanOutcome }[] = [];
  const result = await registry.recover({
    tempRoot,
    onRecord: (ref, outcome) => {
      callbacks.push({ kind: ref.kind, id: ref.id, outcome });
    },
  });
  await sleeper.done;

  assert.equal(await waitFor(async () => (await processStartTime(sleeper.pid)) === null), true);
  assert.equal(result.killed.length, 1);
  assert.equal(result.killed[0]?.pid, sleeper.pid);
  assert.equal(result.entries.length, 3);
  assert.equal(existsSync(valid), false);
  assert.equal(existsSync(wrongPrefix), true);
  assert.equal(existsSync(parent), true);
  assert.equal(existsSync(nested), true);
  assert.equal(existsSync(outside), true);
  assert.equal(existsSync(linkTarget), true);
  assert.equal(result.removedDirs.includes(valid), true);
  assert.equal(result.skippedDirs.includes(wrongPrefix), true);
  assert.equal(result.skippedDirs.includes(nested), true);
  assert.equal(result.skippedDirs.includes(outside), true);
  assert.equal(result.skippedDirs.includes(link), true);
  assert.deepEqual(callbacks, [
    { kind: 'round', id: 'round-9', outcome: 'interrupted' },
    { kind: 'comparison', id: 'demo-cap', outcome: 'failed' },
  ]);
  assert.deepEqual(await registry.list(), []);
});

test('recover does not kill a reused PID with a different start time', async (t) => {
  const tempRoot = await makeTemp(t);
  let raw: string | null = null;
  const registry = new LiveProcessRegistry({
    get: () => raw,
    set: (value) => {
      raw = value;
    },
  });

  const sleeper = await spawnSleeper(t);
  await registry.add(
    entry({
      pid: sleeper.pid,
      startedAt: 'a-different-start-time',
      snapshotDirs: [],
    }),
  );
  const result = await registry.recover({ tempRoot });
  assert.equal(result.killed.length, 0);
  assert.notEqual(await processStartTime(sleeper.pid), null);
  process.kill(sleeper.pid, 'SIGKILL');
  await sleeper.done;
});
