import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { killIfSame, processStartTime, run } from '../../src/core/process.ts';
import { makeTempDir, removeDir, writeText } from '../helpers/temp.ts';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return condition();
}

async function readPids(file: string): Promise<number[]> {
  const ok = await waitFor(async () => {
    try {
      const text = await readFile(file, 'utf8');
      return text.trim().split('\n').length >= 2;
    } catch {
      return false;
    }
  });
  assert.equal(ok, true, 'process tree did not write its PIDs');
  const text = await readFile(file, 'utf8');
  return text
    .trim()
    .split('\n')
    .map((line) => Number.parseInt(line, 10));
}

async function writeTreeScript(dir: string): Promise<{ script: string; pidFile: string }> {
  const pidFile = path.join(dir, 'pids.txt');
  const script = await writeText(
    path.join(dir, 'tree.mjs'),
    `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n' + child.pid + '\\n');
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`,
  );
  return { script, pidFile };
}

test('run captures stdout, stderr, stdin, cwd and merged env', async (t) => {
  const dir = await makeTempDir();
  t.after(() => removeDir(dir));

  const result = await run(
    process.execPath,
    [
      '-e',
      'let data = ""; process.stdin.on("data", (chunk) => { data += chunk; }); process.stdin.on("end", () => { process.stdout.write(data.toUpperCase()); process.stderr.write("err"); console.log("|" + process.cwd() + "|" + process.env.EXTRA); });',
    ],
    { cwd: dir, env: { EXTRA: 'value' }, input: 'hello' },
  );
  assert.equal(result.failure, null);
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.match(result.stdout, /^HELLO\|/);
  const dirReal = await realpath(dir);
  assert.match(result.stdout, new RegExp(`\\|${dirReal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\|value`));
  assert.equal(result.stderr, 'err');
  assert.equal(result.error, undefined);
});

test('run returns spawn_error without throwing for a missing executable', async () => {
  const result = await run('/definitely/missing/executable', ['arg']);
  assert.equal(result.failure, 'spawn_error');
  assert.equal(result.code, null);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.equal(typeof result.error, 'string');
});

test('run returns non-zero exit code and aborted before spawn', async () => {
  const failed = await run(process.execPath, ['-e', 'process.exit(3)']);
  assert.equal(failed.failure, null);
  assert.equal(failed.code, 3);

  const controller = new AbortController();
  controller.abort();
  const aborted = await run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    signal: controller.signal,
  });
  assert.equal(aborted.failure, 'aborted');
  assert.equal(aborted.code, null);
});

test('timeout kills the process group including children', async (t) => {
  const dir = await makeTempDir();
  t.after(() => removeDir(dir));
  const { script, pidFile } = await writeTreeScript(dir);

  const result = await run(process.execPath, [script], { timeoutMs: 400 });
  assert.equal(result.failure, 'timeout');
  assert.equal(result.code, null);

  const [parentPid, childPid] = await readPids(pidFile);
  assert.ok(parentPid !== undefined && childPid !== undefined);
  assert.equal(
    await waitFor(() => !isAlive(parentPid) && !isAlive(childPid)),
    true,
    'timed-out process group is still alive',
  );
});

test('timeout escalates to SIGKILL when SIGTERM is ignored', async (t) => {
  const dir = await makeTempDir();
  t.after(() => removeDir(dir));
  const script = await writeText(
    path.join(dir, 'ignore-term.mjs'),
    `process.on('SIGTERM', () => {});
process.stdout.write('started\\n');
setInterval(() => {}, 1000);
`,
  );
  const started = Date.now();
  const result = await run(process.execPath, [script], { timeoutMs: 200 });
  const elapsed = Date.now() - started;
  assert.equal(result.failure, 'timeout');
  assert.equal(result.signal, 'SIGKILL');
  assert.ok(elapsed >= 500, `kill escalation happened too early (${elapsed} ms)`);
  assert.ok(elapsed < 3000, `kill escalation took too long (${elapsed} ms)`);
});

