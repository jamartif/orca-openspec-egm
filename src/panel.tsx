import {
  atom,
  Callout,
  env,
  host,
  on,
  plugin,
  read,
  set,
  Stack,
  Tab,
  Tabs,
  Text,
} from 'orca';
import type {
  PanelContext,
  PluginRequestInput,
  PluginRequestOutput,
  PluginRequests,
} from 'orca';
import { languageFromLocale } from './i18n.ts';
import type { StoredProfile } from './core/profiles.ts';
import { validateProfile } from './core/profiles.ts';
import type {
  ChangeArchiveResponse,
  ChangeGetResponse,
  ChangeSummaryView,
  ModelsGetResponse,
  ProfilePhase,
  ProfileSelection,
  ProjectChangedNotice,
  ProjectGetResponse,
  RequestErrorCode,
  RequestFailure,
  Response,
} from './protocol.ts';
import { isRequestFailure } from './protocol.ts';
import {
  ACTION_SPECS,
  actionBlockKey,
  isNotImplemented,
  markNotImplemented,
} from './views/actions.tsx';
import { ChangeDetailView } from './views/change-detail.tsx';
import { ChangesView } from './views/changes.tsx';
import type {
  ActionErrorView,
  ApproveConfirmView,
  ArchiveConfirmView,
  ArchiveResultInfo,
} from './views/changes.tsx';
import { specsFromFiles } from './views/archive.tsx';
import { prefetchCapabilityDrift, resetDriftData } from './views/drift.tsx';
import { FailureBody } from './views/errors.tsx';
import {
  NewChangeView,
  NEW_CHANGE_OVERRIDE,
  resetNewChangeForm,
} from './views/new-change.tsx';
import type { NewChangeInput } from './views/new-change.tsx';
import {
  catalogueOf,
  clearAllOverrides,
  clearOverrideFor,
  fromSelection,
  overrideFor,
  phaseOverrideKey,
  setOverrideOpen,
} from './views/profile-options.tsx';
import { ModelsView } from './views/profiles.tsx';
import { SpecsView } from './views/specs.tsx';
import {
  blockedState,
  CompatibilityGate,
  CompatibilityWarnings,
  ErrorState,
  LoadingState,
} from './views/states.tsx';
import { setLanguage, translateKey } from './views/text.tsx';

const REQUEST = { timeoutMs: 120_000 };

type TabId = 'changes' | 'specs' | 'models';

const tab = atom<TabId>('panelTab', 'changes', { persist: 'plugin' });
const project = atom<ProjectGetResponse | null>(null);
const focusedWorkspace = atom<string | null | undefined>(undefined);
const workspaceStarted = atom(false);
const currentWorkspace = atom<string | null>(null);
const projectLoading = atom(true);
const projectError = atom<RequestFailure | null>(null);
const refreshRunning = atom(false);
const refreshPending = atom(false);

const selectedChange = atom<string | null>('selectedChange', null, { persist: 'plugin' });
const detail = atom<ChangeGetResponse | null>(null);
const detailLoading = atom(false);
const detailError = atom<RequestFailure | null>(null);
const detailSeq = atom(0);
const fileError = atom<RequestFailure | null>(null);

const showNewChange = atom(false);
const creatingForm = atom(false);
const formError = atom<RequestFailure | null>(null);

const actionBusy = atom<string | null>(null);
const actionError = atom<ActionErrorView | null>(null);
const archiveConfirm = atom<ArchiveConfirmView | null>('archiveConfirm', null, { persist: 'plugin' });
const approveConfirm = atom<ApproveConfirmView | null>(null);
const archiveResult = atom<ArchiveResultInfo | null>('archiveResult', null, { persist: 'plugin' });
const confirmBusy = atom(false);
const confirmError = atom<RequestFailure | null>(null);

