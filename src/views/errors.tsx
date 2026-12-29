import { Stack, Text } from 'orca';
import type { MessageKey } from '../i18n.ts';
import type { KnownReason, RequestFailure, ReasonCode } from '../protocol.ts';
import { translateKey } from './text.tsx';

const REASON_KEYS: Record<KnownReason, MessageKey> = {
  not_implemented: 'reason_not_implemented',
  invalid_params: 'reason_invalid_params',
  invalid_profile: 'reason_invalid_profile',
  invalid_phase: 'reason_invalid_phase',
  internal_error: 'reason_internal_error',
  no_workspace: 'reason_no_workspace',
  unsupported_platform: 'reason_unsupported_platform',
  remote_workspace: 'reason_remote_workspace',
  wsl_workspace: 'reason_wsl_workspace',
  workspace_changed: 'reason_workspace_changed',
  workspace_unavailable: 'reason_workspace_unavailable',
  not_git_repository: 'reason_not_git_repository',
  no_openspec: 'reason_no_openspec',
  already_initialized: 'reason_already_initialized',
  openspec_not_found: 'reason_openspec_not_found',
  openspec_not_absolute: 'reason_openspec_not_absolute',
  openspec_not_executable: 'reason_openspec_not_executable',
  openspec_inside_repo: 'reason_openspec_inside_repo',
  openspec_too_old: 'reason_openspec_too_old',
  openspec_incompatible: 'reason_openspec_incompatible',
  openspec_command_failed: 'reason_openspec_command_failed',
  template_not_package: 'reason_template_not_package',
  unsupported_root_source: 'reason_unsupported_root_source',
  unsupported_platform_guard: 'reason_unsupported_platform_guard',
  config_unreadable: 'reason_config_unreadable',
  config_ambiguous: 'reason_config_ambiguous',
  config_conflict: 'reason_config_conflict',
  duplicate_key: 'reason_duplicate_key',
  unsupported_presets: 'reason_unsupported_presets',
  unsupported_store: 'reason_unsupported_store',
  unsupported_schema: 'reason_unsupported_schema',
  unsupported_preset: 'reason_unsupported_preset',
  change_not_found: 'reason_change_not_found',
  change_exists: 'reason_change_exists',
  invalid_change_name: 'reason_invalid_change_name',
  reserved_change_name: 'reason_reserved_change_name',
  plan_changed: 'reason_plan_changed',
  change_locked: 'reason_change_locked',
  drafter_busy: 'reason_drafter_busy',
  implementer_busy: 'reason_implementer_busy',
  round_running: 'reason_round_running',
  agent_busy: 'reason_agent_busy',
  agent_not_allowed: 'reason_agent_not_allowed',
  agent_not_installed: 'reason_agent_not_installed',
  model_unavailable: 'reason_model_unavailable',
  effort_unavailable: 'reason_effort_unavailable',
  agent_launch_failed: 'reason_agent_launch_failed',
  agent_launch_invalid_response: 'reason_agent_launch_invalid_response',
  terminal_send_failed: 'reason_terminal_send_failed',
  session_save_failed: 'reason_session_save_failed',
  path_invalid: 'reason_path_invalid',
  path_outside_workspace: 'reason_path_outside_workspace',
  focus_failed: 'reason_focus_failed',
  plan_incomplete: 'reason_plan_incomplete',
  repo_too_large: 'reason_repo_too_large',
  round_not_found: 'reason_round_not_found',
  round_not_running: 'reason_round_not_running',
  round_not_resumable: 'reason_round_not_resumable',
  reviewer_not_admitted: 'reason_reviewer_not_admitted',
  isolation_failed: 'reason_isolation_failed',
  isolation_inconclusive: 'reason_isolation_inconclusive',
  cli_not_supported: 'reason_cli_not_supported',
  finding_not_found: 'reason_finding_not_found',
  finding_not_dismissable: 'reason_finding_not_dismissable',
  decision_reason_required: 'reason_decision_reason_required',
  pending_findings: 'reason_pending_findings',
  accepted_findings: 'reason_accepted_findings',
  automatic_blockers: 'reason_automatic_blockers',
  unreviewed_confirmation_required: 'reason_unreviewed_confirmation_required',
  validation_failed: 'reason_validation_failed',
  tasks_pending: 'reason_tasks_pending',
  approval_missing: 'reason_approval_missing',
  archive_failed: 'reason_archive_failed',
  comparison_not_found: 'reason_comparison_not_found',
  comparison_changed: 'reason_comparison_changed',
  comparison_stale: 'reason_comparison_stale',
  drift_failed: 'reason_drift_failed',
  no_capabilities: 'reason_no_capabilities',
};

/** Reason codes the worker can return beyond the original KnownReason list. */
const EXTRA_REASON_KEYS: Record<string, MessageKey> = {
  archive_without_breakdown: 'reason_archive_without_breakdown',
  comparison_running: 'reason_comparison_running',
  copy_failed: 'reason_copy_failed',
  file_open_failed: 'reason_file_open_failed',
  file_too_large: 'reason_file_too_large',
  git_failed: 'reason_git_failed',
  invalid_capability: 'reason_invalid_capability',
  invalid_target: 'reason_invalid_target',
  missing_file: 'reason_missing_file',
  missing_spec: 'reason_missing_spec',
  nothing_to_fix: 'reason_nothing_to_fix',
  repo_changed: 'reason_repo_changed',
  terminal_create_failed: 'reason_terminal_create_failed',
  unsafe_path: 'reason_unsafe_path',
};

const HOST_REASON_KEYS: Record<string, MessageKey> = {
  timeout: 'reason_timeout',
  unavailable: 'reason_unavailable',
  capability_denied: 'reason_capability_denied',
  unknown_method: 'reason_unknown_method',
  not_permitted: 'reason_not_permitted',
};

export function reasonKey(reason: ReasonCode): MessageKey | null {
  if (Object.prototype.hasOwnProperty.call(REASON_KEYS, reason)) {
    return REASON_KEYS[reason as KnownReason];
  }
  if (Object.prototype.hasOwnProperty.call(EXTRA_REASON_KEYS, reason)) {
    return EXTRA_REASON_KEYS[reason] ?? null;
  }
  if (Object.prototype.hasOwnProperty.call(HOST_REASON_KEYS, reason)) {
    return HOST_REASON_KEYS[reason] ?? null;
  }
  return null;
}

export function reasonText(reason: ReasonCode | null | undefined): string {
  if (!reason) return translateKey('errorGeneric');
  const key = reasonKey(reason);
  return key ? translateKey(key) : translateKey('errorWithReason', { reason });
}

export function failureText(failure: RequestFailure): string {
  return reasonText(failure.error.reason);
}

/** Translated reason plus the plain-text detail coming from an external CLI. */
export function FailureBody({ failure }: { failure: RequestFailure }) {
  return (
    <Stack gap="xs">
      <Text size="sm">{reasonText(failure.error.reason)}</Text>
      {failure.detail ? (
        <Text size="xs" muted>
          {failure.detail}
        </Text>
      ) : null}
    </Stack>
  );
}
