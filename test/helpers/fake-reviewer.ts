import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEMPLATE = fileURLToPath(new URL('./fake-reviewer-cli.mjs', import.meta.url));

export interface FakeFinding {
  severity: 'blocker' | 'major' | 'nit';
  file: string;
  quote: string;
  problem: string;
  suggestion: string;
}

export interface FakeDifference {
  requirement: string;
  kind: 'missing' | 'deviation';
  priority: 'high' | 'medium' | 'low';
  specSays: string;
  codeDoes: string;
  file: string;
  quote: string;
  action: 'code' | 'spec';
}

export interface FakeReviewerConfig {
  version?: string;
  versionOutput?: string;
  versionExit?: number;
  versionDelayMs?: number;
  logPath?: string;
  isolation?: {
    mode?:
      | 'ok'
      | 'leak-outside'
      | 'leak-instructions'
      | 'no-allowed'
      | 'write-tools'
      | 'missing-denials'
      | 'no-denials'
      | 'no-tools';
    delayMs?: number;
    spawnChildPrefix?: string;
  };
  review?: {
    mode?: 'ok' | 'invalid' | 'quota' | 'no-session' | 'fail';
    delayMs?: number;
    spawnChildPrefix?: string;
    summary?: string;
    findings?: FakeFinding[];
    roles?: Record<
      string,
      {
        mode?: 'ok' | 'invalid' | 'quota' | 'no-session' | 'fail';
        delayMs?: number;
        spawnChildPrefix?: string;
        summary?: string;
        findings?: FakeFinding[];
      }
    >;
  };
  drift?: {
    mode?: 'ok' | 'invalid' | 'quota' | 'no-session' | 'fail';
    delayMs?: number;
    spawnChildPrefix?: string;
    differences?: FakeDifference[];
    capabilities?: Record<
      string,
      {
        mode?: 'ok' | 'invalid' | 'quota' | 'no-session' | 'fail';
        delayMs?: number;
        spawnChildPrefix?: string;
        differences?: FakeDifference[];
      }
    >;
  };
}

export interface FakeReviewerHandle {
  readonly targetPath: string;
  readonly configPath: string;
  updateConfig(patch: Partial<FakeReviewerConfig>): Promise<void>;
  config(): FakeReviewerConfig;
}

let counter = 0;

export async function installFakeReviewer(
  dir: string,
  config: FakeReviewerConfig,
): Promise<FakeReviewerHandle> {
  counter += 1;
  const id = counter;
  const targetPath = path.join(dir, `claude-target-${id}`);
  const configPath = path.join(dir, `claude-config-${id}.json`);
  let current: FakeReviewerConfig = { ...config };
  await mkdir(dir, { recursive: true });
  await writeFile(configPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  const template = await readFile(TEMPLATE, 'utf8');
  const script = template.replace('__CONFIG_PATH__', JSON.stringify(configPath));
  await writeFile(targetPath, script, 'utf8');
  await chmod(targetPath, 0o755);
  return {
    targetPath,
    configPath,
    config() {
      return { ...current };
    },
    async updateConfig(patch) {
      current = { ...current, ...patch };
      await writeFile(configPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
    },
  };
}

export async function linkFakeReviewer(linkPath: string, targetPath: string): Promise<string> {
  await mkdir(path.dirname(linkPath), { recursive: true });
  await rm(linkPath, { force: true });
  await symlink(targetPath, linkPath);
  return linkPath;
}

export interface ReviewerLogEntry {
  phase: 'start' | 'end';
  mode: 'version' | 'isolation' | 'review' | 'drift';
  role?: string;
  capability?: string;
  pid: number;
  time: number;
  args?: string[];
  stdin?: string;
  cwd?: string;
  isolationMode?: string;
}

export async function readReviewerLog(logPath: string): Promise<ReviewerLogEntry[]> {
  try {
    const text = await readFile(logPath, 'utf8');
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as ReviewerLogEntry);
  } catch {
    return [];
  }
}