const models = atom<ModelsGetResponse | null>(null);
const modelsLoading = atom(false);
const modelsError = atom<RequestFailure | null>(null);
const savingPhase = atom<ProfilePhase | null>(null);
const pendingProfileSave = atom<{
  phase: ProfilePhase;
  profile: ProfileSelection | null;
} | null>(null);
const saveError = atom<RequestFailure | null>(null);

const initBusy = atom(false);
const initError = atom<RequestFailure | null>(null);

function toFailure(error: unknown): RequestFailure {
  if (isRequestFailure(error)) return error;
  const record =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown; message?: unknown })
      : null;
  const codeRaw = record && typeof record.code === 'string' ? record.code : 'action_failed';
  const code: RequestErrorCode =
    codeRaw === 'invalid_params' ||
    codeRaw === 'conflict' ||
    codeRaw === 'unavailable' ||
    codeRaw === 'action_failed'
      ? codeRaw
      : 'action_failed';
  const reason = codeRaw === 'action_failed' ? 'internal_error' : codeRaw;
  const detailMessage =
    record && typeof record.message === 'string' && record.message !== ''
      ? record.message
      : undefined;
  return {
    error: { code, reason },
    ...(detailMessage ? { detail: detailMessage } : {}),
  };
}

async function call<K extends keyof PluginRequests>(
  name: K,
  input: PluginRequestInput<K>,
): Promise<Response<PluginRequestOutput<K>>> {
  try {
    const result = await plugin.request(name, input, REQUEST);
    if (isRequestFailure(result)) {
      if (result.error.reason === 'not_implemented') markNotImplemented(name);
      return result;
    }
    return result;
  } catch (error) {
    return toFailure(error);
  }
}

function wsMeta(): { workspaceId?: string } {
  const focused = read(focusedWorkspace);
  return typeof focused === 'string' && focused.length > 0
    ? { workspaceId: focused }
    : {};
}

function profileFailure(
  phase: ProfilePhase,
  profile: StoredProfile,
  currentModels: ModelsGetResponse | null,
): RequestFailure | null {
  if (!currentModels || currentModels.status !== 'available') return null;
  const validation = validateProfile(phase, profile, catalogueOf(currentModels));
  if (validation.ok) return null;
  return { error: { code: 'action_failed', reason: validation.reason } };
}

async function reportLocale(): Promise<void> {
  await call('locale.set', { ...wsMeta(), locale: env.locale });
}

function resetWorkspaceView(): void {
  set(selectedChange, null);
  set(detail, null);
  set(detailError, null);
  set(detailLoading, false);
  set(fileError, null);
  set(showNewChange, false);
  resetNewChangeForm();
  set(formError, null);
  set(actionError, null);
  set(actionBusy, null);
  set(saveError, null);
  set(pendingProfileSave, null);
  set(archiveConfirm, null);
  set(approveConfirm, null);
  set(archiveResult, null);
  set(confirmBusy, false);
  set(confirmError, null);
  resetDriftData();
  clearAllOverrides();
}

async function loadProject(silent: boolean): Promise<void> {
  if (!silent) {
    set(projectLoading, true);
    set(projectError, null);
  }
  const requestedWorkspace = read(focusedWorkspace) ?? null;
  const result = await call('project.get', wsMeta());
  if ((read(focusedWorkspace) ?? null) !== requestedWorkspace) return;
  if (isRequestFailure(result)) {
    if (!silent || read(project) === null) {
      set(projectError, result);
      set(projectLoading, false);
    }
    return;
  }
  const previous = read(currentWorkspace);
  set(currentWorkspace, result.workspaceId);
  if (previous !== null && previous !== result.workspaceId) {
    resetWorkspaceView();
  }
  set(project, result);
  set(projectLoading, false);
  set(projectError, null);
  if (read(tab) === 'specs') {
    await prefetchCapabilityDrift(result.workspaceId, result.capabilities);
  }
}

async function requestRefresh(): Promise<void> {
  if (read(refreshRunning)) {
    set(refreshPending, true);
    return;
  }
  set(refreshRunning, true);
  try {
    await loadProject(true);
  } finally {
    set(refreshRunning, false);
    if (read(refreshPending)) {
      set(refreshPending, false);
      void requestRefresh();
    }
  }
}

