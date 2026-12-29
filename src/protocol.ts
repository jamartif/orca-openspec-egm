// Panel <-> worker contract for the openspec-egm plugin.
//
// Every request carries `workspaceId` (the workspace the panel is showing) and is rejected
// with `conflict`/`workspace_changed` when it no longer matches the focused workspace.
// Requests that act on a plan also carry `planHash` and are rejected with
// `conflict`/`plan_changed` when the plan changed.
//
// Expected failures are returned as normal results shaped `{ error: { code, reason } }`
// (plus `detail` only for messages coming from external CLIs). The panel translates `reason`.
import type { ArchiveTotals } from './core/contracts.ts';
import type { CurrentFinding, FindingStatus } from './core/findings.ts';
import type { GuardReason } from './core/guards.ts';
import type { PlanDiff } from './core/plan.ts';
import type {
  Phase as ProfilePhase,
  Profile,
  StoredProfile,
} from './core/profiles.ts';
import type {
  Stage,
  StageAction,
  StageWarning,
} from './core/stage.ts';
import type {
  ApprovalRecord,
  DecisionRecord,
  DriftAction,
  DriftDifference,
  DriftKind,
  DriftPriority,
  DriftRecord,
  DriftStatus,
  JobRecord,
  Phase as PromptPhase,
  ReviewMode,
  RoundRecord,
  RoundStatus,
  SessionRecord,
  Severity,
} from './core/store.ts';

export type {
  ApprovalRecord,
  ArchiveTotals,
  CurrentFinding,
  DecisionRecord,
  DriftAction,
  DriftDifference,
  DriftKind,
  DriftPriority,
  DriftRecord,
  DriftStatus,
  FindingStatus,
  GuardReason,
  JobRecord,
  PlanDiff,
  Profile,
  ProfilePhase,
  PromptPhase,
  ReviewMode,
  RoundRecord,
  RoundStatus,
  SessionRecord,
  Severity,
  Stage,
  StageAction,
  StageWarning,
  StoredProfile,
};

// ---------------------------------------------------------------------------
// Errors and common shapes

export type Locale = 'en' | 'es';

export type RequestErrorCode =
  | 'invalid_params'
  | 'conflict'
  | 'unavailable'
  | 'action_failed';

export type KnownReason =
  | 'not_implemented'
  | 'invalid_params'
  | 'invalid_profile'
  | 'invalid_phase'
  | 'internal_error'
  // Workspace and platform
  | 'no_workspace'
  | 'unsupported_platform'
  | 'remote_workspace'
  | 'wsl_workspace'
  | 'workspace_changed'
  | 'workspace_unavailable'
  | 'not_git_repository'
  | 'no_openspec'
  | 'already_initialized'
  // OpenSpec discovery and compatibility
  | 'openspec_not_found'
  | 'openspec_not_absolute'
  | 'openspec_not_executable'
  | 'openspec_inside_repo'
  | 'openspec_too_old'
  | 'openspec_incompatible'
  | 'openspec_command_failed'
  | 'template_not_package'
  | 'unsupported_root_source'
  // Config guards (same names as core/guards.ts)
  | 'unsupported_platform_guard'
  | 'config_unreadable'
  | 'config_ambiguous'
  | 'config_conflict'
  | 'duplicate_key'
  | 'unsupported_presets'
  | 'unsupported_store'
  | 'unsupported_schema'
  | 'unsupported_preset'
  // Changes and plans
  | 'change_not_found'
  | 'change_exists'
  | 'invalid_change_name'
  | 'reserved_change_name'
  | 'plan_changed'
  | 'change_locked'
  | 'drafter_busy'
  | 'implementer_busy'
  | 'round_running'
  | 'agent_busy'
  // Profiles and Orca CLI
  | 'agent_not_allowed'
  | 'agent_not_installed'
  | 'model_unavailable'
  | 'effort_unavailable'
  | 'agent_launch_failed'
  | 'agent_launch_invalid_response'
  | 'terminal_send_failed'
  | 'session_save_failed'
  // Files and terminals
  | 'path_invalid'
  | 'path_outside_workspace'
  | 'focus_failed'
  // Review
  | 'plan_incomplete'
  | 'repo_too_large'
  | 'round_not_found'
  | 'round_not_running'
  | 'round_not_resumable'
  | 'reviewer_not_admitted'
  | 'isolation_failed'
  | 'isolation_inconclusive'
  | 'cli_not_supported'
  // Findings and approval
  | 'finding_not_found'
  | 'finding_not_dismissable'
  | 'decision_reason_required'
  | 'pending_findings'
  | 'accepted_findings'
  | 'automatic_blockers'
  | 'unreviewed_confirmation_required'
  | 'validation_failed'
  // Archive and drift
  | 'tasks_pending'
  | 'approval_missing'
  | 'archive_failed'
  | 'comparison_not_found'
  | 'comparison_changed'
  | 'comparison_stale'
  | 'drift_failed'
  | 'no_capabilities';

