import type { MessageKey } from '../i18n.ts';
import type { ReviewerCli, ReviewerCliState } from '../protocol.ts';
import { translateKey } from './text.tsx';

/** Reviewers disabled in this version, regardless of their stored check state. */
export function isReviewerDisabled(cli: string): boolean {
  return cli === 'codex';
}

export function reviewerName(cli: string): string {
  if (cli === 'claude') return 'Claude';
  if (cli === 'codex') return 'Codex';
  return cli;
}

function statusKey(status: ReviewerCliState['status']): MessageKey {
  switch (status) {
    case 'passed':
      return 'reviewCheckPassed';
    case 'failed':
      return 'reviewCheckFailed';
    case 'inconclusive':
      return 'reviewCheckInconclusive';
    case 'unavailable':
      return 'reviewCheckFailed';
    case 'not_checked':
      return 'reviewCheckPending';
  }
}

export function reviewerStatusLabel(cli: string, state: ReviewerCliState | undefined): string {
  if (isReviewerDisabled(cli)) {
    const base = translateKey('reviewCodexDisabled');
    return state?.failedCheck ? `${base} (${state.failedCheck})` : base;
  }
  if (!state) return translateKey('reviewCheckPending');
  if (state.status === 'failed' || state.status === 'inconclusive') {
    const key = statusKey(state.status) as
      | 'reviewCheckFailed'
      | 'reviewCheckInconclusive';
    return translateKey(key, { check: state.failedCheck ?? '—' });
  }
  if (state.status === 'unavailable') return translateKey('reason_cli_not_supported');
  return translateKey(statusKey(state.status));
}

export function reviewerExcludedReason(cli: ReviewerCli, state: ReviewerCliState | undefined): string {
  if (isReviewerDisabled(cli)) return reviewerStatusLabel(cli, state);
  if (!state) return translateKey('reviewerUnknown');
  if (state.failedCheck) {
    return translateKey('reviewCheckFailed', { check: state.failedCheck });
  }
  return translateKey(statusKey(state.status));
}

export function canTestReviewer(cli: ReviewerCli, state: ReviewerCliState | undefined): boolean {
  if (isReviewerDisabled(cli)) return false;
  return !state || state.status !== 'passed';
}