async function reload(): Promise<void> {
  await loadProject(false);
  if (read(tab) === 'models') await loadModels(true);
}

async function loadDetail(name: string, silent: boolean): Promise<void> {
  const seq = read(detailSeq) + 1;
  set(detailSeq, seq);
  if (!silent) {
    set(detail, null);
    set(detailError, null);
  }
  set(detailLoading, true);
  const result = await call('change.get', { ...wsMeta(), change: name });
  if (read(selectedChange) !== name || read(detailSeq) !== seq) return;
  set(detailLoading, false);
  if (isRequestFailure(result)) {
    set(detailError, result);
    if (!silent || result.error.reason === 'change_not_found') set(detail, null);
    return;
  }
  set(detail, result);
  set(detailError, null);
}

function openChange(name: string): void {
  set(showNewChange, false);
  set(selectedChange, name);
  set(fileError, null);
  set(archiveConfirm, null);
  set(approveConfirm, null);
  set(confirmError, null);
  set(tab, 'changes');
  void loadDetail(name, false);
}

async function refreshAfterChange(): Promise<void> {
  await requestRefresh();
  const name = read(selectedChange);
  if (name !== null) await loadDetail(name, true);
}

function notifyChanged(): void {
  void refreshAfterChange();
}

function handleArchived(change: string, response: ChangeArchiveResponse): void {
  set(archiveResult, { change, response });
  backToList();
  void requestRefresh();
}

async function confirmArchiveFromList(): Promise<void> {
  const confirm = read(archiveConfirm);
  if (!confirm || read(confirmBusy)) return;
  set(confirmBusy, true);
  set(confirmError, null);
  const result = await call('change.archive', {
    ...wsMeta(),
    change: confirm.change,
    planHash: confirm.planHash,
  } as never);
  set(confirmBusy, false);
  if (isRequestFailure(result)) {
    set(confirmError, result);
    return;
  }
  set(archiveConfirm, null);
  set(archiveResult, { change: confirm.change, response: result });
  await requestRefresh();
  if (read(selectedChange) === confirm.change) await loadDetail(confirm.change, true);
}

async function confirmUnreviewedFromList(): Promise<void> {
  const confirm = read(approveConfirm);
  if (!confirm || read(confirmBusy)) return;
  set(confirmBusy, true);
  set(confirmError, null);
  const result = await call('plan.approve', {
    ...wsMeta(),
    change: confirm.change,
    planHash: confirm.planHash,
    unreviewed: true,
  });
  set(confirmBusy, false);
  if (isRequestFailure(result)) {
    set(confirmError, result);
    return;
  }
  set(approveConfirm, null);
  await requestRefresh();
  if (read(selectedChange) === confirm.change) await loadDetail(confirm.change, true);
}

function cancelListConfirm(): void {
  set(archiveConfirm, null);
  set(approveConfirm, null);
  set(confirmError, null);
}

function backToList(): void {
  set(selectedChange, null);
  set(detail, null);
  set(detailError, null);
  set(detailLoading, false);
  set(fileError, null);
}

function openNewChange(): void {
  clearOverrideFor(NEW_CHANGE_OVERRIDE);
  setOverrideOpen(NEW_CHANGE_OVERRIDE, false);
  resetNewChangeForm();
  set(formError, null);
  set(selectedChange, null);
  set(detail, null);
  set(showNewChange, true);
  set(tab, 'changes');
}

async function loadModels(refresh: boolean): Promise<void> {
  if (read(modelsLoading)) return;
  set(modelsLoading, true);
  set(modelsError, null);
  const result = await call('models.get', {
    ...wsMeta(),
    ...(refresh ? { refresh: true } : {}),
  });
  set(modelsLoading, false);
  if (isRequestFailure(result)) {
    set(modelsError, result);
    return;
  }
  set(models, result);
  set(modelsError, null);
}