export type ReasonCode = KnownReason | (string & {});

export interface RequestError {
  code: RequestErrorCode;
  reason: ReasonCode;
  /** Terminal to offer when a conflict is caused by an agent that is busy. */
  terminalId?: string;
}

export interface RequestFailure {
  error: RequestError;
  /** Only messages coming from external CLIs (or raw CLI output). */
  detail?: string;
}

export type Response<T> = T | RequestFailure;

export function isRequestFailure(value: unknown): value is RequestFailure {
  if (typeof value !== 'object' || value === null || !('error' in value)) return false;
  const error = (value as { error?: unknown }).error;
  return (
    typeof error === 'object' &&
    error !== null &&
    !Array.isArray(error) &&
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { reason?: unknown }).reason === 'string'
  );
}

export interface RequestMeta {
  /**
   * The workspace the panel is showing. Omit only when it shows no workspace.
   * The worker rejects with conflict/workspace_changed when it differs from the focused one.
   */
  workspaceId?: string;
}

export interface PlanRequestMeta extends RequestMeta {
  change: string;
  planHash: string;
}

// ---------------------------------------------------------------------------
// Compatibility and project state

export type WorkspaceKind = 'local' | 'remote' | 'wsl';

export interface WorkspaceInfo {
  id: string;
  path: string;
  kind: WorkspaceKind;
  hostId: string | null;
}

export type WorkspaceUnavailableReason =
  | 'no_workspace'
  | 'unsupported_platform'
  | 'remote_workspace'
  | 'wsl_workspace';

export interface OpenSpecInfo {
  status: 'ok' | 'untested' | 'missing' | 'invalid' | 'incompatible' | 'unavailable';
  reason?: ReasonCode;
  version?: string;
  /** Absolute path of the OpenSpec executable that was found. */
  executablePath?: string;
  command?: string;
  field?: string;
  /** CLI message coming from OpenSpec, when any. */
  detail?: string;
}

export interface GuardInfo {
  ok: boolean;
  reason?: GuardReason;
  file?: string | null;
  line?: number | null;
}

export interface CheckInfo {
  ok: boolean;
  reason?: ReasonCode;
  command?: string;
  field?: string;
  detail?: string;
}

export interface ActionAvailability {
  createChange: boolean;
  draft: boolean;
  fix: boolean;
  review: boolean;
  decide: boolean;
  approve: boolean;
  implement: boolean;
  archive: boolean;
  drift: boolean;
}

export interface ProjectCompatibility {
  platform: string;
  workspace: WorkspaceInfo | null;
  workspaceReason: WorkspaceUnavailableReason | null;
  git: { ok: boolean };
  hasOpenSpecDir: boolean;
  /** First reason that disables project actions; null when ready or only warning. */
  blocker: ReasonCode | null;
  openspec: OpenSpecInfo;
  templates: CheckInfo;
  guards: GuardInfo;
  rootSource: CheckInfo;
  validate: CheckInfo;
  apply: CheckInfo;
  actions: ActionAvailability;
}

export type ReviewerCli = 'claude' | 'codex';

export type ReviewerCheckStatus =
  | 'not_checked'
  | 'passed'
  | 'failed'
  | 'inconclusive'
  | 'unavailable';

export interface ReviewerCliState {
  cli: ReviewerCli;
  status: ReviewerCheckStatus;
  /** Identifier of the failed check, or null. */
  failedCheck: string | null;
  version: string | null;
  admitted: boolean;
}

export interface ProfilesState {
  saved: Partial<Record<ProfilePhase, StoredProfile>>;
  resolved: Record<ProfilePhase, StoredProfile>;
  defaults: Record<ProfilePhase, Profile>;
  phases: readonly ProfilePhase[];
}

