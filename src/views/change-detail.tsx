import {
  Badge,
  Box,
  Button,
  Callout,
  EmptyState,
  Heading,
  Progress,
  Row,
  Stack,
  Text,
} from 'orca';
import type { PlanDiff } from '../core/plan.ts';
import type {
  ActionAvailability,
  ChangeArchiveResponse,
  ChangeGetResponse,
  ModelsGetResponse,
  ProfilesState,
  RequestFailure,
  ReviewerCli,
  ReviewerCliState,
} from '../protocol.ts';
import { isNotImplemented } from './actions.tsx';
import { ApprovalSection } from './approval-slot.tsx';
import { ChangeArchiveSection } from './archive.tsx';
import { ChangeDriftSection } from './drift.tsx';
import { FailureBody } from './errors.tsx';
import { FindingsSection } from './findings-slot.tsx';
import { phaseLabelKey } from './profile-options.tsx';
import { ComprehensionSummary, ReviewSection } from './review-slot.tsx';
import { stageHintKey, stageLabelKey, stageTone, warningKey } from './stages.tsx';
import { translateKey } from './text.tsx';
import { ErrorState, LoadingState } from './states.tsx';

function diffEntries(diff: PlanDiff): { path: string; kind: 'added' | 'removed' | 'changed' }[] {
  const entries: { path: string; kind: 'added' | 'removed' | 'changed' }[] = [];
  for (const path of diff.added) entries.push({ path, kind: 'added' });
  for (const path of diff.removed) entries.push({ path, kind: 'removed' });
  for (const path of diff.changed) entries.push({ path, kind: 'changed' });
  return entries;
}

function DiffBlock({ label, diff }: { label: string; diff: PlanDiff }) {
  const entries = diffEntries(diff);
  if (entries.length === 0) return null;
  return (
    <Stack gap="xs">
      <Text size="sm" weight="medium">
        {label}
      </Text>
      {entries.map((entry) => (
        <Row key={`${entry.kind}:${entry.path}`} gap="xs" align="center" wrap>
          <Badge
            tone={
              entry.kind === 'added'
                ? 'success'
                : entry.kind === 'removed'
                  ? 'danger'
                  : 'warning'
            }
          >
            {translateKey(
              entry.kind === 'added'
                ? 'changeAdded'
                : entry.kind === 'removed'
                  ? 'changeRemoved'
                  : 'changeChanged',
            )}
          </Badge>
          <Text size="sm">{entry.path}</Text>
        </Row>
      ))}
    </Stack>
  );
}

function epochDate(value: number): string {
  try {
    return new Date(value).toISOString().slice(0, 10);
  } catch {
    return '—';
  }
}

export interface ChangeDetailViewProps {
  name: string;
  detail: ChangeGetResponse | null;
  loading: boolean;
  error: RequestFailure | null;
  fileError: RequestFailure | null;
  workspaceId: string | null;
  profiles: ProfilesState;
  models: ModelsGetResponse | null;
  modelsLoading: boolean;
  modelsError: RequestFailure | null;
  existingNames: readonly string[];
  reviewers: Record<ReviewerCli, ReviewerCliState>;
  actions: ActionAvailability;
  onBack: () => void;
  onRetry: () => void;
  onOpenFile: (path: string) => void;
  onLoadModels: (refresh?: boolean) => void;
  onChanged: () => void;
  onArchived: (change: string, response: ChangeArchiveResponse) => void;
}

