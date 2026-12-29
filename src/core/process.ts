import { spawn, execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';

export type RunOptions = {
  cwd?: string;
  env?: Record<string, string>;
  /** false: the child gets only `env`. Default true: `env` is added to ours. */
  inheritEnv?: boolean;
  input?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  onSpawn?: (p: { pid: number; startedAt: string }) => void;
};

export type RunResult = {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  failure: null | 'timeout' | 'output_limit' | 'aborted' | 'spawn_error';
  error?: string;
};

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const KILL_GRACE_MS = 500;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendGroupSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
      try {
        process.kill(pid, signal);
      } catch {
        // Process is already gone.
      }
    }
  }
}

/** Only the group: the leader's PID may already belong to another process. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // No member is left.
  }
}

export function run(
  file: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        failure: 'aborted',
        error: 'Aborted before start',
      });
      return;
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalOutputBytes = 0;
    let failure: RunResult['failure'] = null;
    let failureError: string | undefined;
    let closeCode: number | null = null;
    let closeSignal: string | null = null;
    let settled = false;
    let terminating = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let abortListener: (() => void) | undefined;
    let started: Promise<void> = Promise.resolve();

    const env: NodeJS.ProcessEnv = options.inheritEnv === false ? {} : { ...process.env };
    if (options.env) {
      for (const [key, value] of Object.entries(options.env)) {
        env[key] = value;
      }
    }

    let child: ChildProcess;
    try {
      child = spawn(file, [...args], {
        cwd: options.cwd,
        env,
        shell: false,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        failure: 'spawn_error',
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    function setFailure(kind: Exclude<RunResult['failure'], null>, message: string): void {
      if (failure === null) {
        failure = kind;
        failureError = message;
      }
    }

    function terminate(): void {
      if (terminating) return;
      terminating = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (child.pid === undefined) return;
      sendGroupSignal(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (child.pid !== undefined) sendGroupSignal(child.pid, 'SIGKILL');
      }, KILL_GRACE_MS);
    }

    function finalize(): void {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      // The leader is gone, but children that ignored SIGTERM may remain in its group.
      if (terminating && child.pid !== undefined) killGroup(child.pid);
      if (abortListener && options.signal) {
        options.signal.removeEventListener('abort', abortListener);
      }
      void started.then(() => {
        const result: RunResult = {
          code: failure === 'spawn_error' ? null : closeCode,
          signal: failure === 'spawn_error' ? null : closeSignal,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          failure,
        };
        if (failureError !== undefined) result.error = failureError;
        resolve(result);
      });
    }

    function append(chunks: Buffer[], chunk: Buffer): void {
      if (settled || terminating) return;
      if (maxOutputBytes > 0 && totalOutputBytes + chunk.length > maxOutputBytes) {
        const remaining = Math.max(0, maxOutputBytes - totalOutputBytes);
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          totalOutputBytes += remaining;
        }
        setFailure('output_limit', `Output exceeded ${maxOutputBytes} bytes`);
        terminate();
        return;
      }
      chunks.push(chunk);
      totalOutputBytes += chunk.length;
    }

    child.stdout?.on('data', (chunk: Buffer) => append(stdoutChunks, Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => append(stderrChunks, Buffer.from(chunk)));
    child.stdin?.on('error', () => {
      // Ignore EPIPE when the process exits before reading its input.
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();

    child.on('error', (err) => {
      if (failure === null) {
        failure = 'spawn_error';
        failureError = err.message;
      }
      finalize();
    });

    child.on('close', (code, signal) => {
      closeCode = code;
      closeSignal = signal;
      finalize();
    });

    const pid = child.pid;
    if (pid !== undefined) {
      if (options.onSpawn) {
        started = processStartTime(pid).then((time) => {
          try {
            options.onSpawn?.({ pid, startedAt: time ?? new Date().toISOString() });
          } catch {
            // A failing observer must not break the process result.
          }
        });
      }
      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          setFailure('timeout', `Timed out after ${timeoutMs} ms`);
          terminate();
        }, timeoutMs);
      }
      if (options.signal) {
        abortListener = () => {
          setFailure('aborted', 'Aborted');
          terminate();
        };
        options.signal.addEventListener('abort', abortListener, { once: true });
      }
    }
  });
}

function readText(path: string): Promise<string | null> {
  return readFile(path, 'utf8').then(
    (text) => text,
    () => null,
  );
}

async function linuxStartTime(pid: number): Promise<string | null> {
  const stat = await readText(`/proc/${pid}/stat`);
  if (stat === null) return null;
  const closeParen = stat.lastIndexOf(')');
  if (closeParen < 0) return null;
  const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
  const state = fields[0];
  const startTime = fields[19];
  if (!state || state === 'Z' || !startTime) return null;
  const bootId = (await readText('/proc/sys/kernel/random/boot_id'))?.trim();
  return `${bootId ?? 'boot'}:${pid}:${startTime}`;
}

function psStartTime(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 5000 },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const value = stdout.trim().replace(/\s+/g, ' ');
        resolve(value.length > 0 ? `${pid}:${value}` : null);
      },
    );
  });
}

export async function processStartTime(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') return linuxStartTime(pid);
  return psStartTime(pid);
}

export async function killIfSame(pid: number, startedAt: string): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  if (startedAt.length === 0) return false;
  const current = await processStartTime(pid);
  if (current === null || current !== startedAt) return false;

  sendGroupSignal(pid, 'SIGTERM');
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline) {
    await delay(25);
    const now = await processStartTime(pid);
    if (now === null || now !== startedAt) break;
  }
  killGroup(pid);
  return true;
}