test('output_limit kills the process group and truncates output', async (t) => {
  const dir = await makeTempDir();
  t.after(() => removeDir(dir));
  const pidFile = path.join(dir, 'pids.txt');
  const noisy = await writeText(
    path.join(dir, 'noisy.mjs'),
    `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n' + child.pid + '\\n');
const chunk = 'x'.repeat(512);
setInterval(() => process.stdout.write(chunk), 5);
`,
  );
  const result = await run(process.execPath, [noisy], { maxOutputBytes: 200, timeoutMs: 5000 });
  assert.equal(result.failure, 'output_limit');
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 200);

  const [parentPid, childPid] = await readPids(pidFile);
  assert.ok(parentPid !== undefined && childPid !== undefined);
  assert.equal(
    await waitFor(() => !isAlive(parentPid) && !isAlive(childPid)),
    true,
    'output-limited process group is still alive',
  );
});

test('abort kills the process group including children', async (t) => {
  const dir = await makeTempDir();
  t.after(() => removeDir(dir));
  const { script, pidFile } = await writeTreeScript(dir);
  const controller = new AbortController();
  let spawnedPid: number | undefined;
  let spawnedAt: string | undefined;

  const pending = run(process.execPath, [script], {
    signal: controller.signal,
    timeoutMs: 10_000,
    onSpawn: ({ pid, startedAt }) => {
      spawnedPid = pid;
      spawnedAt = startedAt;
    },
  });
  const [parentPid, childPid] = await readPids(pidFile);
  assert.equal(spawnedPid, parentPid);
  assert.equal(typeof spawnedAt, 'string');
  controller.abort();
  const result = await pending;
  assert.equal(result.failure, 'aborted');
  assert.ok(parentPid !== undefined && childPid !== undefined);
  assert.equal(
    await waitFor(() => !isAlive(parentPid) && !isAlive(childPid)),
    true,
    'aborted process group is still alive',
  );
});

test('onSpawn reports a stable start time and killIfSame checks it', async (t) => {
  const dir = await makeTempDir();
  t.after(() => removeDir(dir));
  let spawned: { pid: number; startedAt: string } | undefined;
  const pending = run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    timeoutMs: 10_000,
    onSpawn: (info) => {
      spawned = info;
    },
  });
  assert.equal(await waitFor(() => spawned !== undefined), true);
  assert.ok(spawned !== undefined);
  const pid = spawned.pid;
  const startedAt = spawned.startedAt;
  assert.equal(await processStartTime(pid), startedAt);
  assert.equal(await processStartTime(pid), startedAt);

  assert.equal(await killIfSame(pid, 'not-the-start-time'), false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isAlive(pid), true);
  assert.equal(await killIfSame(pid, startedAt), true);
  await pending;
  assert.equal(await waitFor(() => !isAlive(pid)), true);
  assert.equal(await processStartTime(pid), null);
});

test('killIfSame kills the whole process group', async (t) => {
  const dir = await makeTempDir();
  t.after(() => removeDir(dir));
  const { script, pidFile } = await writeTreeScript(dir);
  let spawned: { pid: number; startedAt: string } | undefined;
  const pending = run(process.execPath, [script], {
    timeoutMs: 10_000,
    onSpawn: (info) => {
      spawned = info;
    },
  });
  const [parentPid, childPid] = await readPids(pidFile);
  assert.equal(await waitFor(() => spawned !== undefined), true);
  assert.ok(spawned !== undefined);
  assert.equal(spawned.pid, parentPid);
  assert.equal(await killIfSame(spawned.pid, spawned.startedAt), true);
  await pending;
  assert.ok(parentPid !== undefined && childPid !== undefined);
  assert.equal(
    await waitFor(() => !isAlive(parentPid) && !isAlive(childPid)),
    true,
    'process group survived killIfSame',
  );
});

test('killIfSame does not kill a reused or different PID', async (t) => {
  const dir = await makeTempDir();
  t.after(() => removeDir(dir));
  const spawnSleeper = () =>
    new Promise<{ pid: number; startedAt: string; done: Promise<unknown> }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('sleeper did not start')), 3000);
      const done = run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        timeoutMs: 10_000,
        onSpawn: (info) => {
          clearTimeout(timeout);
          resolve({ ...info, done });
        },
      });
    });
  const first = await spawnSleeper();
  const second = await spawnSleeper();

  assert.equal(await killIfSame(second.pid, first.startedAt), false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isAlive(second.pid), true);

  assert.equal(await killIfSame(first.pid, first.startedAt), true);
  assert.equal(await killIfSame(second.pid, second.startedAt), true);
  await first.done;
  await second.done;
  assert.equal(await waitFor(() => !isAlive(first.pid) && !isAlive(second.pid)), true);
});