async function saveProfile(
  phase: ProfilePhase,
  profile: ProfileSelection | null,
): Promise<void> {
  if (read(savingPhase) !== null) {
    set(pendingProfileSave, { phase, profile });
    return;
  }
  set(savingPhase, phase);
  set(saveError, null);
  const result = await call('profiles.set', {
    ...wsMeta(),
    phase,
    profile,
  });
  set(savingPhase, null);
  if (isRequestFailure(result)) {
    set(saveError, result);
  } else {
    await loadProject(true);
  }
  const pending = read(pendingProfileSave);
  if (pending !== null) {
    set(pendingProfileSave, null);
    void saveProfile(pending.phase, pending.profile);
  }
}

async function initProject(): Promise<void> {
  if (read(initBusy)) return;
  set(initBusy, true);
  set(initError, null);
  const result = await call('project.init', wsMeta());
  if (isRequestFailure(result)) {
    set(initError, result);
    set(initBusy, false);
    return;
  }
  const focus = await call('terminal.focus', {
    ...wsMeta(),
    terminalId: result.terminalId,
  });
  if (isRequestFailure(focus)) set(initError, focus);
  set(initBusy, false);
}

async function focusTerminal(terminalId: string): Promise<void> {
  if (terminalId === '') return;
  set(actionError, null);
  const result = await call('terminal.focus', {
    ...wsMeta(),
    terminalId,
  });
  if (isRequestFailure(result)) set(actionError, { failure: result, terminalId });
}

async function submitNewChange(input: NewChangeInput): Promise<void> {
  if (read(creatingForm)) return;
  const current = read(project);
  if (!current) return;
  set(creatingForm, true);
  set(formError, null);
  const effective = input.profile
    ? fromSelection(input.profile)
    : current.profiles.resolved.draft;
  const invalid = profileFailure('draft', effective, read(models));
  if (invalid) {
    set(formError, invalid);
    set(creatingForm, false);
    return;
  }
  const meta = wsMeta();
  const result = await call('change.create', {
    ...meta,
    name: input.name,
    description: input.description,
    ...(input.profile ? { profile: input.profile } : {}),
  });
  if (isRequestFailure(result)) {
    set(formError, result);
    set(creatingForm, false);
    return;
  }
  const focus = await call('terminal.focus', {
    ...meta,
    terminalId: result.terminalId,
  });
  if (isRequestFailure(focus)) {
    set(formError, focus);
    set(creatingForm, false);
    return;
  }
  set(showNewChange, false);
  resetNewChangeForm();
  clearOverrideFor(NEW_CHANGE_OVERRIDE);
  setOverrideOpen(NEW_CHANGE_OVERRIDE, false);
  set(creatingForm, false);
  await requestRefresh();
}

