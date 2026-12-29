import type { OrcaWorkerApi } from 'orca/worker';
import type { PanelRequestContext } from 'orca/worker';
import type { JsonValue } from 'orca/host';
import { isRequestFailure } from './protocol.ts';
import type {
  ChangeArchiveInput,
  ChangeCreateInput,
  ChangeDraftInput,
  ChangeGetInput,
  ChangeJobInput,
  DriftGetInput,
  DriftStartInput,
  FileOpenInput,
  FindingDecideInput,
  LocaleSetInput,
  LocaleSetResponse,
  ModelsGetResponse,
  PlanApproveInput,
  ProjectGetInput,
  ProjectGetResponse,
  ProjectInitInput,
  ProjectInitResponse,
  ProfilesSetInput,
  ProcOk,
  RequestFailure,
  Response,
  ReviewRoundInput,
  ReviewStartInput,
  ReviewerCheckInput,
} from './protocol.ts';
import { archiveChange } from './archive.ts';
import { approvePlan, decideFinding } from './decisions.ts';
import type { ComparisonsService } from './comparisons.ts';
import type { ReviewService } from './reviews.ts';
import type { ProjectService } from './project.ts';
import type { SessionsService } from './sessions.ts';
import { validateNewChangeName } from './sessions.ts';

export interface HandlerServices {
  project: ProjectService;
  sessions: SessionsService;
  reviews: ReviewService;
  comparisons: ComparisonsService;
}

type Handler = (
  input: JsonValue | undefined,
  context: PanelRequestContext,
) => Promise<unknown> | unknown;

const SAFE_CHANGE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Requests that have no module yet. Later agents replace entries here with their module
// handlers (review, decisions, archive, drift) without changing worker.ts.
export const UNIMPLEMENTED_REQUESTS = [] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failure(
  code: RequestFailure['error']['code'],
  reason: string,
): RequestFailure {
  return { error: { code, reason } };
}

function notImplemented(): RequestFailure {
  return failure('unavailable', 'not_implemented');
}

function asObject(input: unknown): Record<string, unknown> | null {
  if (input === undefined) return {};
  return isObject(input) ? input : null;
}

async function withWorkspace<T>(
  project: ProjectService,
  input: Record<string, unknown>,
  fn: () => Promise<Response<T>>,
): Promise<Response<T>> {
  await project.start();
  await project.ensureContext();
  const focused = project.focusedWorkspaceId();
  const sent =
    typeof input.workspaceId === 'string' && input.workspaceId.length > 0
      ? input.workspaceId
      : undefined;
  if ((sent ?? null) !== (focused ?? null)) {
    return failure('conflict', 'workspace_changed');
  }
  return await fn();
}

function wrap(handler: Handler, project: ProjectService): Handler {
  return async (input, context) => {
    try {
      return await handler(input, context);
    } catch (error) {
      project.logInternal(error);
      return failure('action_failed', 'internal_error');
    }
  };
}

