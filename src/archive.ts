import { statSync } from 'node:fs';
import * as path from 'node:path';
import { loadChangeState, readRoundsSafe } from './decisions.ts';
import { inspectGuards } from './core/guards.ts';
import { archive as archiveWithOpenSpec } from './core/openspec.ts';
import { computePlan } from './core/plan.ts';
import type { ChangeJobContext } from './sessions.ts';
import type { SessionsService } from './sessions.ts';
import type {
  ChangeArchiveInput,
  ChangeArchiveResponse,
  RequestFailure,
  Response,
} from './protocol.ts';

const SAFE_CHANGE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ArchiveOptions {
  log?: (message: string) => void;
}

function isDirectorySync(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function failure(
  code: RequestFailure['error']['code'],
  reason: string,
  extra: { detail?: string } = {},
): RequestFailure {
  const result: RequestFailure = { error: { code, reason } };
  if (extra.detail !== undefined) result.detail = extra.detail;
  return result;
}

export async function archiveChange(
  ctx: ChangeJobContext,
  sessions: Pick<SessionsService, 'tryLockChange' | 'agentBusy'>,
  input: ChangeArchiveInput,
  options: ArchiveOptions = {},
): Promise<Response<ChangeArchiveResponse>> {
  const change = input.change;
  if (typeof change !== 'string' || !SAFE_CHANGE.test(change)) {
    return failure('invalid_params', 'invalid_change_name');
  }
  if (typeof input.planHash !== 'string' || input.planHash.length === 0) {
    return failure('invalid_params', 'invalid_params');
  }
  const changeDir = path.join(ctx.root, 'openspec', 'changes', change);
  if (!isDirectorySync(changeDir)) return failure('conflict', 'change_not_found');

  const releaseLock = sessions.tryLockChange(ctx.root, change);
  if (releaseLock === null) return failure('conflict', 'change_locked');
  try {
    const initial = computePlan(changeDir);
    if (initial.planHash !== input.planHash) {
      return failure('conflict', 'plan_changed');
    }
    const rounds = await readRoundsSafe(ctx, change);
    if (rounds.some((round) => round.status === 'running')) {
      return failure('conflict', 'round_running');
    }
    const busy = await sessions.agentBusy(ctx, change);
    if (busy !== null) return busy;

    const loaded = await loadChangeState(ctx, change);
    if (!loaded.ok) return loaded.failure;
    const state = loaded.state;
    if (state.plan.planHash !== input.planHash) {
      return failure('conflict', 'plan_changed');
    }
    if (state.approval === null || state.approval.planHash !== state.plan.planHash) {
      return failure('conflict', 'approval_missing');
    }
    if (state.findings.hasAutoBlockers) {
      return failure('conflict', 'automatic_blockers');
    }
    if (!state.validateValid) {
      return failure('conflict', 'validation_failed');
    }
    if (state.tasks.total <= 0 || state.tasks.completed < state.tasks.total) {
      return failure('conflict', 'tasks_pending');
    }

    const guard = inspectGuards(ctx.root, change, process.platform);
    if (!guard.ok) return failure('conflict', guard.reason);
    if (computePlan(changeDir).planHash !== input.planHash) {
      return failure('conflict', 'plan_changed');
    }

    const archived = await archiveWithOpenSpec(ctx.openspecPath, change, {
      cwd: ctx.root,
      repoRoot: ctx.root,
    });
    if (!archived.ok) {
      const detail = archived.error.message.trim();
      return failure(
        'action_failed',
        'archive_failed',
        detail === '' ? {} : { detail },
      );
    }

    try {
      await ctx.store.removeChange(change);
    } catch (error) {
      options.log?.(
        `remove archived change record failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return {
      totals: archived.value.totals,
      archivedWithoutBreakdown: archived.value.archivedWithoutBreakdown,
    };
  } finally {
    releaseLock();
  }
}