async function runAction(change: ChangeSummaryView): Promise<void> {
  const current = read(project);
  if (!current) return;
  const key = `${change.name}:${change.action}`;
  if (read(actionBusy) === key) return;
  const spec = ACTION_SPECS[change.action];
  const blocked = actionBlockKey(spec, current.compatibility.actions);
  if (blocked !== null) return;
  const phase = spec.profilePhase;
  const overrideKey = phase !== null ? phaseOverrideKey(change.name, phase) : null;
  const override = overrideKey !== null ? overrideFor(overrideKey) : null;
  const effective =
    phase !== null
      ? override
        ? fromSelection(override)
        : current.profiles.resolved[phase]
      : null;
  if (phase !== null && effective !== null) {
    const invalid = profileFailure(phase, effective, read(models));
    if (invalid) {
      set(actionError, { failure: invalid });
      return;
    }
  }

  set(actionError, null);
  set(actionBusy, key);
  const meta = wsMeta();
  let failure: RequestFailure | null = null;
  let launchedTerminal: string | null = null;
  try {
    switch (change.action) {
      case 'view_findings':
      case 'view_progress':
        openChange(change.name);
        return;
      case 'focus_terminal': {
        if (change.terminalId !== null) {
          const result = await call('terminal.focus', {
            ...meta,
            terminalId: change.terminalId,
          });
          if (isRequestFailure(result)) failure = result;
        }
        break;
      }
      case 'continue_draft': {
        const result = await call('change.draft', {
          ...meta,
          change: change.name,
          ...(override ? { profile: override } : {}),
        });
        if (isRequestFailure(result)) failure = result;
        else launchedTerminal = result.terminalId;
        break;
      }
      case 'review':
        openChange(change.name);
        return;
      case 'fix':
      case 'implement':
      case 'continue_implement':
      case 'archive':
      case 'approve':
      case 'resume_review': {
        const got = await call('change.get', { ...meta, change: change.name });
        if (isRequestFailure(got)) {
          failure = got;
          break;
        }
        const planHash = got.planHash;
        if (change.action === 'fix') {
          const result = await call('change.fix', {
            ...meta,
            change: change.name,
            planHash,
            ...(override ? { profile: override } : {}),
          });
          if (isRequestFailure(result)) failure = result;
          else launchedTerminal = result.terminalId;
        } else if (
          change.action === 'implement' ||
          change.action === 'continue_implement'
        ) {
          const result = await call('change.implement', {
            ...meta,
            change: change.name,
            planHash,
            ...(override ? { profile: override } : {}),
          });
          if (isRequestFailure(result)) failure = result;
          else launchedTerminal = result.terminalId;
        } else if (change.action === 'archive') {
          set(confirmError, null);
          set(approveConfirm, null);
          set(archiveConfirm, {
            change: change.name,
            planHash,
            specs: specsFromFiles(got.files),
          });
          return;
        } else if (change.action === 'approve') {
          const reviewed = got.rounds.some(
            (entry) => entry.planHash === got.planHash && entry.status === 'finished',
          );
          if (!reviewed) {
            set(confirmError, null);
            set(archiveConfirm, null);
            set(approveConfirm, { change: change.name, planHash });
            return;
          }
          const result = await call('plan.approve', {
            ...meta,
            change: change.name,
            planHash,
            unreviewed: false,
          });
          if (isRequestFailure(result)) failure = result;
        } else {
          const round = got.rounds.find(
            (entry) =>
              entry.planHash === got.planHash &&
              (entry.status === 'incomplete' ||
                entry.status === 'interrupted' ||
                entry.status === 'cancelled'),
          );
          if (!round) {
            failure = {
              error: { code: 'conflict', reason: 'round_not_resumable' },
            };
          } else {
            const result = await call('review.resume', {
              ...meta,
              change: change.name,
              roundId: round.id,
            });
            if (isRequestFailure(result)) failure = result;
          }
        }
        break;
      }
    }
    if (failure === null && launchedTerminal !== null) {
      const focus = await call('terminal.focus', {
        ...meta,
        terminalId: launchedTerminal,
      });
      if (isRequestFailure(focus)) failure = focus;
    }
  } finally {
    set(actionBusy, null);
  }

  if (failure !== null) {
    const terminalId = failure.error.terminalId ?? launchedTerminal;
    set(actionError, {
      failure,
      ...(terminalId ? { terminalId } : {}),
    });
    return;
  }
  if (overrideKey !== null) {
    clearOverrideFor(overrideKey);
    setOverrideOpen(overrideKey, false);
  }
  await requestRefresh();
  if (read(selectedChange) === change.name) await loadDetail(change.name, true);
}

async function openFile(path: string): Promise<void> {
  set(fileError, null);
  const result = await call('file.open', { ...wsMeta(), path });
  if (isRequestFailure(result)) set(fileError, result);
}

async function handleProjectChanged(notice: ProjectChangedNotice): Promise<void> {
  if (notice.project || notice.capabilities.length > 0) {
    await requestRefresh();
  }
  const selected = read(selectedChange);
  if (selected !== null && (notice.project || notice.changes.includes(selected))) {
    await loadDetail(selected, true);
  }
}

