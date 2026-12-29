import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { HostBridge } from '../../src/bridge.ts';
import { Store } from '../../src/core/store.ts';
import type {
  ApprovalRecord,
  DecisionRecord,
  DecisionsRecord,
  FindingRecord,
  ReviewerRecord,
  RoundRecord,
} from '../../src/core/store.ts';
import { OrcaCli, SessionsService } from '../../src/sessions.ts';
import type { ChangeJobContext } from '../../src/sessions.ts';
import { makeTempDir, removeDir } from './temp.ts';
import {
  installFakeOpenspecDynamic,
  installFakeOrca,
  initGitRepo,
  writeChange,
} from './orca.ts';
import type { ChangeFixtureOptions } from './orca.ts';

export const REVIEWER_A = 'critique:design_critic';
export const REVIEWER_B = 'comprehension:comprehension';

export class FakeHostBridge implements HostBridge {
  readonly storage = new Map<string, unknown>();
  readonly calls: Array<{ method: string; params: unknown }> = [];
  readonly sendTexts: Array<{ terminalId: string; text: string; enter?: boolean }> = [];
  readonly logs: string[] = [];
  agents: Array<{
    terminalId: string;
    state: 'working' | 'blocked' | 'waiting' | 'done';
    stateStartedAt?: number;
  }> = [];
  acceptSend = true;
  failAgents = false;

  async call(method: string, params?: unknown): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === 'agents.list') {
      if (this.failAgents) throw new Error('agents.list failed');
      return { agents: this.agents };
    }
    if (method === 'terminal.sendText') {
      if (!this.acceptSend) return { accepted: false };
      this.sendTexts.push(params as { terminalId: string; text: string; enter?: boolean });
      return { accepted: true };
    }
    if (method === 'notifications.show') return { delivered: true };
    if (method === 'statusBar.update') return { ok: true };
    throw new Error(`unexpected host call ${method}`);
  }

  async storageGet(key: string): Promise<unknown> {
    return this.storage.has(key) ? this.storage.get(key) : null;
  }

  async storageSet(key: string, value: unknown): Promise<void> {
    this.storage.set(key, value);
  }

  onStorageChange(): () => void {
    return () => undefined;
  }

  async settingsGet(): Promise<Record<string, unknown>> {
    return {};
  }

  onSettingsChange(): () => void {
    return () => undefined;
  }

  log(message: string): void {
    this.logs.push(message);
  }
}

export interface PlanHarness {
  root: string;
  repo: string;
  bin: string;
  fakeOrca: string;
  fakeOpenspec: string;
  log: string;
  store: Store;
  bridge: FakeHostBridge;
  ctx: ChangeJobContext;
  makeService(options?: {
    now?: () => number;
    extraEnv?: Record<string, string>;
    ttlMs?: number;
    admittedReviewers?: () => Array<'claude' | 'codex'>;
  }): Promise<SessionsService>;
}

export async function setupPlanHarness(
  t: { after: (fn: () => Promise<void>) => void },
  options: {
    change?: string;
    changeOptions?: ChangeFixtureOptions;
    skipChange?: boolean;
  } = {},
): Promise<PlanHarness> {
  const root = await makeTempDir('orca-openspec-egm-plan-');
  t.after(() => removeDir(root));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  await initGitRepo(repo);
  await writeRepoFiles(repo);
  const fakeOpenspec = await installFakeOpenspecDynamic(bin);
  const fakeOrca = await installFakeOrca(bin);
  if (options.skipChange !== true) {
    await writeChange(repo, options.change ?? 'demo', options.changeOptions);
  }
  const store = await Store.open(repo);
  const bridge = new FakeHostBridge();
  const ctx: ChangeJobContext = {
    workspaceId: 'ws-1',
    root: repo,
    store,
    openspecPath: fakeOpenspec,
    egmPath: path.join(root, 'vendor', 'egm'),
  };
  const log = path.join(root, 'orca.log');
  return {
    root,
    repo,
    bin,
    fakeOrca,
    fakeOpenspec,
    log,
    store,
    bridge,
    ctx,
    async makeService(serviceOptions = {}) {
      const cli = new OrcaCli({
        command: fakeOrca,
        env: {
          FAKE_ORCA_LOG: log,
          ...(serviceOptions.extraEnv ?? {}),
        },
      });
      const service = new SessionsService({
        bridge,
        cli,
        now: serviceOptions.now,
        ttlMs: serviceOptions.ttlMs,
        admittedReviewers: serviceOptions.admittedReviewers,
      });
      await service.load();
      return service;
    },
  };
}

async function writeRepoFiles(repo: string): Promise<void> {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(repo, 'openspec', 'changes'), { recursive: true });
}

export async function readFakeOrcaLog(file: string): Promise<Array<Record<string, unknown>>> {
  try {
    const text = await readFile(file, 'utf8');
    return text
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

export function launchCalls(log: Array<Record<string, unknown>>): Array<string[]> {
  return log
    .map((entry) => entry.args as string[])
    .filter((args) => args[0] === 'agent' && args[1] === 'launch');
}

export function flagValue(args: string[], flag: string): string | null {
  const index = args.indexOf(flag);
  if (index < 0) return null;
  return args[index + 1] ?? null;
}

export function reviewerRecord(overrides: Partial<ReviewerRecord> = {}): ReviewerRecord {
  return {
    stage: 'critique',
    name: 'design_critic',
    cli: 'claude',
    model: 'sonnet',
    effort: '',
    status: 'finished',
    error: null,
    usage: null,
    summary: 'Summary',
    ...overrides,
  };
}

export function makeFinding(overrides: Partial<FindingRecord> = {}): FindingRecord {
  return {
    key: 'r:["design.md","Demo decision."]',
    source: 'reviewer',
    severity: 'major',
    file: 'design.md',
    quote: 'Demo decision.',
    verified: true,
    reports: [
      {
        reviewer: REVIEWER_A,
        problem: 'Problem',
        suggestion: 'Suggestion',
      },
    ],
    ...overrides,
  };
}

export function makeRound(
  overrides: Partial<RoundRecord> & {
    id: string;
    startedAt: string;
    planHash: string;
    fileHashes: Record<string, string>;
  },
): RoundRecord {
  return {
    version: 1,
    mode: 'full',
    status: 'finished',
    finishedAt: overrides.startedAt,
    reviewers: [reviewerRecord()],
    findings: [],
    ...overrides,
  };
}

export function makeDecision(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    decision: 'dismissed',
    reason: 'Already considered',
    severity: 'major',
    reviewers: [REVIEWER_A],
    planHash: 'hash',
    roundId: 'round-1',
    at: '2026-12-29T10:00:00.000Z',
    ...overrides,
  };
}

export function makeDecisions(map: Record<string, DecisionRecord>): DecisionsRecord {
  return { version: 1, decisions: map };
}

export function makeApproval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    version: 1,
    planHash: 'hash',
    fileHashes: {},
    reviewMode: 'full',
    roundId: 'round-1',
    at: '2026-12-29T10:00:00.000Z',
    ...overrides,
  };
}
