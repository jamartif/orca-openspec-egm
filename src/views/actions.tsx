import { atom, read, update } from 'orca';
import type { PluginRequests } from 'orca';
import type { MessageKey } from '../i18n.ts';
import type {
  ActionAvailability,
  ProfilePhase,
  StageAction,
} from '../protocol.ts';

type RequestName = keyof PluginRequests;

export interface ActionSpec {
  labelKey: MessageKey;
  request: RequestName | null;
  availability: keyof ActionAvailability | null;
  profilePhase: ProfilePhase | null;
}

export const ACTION_SPECS: Readonly<Record<StageAction, ActionSpec>> = {
  continue_draft: {
    labelKey: 'actionContinueDraft',
    request: 'change.draft',
    availability: 'draft',
    profilePhase: 'draft',
  },
  view_progress: {
    labelKey: 'actionViewProgress',
    request: null,
    availability: null,
    profilePhase: null,
  },
  archive: {
    labelKey: 'actionArchive',
    request: 'change.archive',
    availability: 'archive',
    profilePhase: null,
  },
  continue_implement: {
    labelKey: 'actionContinueImplement',
    request: 'change.implement',
    availability: 'implement',
    profilePhase: 'implement',
  },
  implement: {
    labelKey: 'actionImplement',
    request: 'change.implement',
    availability: 'implement',
    profilePhase: 'implement',
  },
  fix: {
    labelKey: 'actionFix',
    request: 'change.fix',
    availability: 'fix',
    profilePhase: 'fix',
  },
  review: {
    labelKey: 'actionReview',
    request: 'review.start',
    availability: 'review',
    profilePhase: 'review',
  },
  resume_review: {
    labelKey: 'actionResumeReview',
    request: 'review.resume',
    availability: 'review',
    profilePhase: null,
  },
  view_findings: {
    labelKey: 'actionViewFindings',
    request: null,
    availability: null,
    profilePhase: null,
  },
  approve: {
    labelKey: 'actionApprove',
    request: 'plan.approve',
    availability: 'approve',
    profilePhase: null,
  },
  focus_terminal: {
    labelKey: 'actionFocusTerminal',
    request: 'terminal.focus',
    availability: null,
    profilePhase: null,
  },
};

const notImplemented = atom<RequestName[]>([]);

export function markNotImplemented(name: RequestName): void {
  update(notImplemented, (list) => (list.includes(name) ? list : [...list, name]));
}

export function isNotImplemented(name: RequestName): boolean {
  return read(notImplemented).includes(name);
}

export function notImplementedNames(): RequestName[] {
  return read(notImplemented);
}

export function actionBlockKey(
  spec: ActionSpec,
  actions: ActionAvailability,
): MessageKey | null {
  if (spec.request !== null && isNotImplemented(spec.request)) {
    return 'reason_not_implemented';
  }
  if (spec.availability !== null && !actions[spec.availability]) {
    return 'reason_actions_disabled';
  }
  return null;
}