function changeTab(next: TabId): void {
  set(tab, next);
  if (next === 'models' && read(models) === null && !read(modelsLoading)) {
    void loadModels(false);
  }
  if (next === 'specs') {
    const current = read(project);
    if (current) {
      void prefetchCapabilityDrift(current.workspaceId, current.capabilities);
    }
  }
}

async function readFocusedWorkspace(): Promise<string | null> {
  try {
    const context = await host.call('workspace.readContext');
    return context?.workspaceId ?? null;
  } catch {
    return null;
  }
}

async function startFromWorkspace(id: string | null): Promise<void> {
  if (read(workspaceStarted)) {
    if (id === (read(focusedWorkspace) ?? null)) return;
    set(focusedWorkspace, id);
    resetWorkspaceView();
    set(project, null);
    set(projectLoading, true);
    set(projectError, null);
    await reportLocale();
    await requestRefresh();
    if (read(tab) === 'models' && read(models) === null) {
      await loadModels(false);
    }
    return;
  }
  set(workspaceStarted, true);
  set(focusedWorkspace, id);
  await reportLocale();
  await loadProject(false);
  if (read(tab) === 'models' && read(models) === null) {
    await loadModels(false);
  }
  const saved = read(selectedChange);
  if (saved !== null) {
    await loadDetail(saved, false);
  }
}

export function setup(ctx: PanelContext): void {
  setLanguage(languageFromLocale(env.locale));
  ctx.subscriptions.push(
    on('workspace.changed', ({ context }) => {
      void startFromWorkspace(context?.workspaceId ?? null);
    }),
    plugin.on('project.changed', (notice) => {
      void handleProjectChanged(notice);
    }),
  );
  void (async () => {
    const id = await readFocusedWorkspace();
    await startFromWorkspace(id);
  })();
}

