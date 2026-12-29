import type { OrcaWorkerApi } from 'orca/worker';
import { createHostBridge } from './bridge.ts';
import type { HostBridge } from './bridge.ts';
import { ComparisonsService } from './comparisons.ts';
import { LiveProcessRegistry } from './core/live-processes.ts';
import { registerHandlers } from './handlers.ts';
import { ProjectService } from './project.ts';
import { ReviewService } from './reviews.ts';
import { SessionsService } from './sessions.ts';

const LIVE_PROCESSES_KEY = 'liveProcesses';
const DEACTIVATE_WAIT_MS = 1800;

function liveStorage(bridge: HostBridge) {
  return {
    async get(): Promise<string | null> {
      try {
        const value = await bridge.storageGet(LIVE_PROCESSES_KEY);
        if (typeof value === 'string') return value;
        if (value === null || value === undefined) return null;
        return JSON.stringify(value);
      } catch {
        return null;
      }
    },
    async set(value: string): Promise<void> {
      await bridge.storageSet(LIVE_PROCESSES_KEY, value);
    },
  };
}

async function bounded(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

let activeCleanup: (() => Promise<void>) | null = null;

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const bridge = createHostBridge(orca);
  let project: ProjectService | null = null;
  let reviews: ReviewService | null = null;
  const sessions = new SessionsService({
    bridge,
    admittedReviewers: () => project?.getAdmittedReviewers() ?? [],
  });
  const service = new ProjectService({
    bridge,
    sessions,
    onProjectChanged: (notice) => orca.panels.post('project.changed', notice),
    onWorkspaceOpened: async ({ store }) => {
      if (reviews !== null) await reviews.repairRepository(store);
    },
  });
  project = service;
  const liveProcesses = new LiveProcessRegistry(liveStorage(bridge));
  const reviewService = new ReviewService({
    bridge,
    project: service,
    sessions,
    liveProcesses,
  });
  reviews = reviewService;
  const comparisons = new ComparisonsService({
    bridge,
    project: service,
    sessions,
    reviews: reviewService,
    liveProcesses,
  });
  // Startup recovery (D5) runs before any new round or comparison can be accepted.
  await reviewService.recoverStartup();
  const disposeHandlers = registerHandlers(orca, {
    project: service,
    sessions,
    reviews: reviewService,
    comparisons,
  });
  const subscriptions = [
    orca.events.on('workspace.changed', async (payload) => {
      await service.handleWorkspaceChanged(payload);
    }),
    orca.events.on('agent.status.changed', async (payload) => {
      await service.handleAgentStatusChanged(payload);
    }),
  ];
  await service.start();
  activeCleanup = async () => {
    for (const subscription of subscriptions) {
      try {
        subscription.dispose();
      } catch {
        // Ignore disposal failures.
      }
    }
    disposeHandlers();
    try {
      await bounded(
        Promise.all([
          reviewService.deactivate().catch(() => undefined),
          comparisons.deactivate().catch(() => undefined),
        ]),
        DEACTIVATE_WAIT_MS,
      );
    } finally {
      await service.dispose().catch(() => undefined);
    }
  };
}

export async function deactivate(): Promise<void> {
  const cleanup = activeCleanup;
  activeCleanup = null;
  if (cleanup !== null) await cleanup();
}
