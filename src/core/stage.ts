export type Stage =
  | 'drafting'
  | 'reviewing'
  | 'ready_to_archive'
  | 'implementing'
  | 'approved'
  | 'to_fix'
  | 'to_review'
  | 'to_decide'
  | 'to_approve';

export type StageAction =
  | 'continue_draft'
  | 'view_progress'
  | 'archive'
  | 'continue_implement'
  | 'implement'
  | 'fix'
  | 'review'
  | 'resume_review'
  | 'view_findings'
  | 'approve'
  | 'focus_terminal';

export type StageWarning =
  | 'implementation_without_approval'
  | 'approval_suspended';

export interface StageArtifact {
  id: string;
  status: string;
}

export type StageArtifacts =
  | ReadonlyArray<StageArtifact>
  | Readonly<Record<string, string | undefined>>;

export interface StageAgents {
  drafter?: string | null;
  implementer?: string | null;
}

export interface StageInput {
  artifacts: StageArtifacts;
  roundRunning?: boolean;
  hasFinishedRound?: boolean;
  resumableRoundId?: string | null;
  pendingFindings?: number;
  acceptedFindings?: number;
  approvalCurrent?: boolean;
  automaticBlockers?: number;
  tasks: { total: number; completed: number };
  agents?: StageAgents | null;
}

export interface StageResult {
  stage: Stage;
  action: StageAction;
  warnings: StageWarning[];
}

const REQUIRED_ARTIFACTS = ['proposal', 'specs', 'design', 'tasks'];
const BUSY_STATES = new Set(['working', 'blocked', 'waiting']);

export const STATUS_BAR_STAGES: readonly Stage[] = ['to_decide', 'to_approve'];

function artifactStatus(artifacts: StageArtifacts, id: string): string | undefined {
  if (Array.isArray(artifacts)) {
    return (
      artifacts as ReadonlyArray<StageArtifact>
    ).find((artifact) => artifact.id === id)?.status;
  }
  return (artifacts as Readonly<Record<string, string | undefined>>)[id];
}

function isBusy(state: string | null | undefined): boolean {
  return typeof state === 'string' && BUSY_STATES.has(state);
}

export function computeStage(input: StageInput): StageResult {
  const incomplete = REQUIRED_ARTIFACTS.some((id) => {
    const status = artifactStatus(input.artifacts, id);
    return status !== 'done' && status !== 'skipped';
  });
  const roundRunning = input.roundRunning === true;
  const hasFinishedRound = input.hasFinishedRound === true;
  const pendingFindings = input.pendingFindings ?? 0;
  const acceptedFindings = input.acceptedFindings ?? 0;
  const approvalCurrent = input.approvalCurrent === true;
  const automaticBlockers = input.automaticBlockers ?? 0;
  const tasksTotal = input.tasks.total ?? 0;
  const tasksCompleted = input.tasks.completed ?? 0;
  const allTasksDone = tasksTotal > 0 && tasksCompleted >= tasksTotal;
  const someTaskDone = tasksCompleted > 0;
  const drafterBusy = isBusy(input.agents?.drafter);
  const implementerBusy = isBusy(input.agents?.implementer);
  const anyAgentBusy = drafterBusy || implementerBusy;
  const approvalValid = approvalCurrent && automaticBlockers === 0;
  const approvalSuspended = approvalCurrent && automaticBlockers > 0;

  let stage: Stage;
  if (incomplete) {
    stage = 'drafting';
  } else if (roundRunning) {
    stage = 'reviewing';
  } else if (approvalValid && allTasksDone) {
    stage = 'ready_to_archive';
  } else if (approvalValid && (someTaskDone || implementerBusy)) {
    stage = 'implementing';
  } else if (approvalValid) {
    stage = 'approved';
  } else if (approvalSuspended) {
    stage = 'to_fix';
  } else if (!hasFinishedRound) {
    stage = 'to_review';
  } else if (pendingFindings > 0) {
    stage = 'to_decide';
  } else if (acceptedFindings > 0 || automaticBlockers > 0) {
    stage = 'to_fix';
  } else {
    stage = 'to_approve';
  }

  let action: StageAction;
  switch (stage) {
    case 'drafting':
      action = 'continue_draft';
      break;
    case 'reviewing':
      action = 'view_progress';
      break;
    case 'ready_to_archive':
      action = 'archive';
      break;
    case 'implementing':
      action = 'continue_implement';
      break;
    case 'approved':
      action = 'implement';
      break;
    case 'to_fix':
      action = 'fix';
      break;
    case 'to_review':
      action = input.resumableRoundId ? 'resume_review' : 'review';
      break;
    case 'to_decide':
      action = 'view_findings';
      break;
    case 'to_approve':
      action = 'approve';
      break;
  }
  if (anyAgentBusy) action = 'focus_terminal';

  const warnings: StageWarning[] = [];
  if (approvalSuspended) warnings.push('approval_suspended');
  if (!approvalCurrent && (someTaskDone || implementerBusy)) {
    warnings.push('implementation_without_approval');
  }

  return { stage, action, warnings };
}

export function countsInStatusBar(stage: Stage): boolean {
  return stage === 'to_decide' || stage === 'to_approve';
}

export function countStatusBar(stages: Iterable<Stage>): number {
  let count = 0;
  for (const stage of stages) {
    if (countsInStatusBar(stage)) count++;
  }
  return count;
}