export default function Panel() {
  const current = read(project);
  const loading = read(projectLoading);
  const problem = read(projectError);
  const activeTab = read(tab);
  const selected = read(selectedChange);
  const newOpen = read(showNewChange);
  const currentModels = read(models);
  const modelsBusy = read(modelsLoading);
  const modelsProblem = read(modelsError);
  const detailValue = read(detail);
  const detailBusy = read(detailLoading);
  const detailProblem = read(detailError);
  const fileProblem = read(fileError);
  const busy = read(actionBusy);
  const actionProblem = read(actionError);
  const creating = read(creatingForm);
  const submitProblem = read(formError);
  const saving = read(savingPhase);
  const saveProblem = read(saveError);
  const initIsBusy = read(initBusy);
  const initProblem = read(initError);

  if (current === null) {
    return (
      <Stack gap="md">
        {problem ? (
          <ErrorState
            failure={problem}
            onRetry={() => {
              void reload();
            }}
          />
        ) : (
          <LoadingState label={translateKey('loading')} />
        )}
      </Stack>
    );
  }

  if (blockedState(current.compatibility) !== null) {
    return (
      <CompatibilityGate
        compatibility={current.compatibility}
        initBusy={initIsBusy}
        initError={initProblem}
        onRetry={() => {
          void reload();
        }}
        onInit={() => {
          void initProject();
        }}
      />
    );
  }

  return (
    <Stack gap="md">
      <Tabs
        label={translateKey('tabsLabel')}
        value={activeTab}
        onChange={(value) => changeTab(value as TabId)}
      >
        <Tab value="changes" label={translateKey('tabChanges')}>
          <Stack gap="md">
            <CompatibilityWarnings compatibility={current.compatibility} />
            {selected !== null ? (
              <ChangeDetailView
                name={selected}
                detail={
                  detailValue && detailValue.change === selected
                    ? detailValue
                    : null
                }
                loading={detailBusy}
                error={detailProblem}
                fileError={fileProblem}
                workspaceId={current.workspaceId}
                profiles={current.profiles}
                models={currentModels}
                modelsLoading={modelsBusy}
                modelsError={modelsProblem}
                existingNames={current.changes.map((change) => change.name)}
                reviewers={current.reviewers}
                actions={current.compatibility.actions}
                onBack={backToList}
                onRetry={() => {
                  const name = read(selectedChange);
                  if (name !== null) void loadDetail(name, false);
                }}
                onOpenFile={(path) => {
                  void openFile(path);
                }}
                onLoadModels={(refresh) => {
                  void loadModels(refresh === true);
                }}
                onChanged={notifyChanged}
                onArchived={handleArchived}
              />
            ) : newOpen ? (
              <NewChangeView
                existingNames={current.changes.map((change) => change.name)}
                models={currentModels}
                modelsLoading={modelsBusy}
                modelsError={modelsProblem}
                draftProfile={current.profiles.resolved.draft}
                creating={creating}
                error={submitProblem}
                createBlockedKey={
                  !current.compatibility.actions.createChange
                    ? 'reason_actions_disabled'
                    : isNotImplemented('change.create')
                      ? 'reason_not_implemented'
                      : null
                }
                onLoadModels={(refresh) => {
                  void loadModels(refresh === true);
                }}
                onSubmit={(input) => {
                  void submitNewChange(input);
                }}
                onCancel={() => {
                  set(showNewChange, false);
                }}
              />
            ) : (
              <ChangesView
                project={current}
                models={currentModels}
                modelsLoading={modelsBusy}
                modelsError={modelsProblem}
                actionBusy={busy}
                actionError={actionProblem}
                archiveConfirm={read(archiveConfirm)}
                approveConfirm={read(approveConfirm)}
                archiveResult={read(archiveResult)}
                confirmBusy={read(confirmBusy)}
                confirmError={read(confirmError)}
                onLoadModels={(refresh) => {
                  void loadModels(refresh === true);
                }}
                onOpenChange={openChange}
                onNewChange={openNewChange}
                onRunAction={(change) => {
                  void runAction(change);
                }}
                onFocusTerminal={(terminalId) => {
                  void focusTerminal(terminalId);
                }}
                onConfirmArchive={() => {
                  void confirmArchiveFromList();
                }}
                onConfirmApprove={() => {
                  void confirmUnreviewedFromList();
                }}
                onCancelConfirm={cancelListConfirm}
              />
            )}
          </Stack>
        </Tab>
        <Tab value="specs" label={translateKey('tabSpecs')}>
          <Stack gap="md">
            <CompatibilityWarnings compatibility={current.compatibility} />
            <SpecsView
              capabilities={current.capabilities}
              workspaceId={current.workspaceId}
              existingNames={current.changes.map((change) => change.name)}
              profiles={current.profiles}
              models={currentModels}
              modelsLoading={modelsBusy}
              modelsError={modelsProblem}
              actions={current.compatibility.actions}
              onLoadModels={(refresh) => {
                void loadModels(refresh === true);
              }}
              onChanged={notifyChanged}
            />
          </Stack>
        </Tab>
        <Tab value="models" label={translateKey('tabModels')}>
          <Stack gap="md">
            <CompatibilityWarnings compatibility={current.compatibility} />
            <ModelsView
              profiles={current.profiles}
              models={currentModels}
              modelsLoading={modelsBusy}
              modelsError={modelsProblem}
              reviewers={current.reviewers}
              savingPhase={saving}
              saveError={saveProblem}
              profilesSetDisabled={isNotImplemented('profiles.set')}
              onLoadModels={(refresh) => {
                void loadModels(refresh === true);
              }}
              onSaveProfile={(phase, profile) => {
                void saveProfile(phase, profile);
              }}
            />
          </Stack>
        </Tab>
      </Tabs>
      {actionProblem && activeTab !== 'changes' ? (
        <Callout tone="danger">
          <FailureBody failure={actionProblem.failure} />
        </Callout>
      ) : null}
    </Stack>
  );
}
