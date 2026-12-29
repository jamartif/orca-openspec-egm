import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  Progress,
  Row,
  Stack,
  Text,
} from 'orca';
import type { StoredProfile } from '../core/profiles.ts';
import type {
  ChangeArchiveResponse,
  ChangeSummaryView,
  ModelsGetResponse,
  ProjectGetResponse,
  RequestFailure,
} from '../protocol.ts';
import { ACTION_SPECS, actionBlockKey, isNotImplemented } from './actions.tsx';
import { ArchiveConfirmation, ArchiveResultView } from './archive.tsx';
import { FailureBody } from './errors.tsx';
import {
  CompactProfilePicker,
  fromSelection,
  overrideFor,
  phaseOverrideKey,
  profileIssueText,
} from './profile-options.tsx';
import { stageHintKey, stageLabelKey, stageTone, warningKey } from './stages.tsx';
import { translateKey } from './text.tsx';

export interface ActionErrorView {
  failure: RequestFailure;
  terminalId?: string;
}

export interface ArchiveConfirmView {
  change: string;
  planHash: string;
  specs: string[];
}

export interface ApproveConfirmView {
  change: string;
  planHash: string;
}

export interface ArchiveResultInfo {
  change: string;
  response: ChangeArchiveResponse;
}

export interface ChangesViewProps {
  project: ProjectGetResponse;
  models: ModelsGetResponse | null;
  modelsLoading: boolean;
  modelsError: RequestFailure | null;
  actionBusy: string | null;
  actionError: ActionErrorView | null;
  archiveConfirm: ArchiveConfirmView | null;
  approveConfirm: ApproveConfirmView | null;
  archiveResult: ArchiveResultInfo | null;
  confirmBusy: boolean;
  confirmError: RequestFailure | null;
  onLoadModels: (refresh?: boolean) => void;
  onOpenChange: (name: string) => void;
  onNewChange: () => void;
  onRunAction: (change: ChangeSummaryView) => void;
  onFocusTerminal: (terminalId: string) => void;
  onConfirmArchive: () => void;
  onConfirmApprove: () => void;
  onCancelConfirm: () => void;
}

function effectiveProfile(
  project: ProjectGetResponse,
  change: ChangeSummaryView,
  phase: 'draft' | 'fix' | 'review' | 'implement' | 'drift',
): StoredProfile {
  const override = overrideFor(phaseOverrideKey(change.name, phase));
  if (override) return fromSelection(override);
  return project.profiles.resolved[phase];
}