export interface ModelOption {
  id: string;
  label: string;
  isDefault: boolean;
  efforts: string[];
  effortsKnown: boolean;
}

export interface AgentModels {
  status: 'available' | 'unavailable';
  models: ModelOption[];
}

export interface AgentCatalogueEntry {
  id: string;
  name: string;
  default: boolean;
  models: AgentModels;
}

export interface ModelsGetResponse {
  status: 'available' | 'unavailable';
  agents: AgentCatalogueEntry[];
  admittedReviewers: ReviewerCli[];
  fetchedAt: string | null;
}

export interface ChangeSummaryView {
  name: string;
  stage: Stage;
  progress: { completed: number; total: number };
  pending: number;
  action: StageAction;
  warnings: StageWarning[];
  /** Terminal of the agent that is working on this change, when that is the main action. */
  terminalId: string | null;
  registryDamaged: boolean;
}

export interface CapabilitySummary {
  name: string;
  comparison: DriftSummary | null;
}

export interface DriftSummary {
  status: DriftStatus;
  at: string;
  cli: string;
  model: string;
  effort: string;
  differenceCount: number;
  outdated: boolean;
}

export interface ProjectGetResponse {
  workspaceId: string | null;
  locale: Locale;
  compatibility: ProjectCompatibility;
  reviewers: Record<ReviewerCli, ReviewerCliState>;
  profiles: ProfilesState;
  changes: ChangeSummaryView[];
  capabilities: CapabilitySummary[];
}

// ---------------------------------------------------------------------------
// Change detail

export interface ChangeFileView {
  /** Path relative to the change folder, e.g. `proposal.md`. */
  relativePath: string;
  /** Path relative to the workspace root, e.g. `openspec/changes/x/proposal.md`. */
  path: string;
  hash: string;
}

export interface RoundSummaryView {
  id: string;
  mode: ReviewMode;
  status: RoundStatus;
  planHash: string;
  startedAt: string;
  finishedAt: string | null;
  reviewerCount: number;
  reviewersFinished: number;
  findingCount: number;
  pending: number;
  current: boolean;
  clean: boolean;
}

export interface FindingView extends CurrentFinding {
  dismissable: boolean;
}

export interface DriftView extends DriftRecord {
  outdated: boolean;
}

export interface ChangeDriftView {
  capabilities: Record<string, DriftView>;
  outdated: boolean;
  at: string | null;
}

export interface JobFailureView {
  phase: PromptPhase;
  terminalId: string;
  outcome: string;
  at: number;
}

export interface ChangeGetResponse {
  change: string;
  planHash: string;
  summary: ChangeSummaryView;
  files: ChangeFileView[];
  rounds: RoundSummaryView[];
  lastRound: RoundRecord | null;
  findings: FindingView[];
  convergence: { cleanRounds: number; roundsWithoutConvergence: number };
  approval: ApprovalRecord | null;
  changedFiles: {
    sinceApproval: PlanDiff | null;
    sinceLastRound: PlanDiff | null;
  };
  drift: ChangeDriftView | null;
  jobs: JobRecord[];
  reusesDrafter: boolean;
  failures: JobFailureView[];
}

// ---------------------------------------------------------------------------
// Requests

export interface ProjectGetInput extends RequestMeta {}

export interface ProjectInitInput extends RequestMeta {}

export interface ProjectInitResponse {
  terminalId: string;
}

export interface ChangeGetInput extends RequestMeta {
  change: string;
}

export interface ProfileSelection {
  agent: string;
  model?: string;
  effort?: string;
  custom?: boolean;
}

export interface DriftDifferenceRef {
  change?: string;
  capability: string;
  at: string;
  index: number;
}

export interface ChangeCreateInput extends RequestMeta {
  name: string;
  description: string;
  differences?: DriftDifferenceRef[];
  profile?: ProfileSelection;
}

export interface ChangeDraftInput extends RequestMeta {
  change: string;
  profile?: ProfileSelection;
}

export interface ChangeJobInput extends PlanRequestMeta {
  profile?: ProfileSelection;
}

export interface ChangeJobResponse {
  terminalId: string;
}

export interface ChangeArchiveInput extends PlanRequestMeta {}

