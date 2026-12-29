import test from 'node:test';
import assert from 'node:assert/strict';
import { killIfSame, processStartTime, run } from '../../src/core/process.ts';

// The parent obeys SIGTERM; its child ignores it and holds none of our pipes.
const PARENT = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.send('up');setInterval(()=>{},1000)"], { stdio: ['ignore','ignore','ignore','ipc'] });
child.on('message', () => { process.stdout.write(String(child.pid) + '\\n'); });
setInterval(()=>{}, 1000);
`;

async function goneSoon(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i += 1) {
    if ((await processStartTime(pid)) === null) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test('a timeout also ends a grandchild that ignores SIGTERM', async () => {
  const result = await run(process.execPath, ['-e', PARENT], { timeoutMs: 1000 });
  assert.equal(result.failure, 'timeout');
  const pid = Number(result.stdout.trim());
  assert.ok(pid > 1);
  const gone = await goneSoon(pid);
  if (!gone) process.kill(pid, 'SIGKILL');
  assert.ok(gone);
});

test('killIfSame also ends a grandchild that ignores SIGTERM', async () => {
  const controller = new AbortController();
  let leader: { pid: number; startedAt: string } | undefined;
  const running = run(process.execPath, ['-e', PARENT], {
    timeoutMs: 15_000,
    signal: controller.signal,
    onSpawn: (spawned) => {
      leader = spawned;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.ok(leader);
  assert.equal(await killIfSame(leader.pid, leader.startedAt), true);
  const pid = Number((await running).stdout.trim());
  const gone = await goneSoon(pid);
  if (!gone) process.kill(pid, 'SIGKILL');
  assert.ok(gone);
});

test('inheritEnv: false passes only the given variables', async () => {
  process.env.EGM_TEST_LEAK = 'leak';
  try {
    const result = await run(process.execPath, ['-p', 'String(process.env.EGM_TEST_LEAK) + process.env.ONLY'], {
      inheritEnv: false,
      env: { ONLY: 'yes' },
    });
    assert.equal(result.stdout.trim(), 'undefinedyes');
  } finally {
    delete process.env.EGM_TEST_LEAK;
  }
});