export function ChangesView({
  project,
  models,
  modelsLoading,
  modelsError,
  actionBusy,
  actionError,
  archiveConfirm,
  approveConfirm,
  archiveResult,
  confirmBusy,
  confirmError,
  onLoadModels,
  onOpenChange,
  onNewChange,
  onRunAction,
  onFocusTerminal,
  onConfirmArchive,
  onConfirmApprove,
  onCancelConfirm,
}: ChangesViewProps) {
  const canCreate =
    project.compatibility.actions.createChange && !isNotImplemented('change.create');
  const createBlockedKey = isNotImplemented('change.create')
    ? 'reason_not_implemented'
    : !project.compatibility.actions.createChange
      ? 'reason_actions_disabled'
      : null;

  const createButton = (
    <Button
      variant="solid"
      tone="accent"
      icon="add"
      disabled={!canCreate}
      onPress={onNewChange}
    >
      {translateKey('newChange')}
    </Button>
  );

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap gap="xs">
        <Heading level={2}>{translateKey('tabChanges')}</Heading>
        {project.changes.length > 0 ? createButton : null}
      </Row>
      {createBlockedKey ? (
        <Text muted size="xs">
          {translateKey(createBlockedKey)}
        </Text>
      ) : null}
      {archiveResult ? (
        <ArchiveResultView change={archiveResult.change} response={archiveResult.response} />
      ) : null}
      {actionError ? (
        <Callout tone="danger" icon="warning">
          <Stack gap="xs">
            <FailureBody failure={actionError.failure} />
            {actionError.terminalId ? (
              <Row>
                <Button
                  variant="outline"
                  size="xs"
                  icon="terminal"
                  onPress={() => onFocusTerminal(actionError.terminalId ?? '')}
                >
                  {translateKey('actionFocusTerminal')}
                </Button>
              </Row>
            ) : null}
          </Stack>
        </Callout>
      ) : null}
      {archiveConfirm ? (
        <ArchiveConfirmation
          change={archiveConfirm.change}
          specs={archiveConfirm.specs}
          busy={confirmBusy}
          error={confirmError}
          onConfirm={onConfirmArchive}
          onCancel={onCancelConfirm}
        />
      ) : null}
      {approveConfirm ? (
        <Callout tone="warning" icon="warning">
          <Stack gap="sm">
            <Text size="sm">{translateKey('approvalUnreviewedWarning')}</Text>
            {confirmError ? <FailureBody failure={confirmError} /> : null}
            <Row gap="xs" wrap>
              <Button
                variant="solid"
                tone="accent"
                size="xs"
                disabled={confirmBusy}
                onPress={onConfirmApprove}
              >
                {translateKey('approvalUnreviewedConfirm')}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={confirmBusy}
                onPress={onCancelConfirm}
              >
                {translateKey('cancel')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
      {project.changes.length === 0 ? (
        <EmptyState
          icon="file-text"
          title={translateKey('changesEmptyTitle')}
          description={translateKey('changesEmptyBody')}
        >
          {createButton}
        </EmptyState>
      ) : (
        <Stack gap="md">
          {project.changes.map((change) => {
            const spec = ACTION_SPECS[change.action];
            const blockedKey = actionBlockKey(spec, project.compatibility.actions);
            const phase = spec.profilePhase;
            const profile = phase ? effectiveProfile(project, change, phase) : null;
            const issue =
              phase && profile ? profileIssueText(phase, profile, models) : null;
            const busy = actionBusy === `${change.name}:${change.action}`;
            const disabled = busy || blockedKey !== null || issue !== null;
            const percent =
              change.progress.total > 0
                ? Math.round((100 * change.progress.completed) / change.progress.total)
                : 0;
            const progressLabel = translateKey('taskProgress', {
              completed: change.progress.completed,
              total: change.progress.total,
            });
            return (
              <Card key={change.name} title={change.name}>
                <Stack gap="sm">
                  <Row gap="xs" align="center" wrap>
                    <Badge tone={stageTone(change.stage)}>
                      {translateKey(stageLabelKey(change.stage))}
                    </Badge>
                    <Text muted size="xs">
                      {translateKey(stageHintKey(change.stage))}
                    </Text>
                  </Row>
                  <Stack gap="xs">
                    <Text size="sm">{progressLabel}</Text>
                    <Progress label={progressLabel} labelHidden value={percent} />
                  </Stack>
                  {change.pending > 0 && change.stage !== 'drafting' ? (
                    <Row>
                      <Badge tone="warning">
                        {change.pending === 1
                          ? translateKey('pendingFindingOne')
                          : translateKey('pendingFindings', { count: change.pending })}
                      </Badge>
                    </Row>
                  ) : null}
                  {change.warnings.map((warning) => (
                    <Callout key={warning} tone="warning">
                      <Text size="sm">{translateKey(warningKey(warning))}</Text>
                    </Callout>
                  ))}
                  <Stack gap="xs">
                    {phase && profile ? (
                      <CompactProfilePicker
                        overrideKey={phaseOverrideKey(change.name, phase)}
                        phase={phase}
                        saved={project.profiles.resolved[phase]}
                        models={models}
                        modelsLoading={modelsLoading}
                        modelsError={modelsError}
                        onLoadModels={onLoadModels}
                        disabled={blockedKey !== null}
                      />
                    ) : null}
                    <Row gap="xs" align="center" wrap>
                      <Button
                        variant="solid"
                        tone="accent"
                        icon={
                          change.action === 'focus_terminal' ? 'terminal' : undefined
                        }
                        disabled={disabled}
                        onPress={() => onRunAction(change)}
                      >
                        {busy
                          ? translateKey('actionWorking')
                          : translateKey(spec.labelKey)}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        icon="file-text"
                        onPress={() => onOpenChange(change.name)}
                      >
                        {translateKey('changeViewDetail')}
                      </Button>
                    </Row>
                    {blockedKey ? (
                      <Text muted size="xs">
                        {translateKey(blockedKey)}
                      </Text>
                    ) : null}
                    {issue ? (
                      <Text tone="warning" size="xs">
                        {issue}
                      </Text>
                    ) : null}
                  </Stack>
                </Stack>
              </Card>
            );
          })}
        </Stack>
      )}
    </Stack>
  );
}