export function ChangeDetailView({
  name,
  detail,
  loading,
  error,
  fileError,
  workspaceId,
  profiles,
  models,
  modelsLoading,
  modelsError,
  existingNames,
  reviewers,
  actions,
  onBack,
  onRetry,
  onOpenFile,
  onLoadModels,
  onChanged,
  onArchived,
}: ChangeDetailViewProps) {
  const notFound = error?.error.reason === 'change_not_found';
  const sinceApproval = detail?.changedFiles.sinceApproval ?? null;
  const sinceLastRound = detail?.changedFiles.sinceLastRound ?? null;
  const hasChanges =
    (sinceApproval !== null && diffEntries(sinceApproval).length > 0) ||
    (sinceLastRound !== null && diffEntries(sinceLastRound).length > 0);

  return (
    <Stack gap="md">
      <Row gap="xs" align="center" wrap>
        <Button variant="ghost" size="xs" icon="collapse" onPress={onBack}>
          {translateKey('backToChanges')}
        </Button>
      </Row>
      <Heading level={2}>{name}</Heading>
      {detail === null && loading ? (
        <LoadingState label={translateKey('loadingChange')} />
      ) : detail === null && notFound ? (
        <EmptyState icon="file-text" title={translateKey('changeNotFound')} />
      ) : detail === null && error ? (
        <ErrorState failure={error} onRetry={onRetry} />
      ) : detail === null ? (
        <LoadingState label={translateKey('loadingChange')} />
      ) : (
        <Stack gap="md">
          {loading ? (
            <Row gap="xs" align="center">
              <Text muted size="xs">
                {translateKey('loadingChange')}
              </Text>
            </Row>
          ) : null}
          {error ? (
            <Callout tone="danger" icon="warning">
              <FailureBody failure={error} />
            </Callout>
          ) : null}
          {fileError ? (
            <Callout tone="danger" icon="warning">
              <FailureBody failure={fileError} />
            </Callout>
          ) : null}
          <Stack gap="sm">
            <Heading level={3}>{translateKey('sectionSummary')}</Heading>
            <Row gap="xs" align="center" wrap>
              <Badge tone={stageTone(detail.summary.stage)}>
                {translateKey(stageLabelKey(detail.summary.stage))}
              </Badge>
              <Text muted size="xs">
                {translateKey(stageHintKey(detail.summary.stage))}
              </Text>
            </Row>
            <Stack gap="xs">
              <Text size="sm">
                {translateKey('taskProgress', {
                  completed: detail.summary.progress.completed,
                  total: detail.summary.progress.total,
                })}
              </Text>
              <Progress
                label={translateKey('taskProgress', {
                  completed: detail.summary.progress.completed,
                  total: detail.summary.progress.total,
                })}
                labelHidden
                value={
                  detail.summary.progress.total > 0
                    ? Math.round(
                        (100 * detail.summary.progress.completed) /
                          detail.summary.progress.total,
                      )
                    : 0
                }
              />
            </Stack>
            {detail.summary.pending > 0 ? (
              <Row>
                <Badge tone="warning">
                  {detail.summary.pending === 1
                    ? translateKey('pendingFindingOne')
                    : translateKey('pendingFindings', {
                        count: detail.summary.pending,
                      })}
                </Badge>
              </Row>
            ) : null}
            {detail.summary.registryDamaged ? (
              <Callout tone="warning">
                <Text size="sm">{translateKey('warningRegistryDamaged')}</Text>
              </Callout>
            ) : null}
            {detail.summary.warnings.map((warning) => (
              <Callout key={warning} tone="warning">
                <Text size="sm">{translateKey(warningKey(warning))}</Text>
              </Callout>
            ))}
          </Stack>

          {detail.failures.length > 0 ? (
            <Stack gap="sm">
              <Heading level={3}>{translateKey('sectionFailures')}</Heading>
              {detail.failures.map((failure, index) => (
                <Callout key={`${failure.phase}:${failure.terminalId}:${index}`} tone="danger" icon="warning">
                  <Text size="sm">
                    {translateKey('jobFailureLine', {
                      phase: translateKey(phaseLabelKey(failure.phase)),
                      outcome: failure.outcome,
                      date: epochDate(failure.at),
                    })}
                  </Text>
                </Callout>
              ))}
            </Stack>
          ) : null}

          <Stack gap="sm">
            <Heading level={3}>{translateKey('sectionPlanFiles')}</Heading>
            {detail.files.length === 0 ? (
              <Text muted size="sm">
                {translateKey('noPlanFiles')}
              </Text>
            ) : (
              <Stack gap="xs">
                {detail.files.map((file) => (
                  <Box key={file.path} border radius="sm" padding="sm">
                    <Row gap="xs" align="center" justify="between" wrap>
                      <Text size="sm" weight="medium">
                        {file.relativePath}
                      </Text>
                      <Button
                        variant="outline"
                        size="xs"
                        icon="file"
                        onPress={() => onOpenFile(file.path)}
                      >
                        {translateKey('planFileOpen')}
                      </Button>
                    </Row>
                  </Box>
                ))}
              </Stack>
            )}
          </Stack>

          <Stack gap="sm">
            <Heading level={3}>{translateKey('sectionChanged')}</Heading>
            {!hasChanges ? (
              <Text muted size="sm">
                {translateKey('noChangedFiles')}
              </Text>
            ) : (
              <Stack gap="sm">
                {sinceApproval ? (
                  <DiffBlock
                    label={translateKey('sinceApproval')}
                    diff={sinceApproval}
                  />
                ) : null}
                {sinceLastRound ? (
                  <DiffBlock
                    label={translateKey('sinceLastRound')}
                    diff={sinceLastRound}
                  />
                ) : null}
              </Stack>
            )}
          </Stack>

          <ReviewSection
            detail={detail}
            workspaceId={workspaceId}
            profiles={profiles}
            models={models}
            modelsLoading={modelsLoading}
            modelsError={modelsError}
            reviewers={reviewers}
            actions={actions}
            onLoadModels={onLoadModels}
            onChanged={onChanged}
          />
          <ComprehensionSummary detail={detail} />
          <FindingsSection
            detail={detail}
            workspaceId={workspaceId}
            actions={actions}
            onOpenFile={onOpenFile}
            onChanged={onChanged}
          />
          <ApprovalSection
            detail={detail}
            workspaceId={workspaceId}
            actions={actions}
            onChanged={onChanged}
          />
          <ChangeDriftSection
            detail={detail}
            workspaceId={workspaceId}
            existingNames={existingNames}
            profiles={profiles}
            models={models}
            modelsLoading={modelsLoading}
            modelsError={modelsError}
            actions={actions}
            onLoadModels={onLoadModels}
            onChanged={onChanged}
          />
          <ChangeArchiveSection
            detail={detail}
            workspaceId={workspaceId}
            archiveAllowed={actions.archive && !isNotImplemented('change.archive')}
            onArchived={onArchived}
          />
          <Stack gap="sm">
            <Heading level={3}>{translateKey('sectionJobs')}</Heading>
            {detail.jobs.length === 0 ? (
              <Text muted size="sm">
                {translateKey('jobsNone')}
              </Text>
            ) : (
              <Stack gap="xs">
                {detail.jobs.map((job, index) => (
                  <Text key={`${job.phase}:${job.at}:${index}`} size="sm">
                    {translateKey('jobLine', {
                      phase: translateKey(phaseLabelKey(job.phase)),
                      agent: job.agent,
                      model: `${job.model || translateKey('profileDefaultModel')}${
                        job.effort ? ` · ${job.effort}` : ''
                      }`,
                      date: job.at.slice(0, 10),
                    })}
                  </Text>
                ))}
              </Stack>
            )}
          </Stack>
        </Stack>
      )}
    </Stack>
  );
}
