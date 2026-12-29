import type { MessageKey } from '../i18n.ts';
import type { Stage, StageWarning } from '../protocol.ts';

export function stageLabelKey(stage: Stage): MessageKey {
  switch (stage) {
    case 'drafting':
      return 'stageDrafting';
    case 'reviewing':
      return 'stageReviewing';
    case 'ready_to_archive':
      return 'stageReadyToArchive';
    case 'implementing':
      return 'stageImplementing';
    case 'approved':
      return 'stageApproved';
    case 'to_fix':
      return 'stageToFix';
    case 'to_review':
      return 'stageToReview';
    case 'to_decide':
      return 'stageToDecide';
    case 'to_approve':
      return 'stageToApprove';
  }
}

export function stageHintKey(stage: Stage): MessageKey {
  switch (stage) {
    case 'drafting':
      return 'hintDrafting';
    case 'reviewing':
      return 'hintReviewing';
    case 'ready_to_archive':
      return 'hintReadyToArchive';
    case 'implementing':
      return 'hintImplementing';
    case 'approved':
      return 'hintApproved';
    case 'to_fix':
      return 'hintToFix';
    case 'to_review':
      return 'hintToReview';
    case 'to_decide':
      return 'hintToDecide';
    case 'to_approve':
      return 'hintToApprove';
  }
}

export function stageTone(stage: Stage): 'neutral' | 'accent' | 'success' | 'warning' {
  switch (stage) {
    case 'drafting':
      return 'neutral';
    case 'reviewing':
    case 'implementing':
      return 'accent';
    case 'ready_to_archive':
    case 'approved':
      return 'success';
    case 'to_fix':
    case 'to_review':
    case 'to_decide':
    case 'to_approve':
      return 'warning';
  }
}

export function warningKey(warning: StageWarning): MessageKey {
  switch (warning) {
    case 'implementation_without_approval':
      return 'warningImplementationWithoutApproval';
    case 'approval_suspended':
      return 'warningApprovalSuspended';
  }
}