export function registerHandlers(orca: OrcaWorkerApi, services: HandlerServices): () => void {
  const { project, sessions, reviews, comparisons } = services;
  const handlers: Record<string, Handler> = {
    'project.get': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        project.projectGet(obj as ProjectGetInput) as Promise<Response<ProjectGetResponse>>,
      );
    },
    'project.init': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        project.projectInit(obj as ProjectInitInput) as Promise<Response<ProjectInitResponse>>,
      );
    },
    'change.get': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, async () => {
        if (typeof obj.change !== 'string' || !SAFE_CHANGE.test(obj.change)) {
          return failure('invalid_params', 'invalid_change_name');
        }
        return await project.changeGet(obj as unknown as ChangeGetInput);
      });
    },
    'change.create': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, async () => {
        const nameError =
          typeof obj.name === 'string' ? validateNewChangeName(obj.name) : 'invalid_change_name';
        if (nameError !== null) return failure('invalid_params', nameError);
        if (typeof obj.description !== 'string' || obj.description.trim() === '') {
          return failure('invalid_params', 'invalid_params');
        }
        const prepared = await project.prepareChangeJob(
          typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
          undefined,
          true,
        );
        if (!prepared.ok) return prepared.response;
        return await sessions.createChange(
          prepared.context,
          obj as unknown as ChangeCreateInput,
        );
      });
    },
    'change.draft': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, async () => {
        if (typeof obj.change !== 'string' || !SAFE_CHANGE.test(obj.change)) {
          return failure('invalid_params', 'invalid_change_name');
        }
        const prepared = await project.prepareChangeJob(
          typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
          obj.change,
          false,
        );
        if (!prepared.ok) return prepared.response;
        return await sessions.draftChange(prepared.context, obj as unknown as ChangeDraftInput);
      });
    },
    'change.fix': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, async () => {
        if (typeof obj.change !== 'string' || !SAFE_CHANGE.test(obj.change)) {
          return failure('invalid_params', 'invalid_change_name');
        }
        if (typeof obj.planHash !== 'string' || obj.planHash.length === 0) {
          return failure('invalid_params', 'invalid_params');
        }
        const prepared = await project.prepareChangeJob(
          typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
          obj.change,
          false,
        );
        if (!prepared.ok) return prepared.response;
        const result = await sessions.fixChange(
          prepared.context,
          obj as unknown as ChangeJobInput,
        );
        if (!isRequestFailure(result)) project.refreshChange(obj.change);
        return result;
      });
    },
    'change.implement': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, async () => {
        if (typeof obj.change !== 'string' || !SAFE_CHANGE.test(obj.change)) {
          return failure('invalid_params', 'invalid_change_name');
        }
        if (typeof obj.planHash !== 'string' || obj.planHash.length === 0) {
          return failure('invalid_params', 'invalid_params');
        }
        const prepared = await project.prepareChangeJob(
          typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
          obj.change,
          true,
        );
        if (!prepared.ok) return prepared.response;
        const result = await sessions.implementChange(
          prepared.context,
          obj as unknown as ChangeJobInput,
        );
        if (!isRequestFailure(result)) project.refreshChange(obj.change);
        return result;
      });
    },
    'change.archive': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, async () => {
        if (typeof obj.change !== 'string' || !SAFE_CHANGE.test(obj.change)) {
          return failure('invalid_params', 'invalid_change_name');
        }
        if (typeof obj.planHash !== 'string' || obj.planHash.length === 0) {
          return failure('invalid_params', 'invalid_params');
        }
        const prepared = await project.prepareChangeJob(
          typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
          obj.change,
          true,
        );
        if (!prepared.ok) return prepared.response;
        const result = await archiveChange(
          prepared.context,
          sessions,
          obj as unknown as ChangeArchiveInput,
        );
        if (!isRequestFailure(result)) project.refreshChange(null);
        return result;
      });
    },
    'finding.decide': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, async () => {
        if (typeof obj.change !== 'string' || !SAFE_CHANGE.test(obj.change)) {
          return failure('invalid_params', 'invalid_change_name');
        }
        if (typeof obj.planHash !== 'string' || obj.planHash.length === 0) {
          return failure('invalid_params', 'invalid_params');
        }
        if (typeof obj.key !== 'string' || obj.key.length === 0) {
          return failure('invalid_params', 'invalid_params');
        }
        if (
          obj.decision !== null &&
          obj.decision !== 'accepted' &&
          obj.decision !== 'dismissed'
        ) {
          return failure('invalid_params', 'invalid_params');
        }
        if (obj.reason !== undefined && typeof obj.reason !== 'string') {
          return failure('invalid_params', 'invalid_params');
        }
        const prepared = await project.prepareChangeJob(
          typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
          obj.change,
          false,
        );
        if (!prepared.ok) return prepared.response;
        const result = await decideFinding(
          prepared.context,
          sessions,
          obj as unknown as FindingDecideInput,
        );
        if (!isRequestFailure(result)) project.refreshChange(obj.change);
        return result;
      });
    },
    'plan.approve': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, async () => {
        if (typeof obj.change !== 'string' || !SAFE_CHANGE.test(obj.change)) {
          return failure('invalid_params', 'invalid_change_name');
        }
        if (typeof obj.planHash !== 'string' || obj.planHash.length === 0) {
          return failure('invalid_params', 'invalid_params');
        }
        if (obj.unreviewed !== undefined && typeof obj.unreviewed !== 'boolean') {
          return failure('invalid_params', 'invalid_params');
        }
        const prepared = await project.prepareChangeJob(
          typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
          obj.change,
          false,
        );
        if (!prepared.ok) return prepared.response;
        const result = await approvePlan(
          prepared.context,
          sessions,
          obj as unknown as PlanApproveInput,
        );
        if (!isRequestFailure(result)) project.refreshChange(obj.change);
        return result;
      });
    },
    'reviewer.check': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, async () =>
        reviews.reviewerCheck(obj.cli) as Response<ProcOk>,
      );
    },
    'review.start': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        reviews.reviewStart(obj as unknown as ReviewStartInput),
      );
    },
    'review.cancel': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        reviews.reviewCancel(obj as unknown as ReviewRoundInput),
      );
    },
    'review.resume': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        reviews.reviewResume(obj as unknown as ReviewRoundInput),
      );
    },
    'drift.start': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        comparisons.driftStart(obj as unknown as DriftStartInput),
      );
    },
    'drift.get': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        comparisons.driftGet(obj as unknown as DriftGetInput),
      );
    },
    'models.get': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        sessions.getModels(obj.refresh === true) as Promise<Response<ModelsGetResponse>>,
      );
    },
    'profiles.set': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        sessions.setProfile(obj.phase, obj.profile === undefined ? null : obj.profile) as Promise<
          Response<ProcOk>
        >,
      );
    },
    'locale.set': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        project.setLocale(obj as unknown as LocaleSetInput) as Promise<Response<LocaleSetResponse>>,
      );
    },
    'file.open': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        project.fileOpen(obj as unknown as FileOpenInput) as Promise<Response<ProcOk>>,
      );
    },
    'terminal.focus': async (input) => {
      const obj = asObject(input);
      if (obj === null) return failure('invalid_params', 'invalid_params');
      return await withWorkspace(project, obj, () =>
        project.terminalFocus(obj as never) as Promise<Response<ProcOk>>,
      );
    },
  };

  const disposers: Array<{ dispose(): void }> = [];
  for (const [name, handler] of Object.entries(handlers)) {
    disposers.push(orca.panels.handle(name as never, wrap(handler, project) as never));
  }
  for (const name of UNIMPLEMENTED_REQUESTS) {
    disposers.push(
      orca.panels.handle(
        name as never,
        (async () => notImplemented()) as never,
      ),
    );
  }
  return () => {
    for (const disposer of disposers) {
      try {
        disposer.dispose();
      } catch {
        // Ignore disposal failures.
      }
    }
  };
}

export { isRequestFailure };