export interface ChangeArchiveResponse {
  totals: ArchiveTotals | null;
  archivedWithoutBreakdown: boolean;
}

export interface ModelsGetInput extends RequestMeta {
  refresh?: boolean;
}

export interface ProfilesSetInput extends RequestMeta {
  phase: ProfilePhase;
  profile: ProfileSelection | null;
}

export interface ProcOk {
  ok: true;
}

export interface ReviewerCheckInput extends RequestMeta {
  cli: ReviewerCli;
}

export interface ReviewStartInput extends PlanRequestMeta {
  mode: ReviewMode;
  profile?: ProfileSelection;
}

export interface ReviewStartResponse {
  roundId: string;
}

export interface ReviewRoundInput extends RequestMeta {
  change: string;
  roundId: string;
}

export type DecisionInputKind = 'accepted' | 'dismissed';

export interface FindingDecideInput extends PlanRequestMeta {
  key: string;
  decision: DecisionInputKind | null;
  reason?: string;
}

export interface PlanApproveInput extends PlanRequestMeta {
  unreviewed: boolean;
}

export interface DriftStartInput extends RequestMeta {
  capabilities?: string[];
  change?: string;
  profile?: ProfileSelection;
}

export interface DriftGetInput extends RequestMeta {
  capability?: string;
  change?: string;
}

export interface DriftCapabilityView extends DriftView {
  kind: 'capability';
  capability: string;
}

export interface DriftChangeView {
  kind: 'change';
  change: string;
  capabilities: Record<string, DriftView>;
  outdated: boolean;
  at: string | null;
}

export type DriftGetResponse = DriftCapabilityView | DriftChangeView | null;

export interface FileOpenInput extends RequestMeta {
  path: string;
}

export interface TerminalFocusInput extends RequestMeta {
  terminalId: string;
}

/** Report the Orca UI locale (or a BCP-47 tag such as `es-ES`). Added because D10 lacked one. */
export interface LocaleSetInput extends RequestMeta {
  locale: string;
}

export interface LocaleSetResponse {
  ok: true;
  locale: Locale;
}

// ---------------------------------------------------------------------------
// Worker -> panel notices

export interface ProjectChangedNotice {
  /** Re-request `project.get`. */
  project: boolean;
  /** Change names whose detail changed. */
  changes: string[];
  /** Capability names whose drift summary/record changed. */
  capabilities: string[];
}

declare module 'orca' {
  interface PluginRequests {
    'project.get': { input: ProjectGetInput; output: Response<ProjectGetResponse> };
    'project.init': { input: ProjectInitInput; output: Response<ProjectInitResponse> };
    'change.get': { input: ChangeGetInput; output: Response<ChangeGetResponse> };
    'change.create': { input: ChangeCreateInput; output: Response<ChangeJobResponse> };
    'change.draft': { input: ChangeDraftInput; output: Response<ChangeJobResponse> };
    'change.fix': { input: ChangeJobInput; output: Response<ChangeJobResponse> };
    'change.implement': { input: ChangeJobInput; output: Response<ChangeJobResponse> };
    'change.archive': { input: ChangeArchiveInput; output: Response<ChangeArchiveResponse> };
    'models.get': { input: ModelsGetInput; output: Response<ModelsGetResponse> };
    'profiles.set': { input: ProfilesSetInput; output: Response<ProcOk> };
    'reviewer.check': { input: ReviewerCheckInput; output: Response<ProcOk> };
    'review.start': { input: ReviewStartInput; output: Response<ReviewStartResponse> };
    'review.cancel': { input: ReviewRoundInput; output: Response<ProcOk> };
    'review.resume': { input: ReviewRoundInput; output: Response<ProcOk> };
    'finding.decide': { input: FindingDecideInput; output: Response<ProcOk> };
    'plan.approve': { input: PlanApproveInput; output: Response<ProcOk> };
    'drift.start': { input: DriftStartInput; output: Response<ProcOk> };
    'drift.get': { input: DriftGetInput; output: Response<DriftGetResponse> };
    'file.open': { input: FileOpenInput; output: Response<ProcOk> };
    'terminal.focus': { input: TerminalFocusInput; output: Response<ProcOk> };
    'locale.set': { input: LocaleSetInput; output: Response<LocaleSetResponse> };
  }

  interface PluginPanelEvents {
    'project.changed': ProjectChangedNotice;
  }
}
