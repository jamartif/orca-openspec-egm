import {
  Badge,
  Box,
  Button,
  Callout,
  Heading,
  Progress,
  RadioGroup,
  Row,
  Stack,
  Text,
  atom,
  read,
  set,
  update,
} from 'orca';
import type { MessageKey } from '../i18n.ts';
import type {
  ActionAvailability,
  ChangeGetResponse,
  ModelsGetResponse,
  ProfilesState,
  RequestFailure,
  ReviewMode,
  ReviewerCli,
  ReviewerCliState,
  RoundRecord,
  RoundSummaryView,
} from '../protocol.ts';
import { isNotImplemented } from './actions.tsx';
import { FailureBody } from './errors.tsx';
import {
  CompactProfilePicker,
  clearOverrideFor,
  fromSelection,
  overrideFor,
  phaseOverrideKey,
  profileIssueText,
  setOverrideOpen,
} from './profile-options.tsx';
import { canTestReviewer, reviewerStatusLabel } from './reviewers.ts';
import { callRequest, withWorkspace } from './request.ts';
import { translateKey } from './text.tsx';

const modeByChange = atom<Record<string, ReviewMode>>('reviewModeByChange', {});
const confirmStartByChange = atom<Record<string, boolean>>('reviewConfirmStart', {});
const busy = atom<string | null>('reviewBusy', null);
const reviewError = atom<RequestFailure | null>('reviewError', null);
const checkError = atom<RequestFailure | null>('reviewCheckError', null);

function modeFor(change: string): ReviewMode {
  return read(modeByChange)[change] ?? 'quick';
}

function setModeFor(change: string, mode: ReviewMode): void {
  update(modeByChange, (current) => ({ ...current, [change]: mode }));
}

function setConfirmStart(change: string, value: boolean): void {
  update(confirmStartByChange, (current) => {
    const next = { ...current };
    if (value) next[change] = true;
    else delete next[change];
    return next;
  });
}

function reviewerStatusKey(status: string): MessageKey {
  switch (status) {
    case 'pending':
      return 'reviewReviewerPending';
    case 'running':
      return 'reviewReviewerRunning';
    case 'finished':
      return 'reviewReviewerFinished';
    case 'failed':
      return 'reviewReviewerFailed';
    default:
      return 'reviewReviewerNotRun';
  }
}

function roundStatusKey(status: string): MessageKey {
  switch (status) {
    case 'running':
      return 'reviewRoundRunning';
    case 'finished':
      return 'reviewRoundFinished';
    case 'incomplete':
      return 'reviewRoundIncomplete';
    case 'interrupted':
      return 'reviewRoundInterrupted';
    case 'cancelled':
      return 'reviewRoundCancelled';
    default:
      return 'reviewRoundFinished';
  }
}

function roundModeKey(mode: string): MessageKey {
  return mode === 'full' ? 'reviewRoundModeFull' : 'reviewRoundModeQuick';
}

const ERROR_KIND_KEYS: Record<string, MessageKey> = {
  no_session: 'reviewErrorKind_no_session',
  quota: 'reviewErrorKind_quota',
  model_unavailable: 'reviewErrorKind_model_unavailable',
  timeout: 'reviewErrorKind_timeout',
  invalid_response: 'reviewErrorKind_invalid_response',
  aborted: 'reviewErrorKind_aborted',
  other: 'reviewErrorKind_other',
};

function formatCost(cost: number): string {
  return cost > 0 && cost < 0.01 ? '< $0.01' : `$${cost.toFixed(2)}`;
}

export function formatReviewerError(error: string): string {
  const separator = error.indexOf(':');
  if (separator <= 0) return error;
  const kind = error.slice(0, separator).trim();
  const key = ERROR_KIND_KEYS[kind];
  if (!key) return error;
  const rest = error.slice(separator + 1).trim();
  return rest === '' ? translateKey(key) : `${translateKey(key)}: ${rest}`;
}

function usageText(usage: Record<string, unknown> | null): string | null {
  if (!usage) return null;
  const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : null;
  const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : null;
  const cost = typeof usage.costUsd === 'number' ? usage.costUsd : null;
  if (input === null && output === null && cost === null) return null;
  const parts: string[] = [];
  if (input !== null || output !== null) {
    parts.push(
      translateKey('reviewUsage', {
        input: input ?? 0,
        output: output ?? 0,
      }),
    );
  }
  if (cost !== null) parts.push(translateKey('reviewCost', { cost: formatCost(cost) }));
  return parts.join(' · ');
}

function isEarlierRound(round: { planHash: string }, detail: ChangeGetResponse): boolean {
  return round.planHash !== detail.planHash;
}

function dateOf(iso: string): string {
  return iso.slice(0, 10);
}

function modeLabel(mode: string): string {
  return translateKey(roundModeKey(mode));
}

function RoundDetail({
  round,
  detail,
  workspaceId,
  busyKey,
  onChanged,
}: {
  round: RoundRecord;
  detail: ChangeGetResponse;
  workspaceId: string | null;
  busyKey: string | null;
  onChanged: () => void;
}) {
  const earlier = isEarlierRound(round, detail);
  const summary = detail.rounds.find((item) => item.id === round.id);
  const clean = summary?.clean === true;
  const finished = round.reviewers.filter((reviewer) => reviewer.status === 'finished').length;
  const total = round.reviewers.length;
  const resumable =
    !earlier &&
    (round.status === 'incomplete' ||
      round.status === 'interrupted' ||
      round.status === 'cancelled');
  const running = round.status === 'running';

  const cancel = async (): Promise<void> => {
    if (busyKey !== null) return;
    set(reviewError, null);
    set(busy, `cancel:${round.id}`);
    const result = await callRequest('review.cancel', {
      ...withWorkspace(workspaceId),
      change: detail.change,
      roundId: round.id,
    } as never);
    set(busy, null);
    if ('error' in result) {
      set(reviewError, result);
      return;
    }
    onChanged();
  };

  const resume = async (): Promise<void> => {
    if (busyKey !== null) return;
    set(reviewError, null);
    set(busy, `resume:${round.id}`);
    const result = await callRequest('review.resume', {
      ...withWorkspace(workspaceId),
      change: detail.change,
      roundId: round.id,
    } as never);
    set(busy, null);
    if ('error' in result) {
      set(reviewError, result);
      return;
    }
    onChanged();
  };

  return (
    <Box border radius="md" padding="sm">
      <Stack gap="sm">
        <Row gap="xs" align="center" wrap>
          <Badge tone={running ? 'accent' : round.status === 'finished' ? 'success' : 'warning'}>
            {translateKey(roundStatusKey(round.status))}
          </Badge>
          <Badge>{modeLabel(round.mode)}</Badge>
          {round.status === 'finished' && summary ? (
            <Badge tone={clean ? 'success' : 'warning'}>
              {translateKey(clean ? 'reviewRoundClean' : 'reviewRoundNotClean')}
            </Badge>
          ) : null}
          {earlier ? (
            <Badge tone="warning">{translateKey('reviewRoundEarlier')}</Badge>
          ) : null}
          <Text muted size="xs">
            {dateOf(round.startedAt)}
          </Text>
        </Row>
        {running || total > 0 ? (
          <Stack gap="xs">
            <Text muted size="xs">
              {translateKey('reviewProgress', { finished, total })}
            </Text>
            <Progress
              label={translateKey('reviewProgress', { finished, total })}
              labelHidden
              value={total > 0 ? Math.round((100 * finished) / total) : 0}
            />
          </Stack>
        ) : null}
        <Stack gap="xs">
          {round.reviewers.map((reviewer) => {
            const usage = usageText(reviewer.usage);
            const model = reviewer.model || translateKey('profileDefaultModel');
            const effort = reviewer.effort || translateKey('profileDefaultEffort');
            return (
              <Box key={`${reviewer.stage}:${reviewer.name}`} background="muted" radius="sm" padding="xs">
                <Stack gap="xs">
                  <Row gap="xs" align="center" wrap justify="between">
                    <Text size="xs" weight="medium">
                      {reviewer.name}
                    </Text>
                    <Badge
                      tone={
                        reviewer.status === 'failed'
                          ? 'danger'
                          : reviewer.status === 'finished'
                            ? 'success'
                            : reviewer.status === 'running'
                              ? 'accent'
                              : 'neutral'
                      }
                    >
                      {translateKey(reviewerStatusKey(reviewer.status))}
                    </Badge>
                  </Row>
                  <Text muted size="xs">
                    {`${reviewer.cli} · ${model} · ${effort}`}
                  </Text>
                  {reviewer.status === 'failed' && reviewer.error ? (
                    <Text size="xs" tone="danger">
                      {formatReviewerError(reviewer.error)}
                    </Text>
                  ) : null}
                  {usage ? (
                    <Text muted size="xs">
                      {usage}
                    </Text>
                  ) : null}
                </Stack>
              </Box>
            );
          })}
        </Stack>
        {running ? (
          <Row>
            <Button
              variant="outline"
              tone="danger"
              size="xs"
              disabled={busyKey !== null}
              onPress={() => {
                void cancel();
              }}
            >
              {translateKey('reviewCancel')}
            </Button>
          </Row>
        ) : null}
        {resumable ? (
          <Row>
            <Button
              variant="solid"
              tone="accent"
              size="xs"
              disabled={busyKey !== null}
              onPress={() => {
                void resume();
              }}
            >
              {translateKey('reviewResume')}
            </Button>
          </Row>
        ) : null}
      </Stack>
    </Box>
  );
}

function RoundSummaryRow({
  round,
  busyKey,
  onResume,
}: {
  round: RoundSummaryView;
  busyKey: string | null;
  onResume: (roundId: string) => void;
}) {
  const earlier = !round.current;
  const finishedRow = round.status === 'finished';
  const resumable =
    round.current &&
    (round.status === 'incomplete' ||
      round.status === 'interrupted' ||
      round.status === 'cancelled');
  return (
    <Box border radius="sm" padding="xs">
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={round.status === 'finished' ? 'success' : 'warning'}>
            {translateKey(roundStatusKey(round.status))}
          </Badge>
          <Badge>{modeLabel(round.mode)}</Badge>
          {finishedRow ? (
            <Badge tone={round.clean ? 'success' : 'warning'}>
              {translateKey(round.clean ? 'reviewRoundClean' : 'reviewRoundNotClean')}
            </Badge>
          ) : null}
          {earlier ? (
            <Badge tone="warning">{translateKey('reviewRoundEarlier')}</Badge>
          ) : null}
        </Row>
        <Text muted size="xs">
          {`${dateOf(round.startedAt)} · ${round.reviewersFinished}/${round.reviewerCount}`}
        </Text>
        {resumable ? (
          <Row>
            <Button
              variant="solid"
              tone="accent"
              size="xs"
              disabled={busyKey !== null}
              onPress={() => onResume(round.id)}
            >
              {translateKey('reviewResume')}
            </Button>
          </Row>
        ) : null}
      </Stack>
    </Box>
  );
}

function ConvergenceBlock({ detail }: { detail: ChangeGetResponse }) {
  const { cleanRounds, roundsWithoutConvergence } = detail.convergence;
  const hasFullFinished = detail.rounds.some(
    (round) => round.mode === 'full' && round.status === 'finished',
  );
  if (!hasFullFinished && cleanRounds === 0 && roundsWithoutConvergence === 0) return null;
  return (
    <Stack gap="xs">
      <Text size="sm" weight="medium">
        {translateKey('convergenceTitle')}
      </Text>
      {cleanRounds >= 2 ? (
        <Text size="sm" tone="success">
          {translateKey('convergenceConverged', { count: cleanRounds })}
        </Text>
      ) : (
        <Text size="sm">
          {translateKey('convergenceOfTwo', { count: cleanRounds })}
        </Text>
      )}
      {roundsWithoutConvergence >= 5 ? (
        <Callout tone="warning" icon="warning">
          <Text size="sm">
            {translateKey('convergenceReconsider', { count: roundsWithoutConvergence })}
          </Text>
        </Callout>
      ) : roundsWithoutConvergence > 0 ? (
        <Text muted size="xs">
          {translateKey('convergenceRoundsWithout', { count: roundsWithoutConvergence })}
        </Text>
      ) : null}
    </Stack>
  );
}

export function ComprehensionSummary({ detail }: { detail: ChangeGetResponse }) {
  const round = detail.lastRound;
  if (!round) return null;
  const reviewer = round.reviewers.find(
    (entry) =>
      (typeof entry.whatThisProposes === 'string' && entry.whatThisProposes.trim() !== '') ||
      (typeof entry.howTheSystemWorks === 'string' && entry.howTheSystemWorks.trim() !== ''),
  );
  if (!reviewer) return null;
  const earlier = isEarlierRound(round, detail);
  return (
    <Stack gap="sm">
      <Row gap="xs" align="center" wrap>
        <Heading level={3}>{translateKey('reviewComprehensionTitle')}</Heading>
        {earlier ? <Badge tone="warning">{translateKey('reviewRoundEarlier')}</Badge> : null}
      </Row>
      {typeof reviewer.whatThisProposes === 'string' && reviewer.whatThisProposes.trim() !== '' ? (
        <Stack gap="xs">
          <Text size="sm" weight="medium">
            {translateKey('reviewWhatThisProposes')}
          </Text>
          <Text size="sm">{reviewer.whatThisProposes}</Text>
        </Stack>
      ) : null}
      {typeof reviewer.howTheSystemWorks === 'string' && reviewer.howTheSystemWorks.trim() !== '' ? (
        <Stack gap="xs">
          <Text size="sm" weight="medium">
            {translateKey('reviewHowTheSystemWorks')}
          </Text>
          <Text size="sm">{reviewer.howTheSystemWorks}</Text>
        </Stack>
      ) : null}
    </Stack>
  );
}

export interface ReviewSectionProps {
  detail: ChangeGetResponse;
  workspaceId: string | null;
  profiles: ProfilesState;
  models: ModelsGetResponse | null;
  modelsLoading: boolean;
  modelsError: RequestFailure | null;
  reviewers: Record<ReviewerCli, ReviewerCliState>;
  actions: ActionAvailability;
  onLoadModels: (refresh?: boolean) => void;
  onChanged: () => void;
}

export function ReviewSection({
  detail,
  workspaceId,
  profiles,
  models,
  modelsLoading,
  modelsError,
  reviewers,
  actions,
  onLoadModels,
  onChanged,
}: ReviewSectionProps) {
  const busyKey = read(busy);
  const error = read(reviewError);
  const checkProblem = read(checkError);
  const mode = modeFor(detail.change);
  const confirm = read(confirmStartByChange)[detail.change] === true;
  const overrideKey = phaseOverrideKey(detail.change, 'review');
  const override = overrideFor(overrideKey);
  const effective = override ? fromSelection(override) : profiles.resolved.review;
  const issue = profileIssueText('review', effective, models);
  const lastRound = detail.lastRound;
  const running = lastRound?.status === 'running';
  const resumable =
    lastRound !== null &&
    !isEarlierRound(lastRound, detail) &&
    (lastRound.status === 'incomplete' ||
      lastRound.status === 'interrupted' ||
      lastRound.status === 'cancelled');
  const missingArtifacts: string[] = [];
  if (detail.summary.stage === 'drafting') {
    const names = new Set(detail.files.map((file) => file.relativePath));
    for (const required of ['proposal.md', 'design.md', 'tasks.md']) {
      if (!names.has(required)) missingArtifacts.push(required);
    }
    if (!detail.files.some((file) => /^specs\/[^/]+\/spec\.md$/.test(file.relativePath))) {
      missingArtifacts.push('specs/**/spec.md');
    }
  }
  const planIncomplete = detail.summary.stage === 'drafting';
  const reviewDisabled =
    !actions.review ||
    isNotImplemented('review.start') ||
    issue !== null ||
    planIncomplete ||
    busyKey !== null;
  const approved = detail.approval !== null && detail.approval.planHash === detail.planHash;
  const reviewerCount = mode === 'full' ? 8 : 2;

  const doStart = async (): Promise<void> => {
    set(reviewError, null);
    setConfirmStart(detail.change, false);
    set(busy, `start:${detail.change}`);
    const result = await callRequest('review.start', {
      ...withWorkspace(workspaceId),
      change: detail.change,
      planHash: detail.planHash,
      mode,
      ...(override ? { profile: override } : {}),
    } as never);
    set(busy, null);
    if ('error' in result) {
      set(reviewError, result);
      return;
    }
    clearOverrideFor(overrideKey);
    setOverrideOpen(overrideKey, false);
    onChanged();
  };

  const requestStart = (): void => {
    if (reviewDisabled) return;
    if (approved) {
      setConfirmStart(detail.change, true);
      return;
    }
    void doStart();
  };

  const resumeSummaryRound = async (roundId: string): Promise<void> => {
    if (busyKey !== null) return;
    set(reviewError, null);
    set(busy, `resume:${roundId}`);
    const result = await callRequest('review.resume', {
      ...withWorkspace(workspaceId),
      change: detail.change,
      roundId,
    } as never);
    set(busy, null);
    if ('error' in result) {
      set(reviewError, result);
      return;
    }
    onChanged();
  };

  const testReviewer = async (cli: ReviewerCli): Promise<void> => {
    if (busyKey !== null) return;
    set(checkError, null);
    set(busy, `check:${cli}`);
    const result = await callRequest('reviewer.check', {
      ...withWorkspace(workspaceId),
      cli,
    } as never);
    set(busy, null);
    if ('error' in result) {
      set(checkError, result);
      return;
    }
    onChanged();
  };

  return (
    <Stack gap="md">
      <Heading level={3}>{translateKey('sectionReview')}</Heading>

      <Stack gap="sm">
        <Text size="sm" weight="medium">
          {translateKey('reviewReviewerChecks')}
        </Text>
        {(['claude', 'codex'] as const).map((cli) => {
          const state = reviewers[cli];
          const testable = canTestReviewer(cli, state);
          const checking = busyKey === `check:${cli}`;
          const status = reviewerStatusLabel(cli, state);
          return (
            <Row key={cli} gap="xs" align="center" wrap>
              <Text size="sm" weight="medium">
                {cli === 'claude' ? 'Claude' : 'Codex'}
              </Text>
              <Text size="xs" muted>
                {status}
              </Text>
              {testable ? (
                <Button
                  variant="outline"
                  size="xs"
                  disabled={busyKey !== null || !actions.review}
                  onPress={() => {
                    void testReviewer(cli);
                  }}
                >
                  {checking
                    ? translateKey('reviewChecking')
                    : translateKey('reviewCheckAction')}
                </Button>
              ) : null}
            </Row>
          );
        })}
        {checkProblem ? <FailureBody failure={checkProblem} /> : null}
      </Stack>

      {lastRound ? (
        <Stack gap="sm">
          <RoundDetail
            round={lastRound}
            detail={detail}
            workspaceId={workspaceId}
            busyKey={busyKey}
            onChanged={onChanged}
          />
        </Stack>
      ) : null}

      {!running && !resumable ? (
        <Stack gap="sm">
          <RadioGroup
            label={translateKey('reviewModeLabel')}
            value={mode}
            options={[
              { value: 'quick', label: translateKey('reviewModeQuick') },
              { value: 'full', label: translateKey('reviewModeFull') },
            ]}
            disabled={busyKey !== null}
            onChange={(value) => {
              setModeFor(detail.change, value === 'full' ? 'full' : 'quick');
              setConfirmStart(detail.change, false);
            }}
          />
          <Text size="sm" weight="medium">
            {translateKey(mode === 'full' ? 'reviewModeFull' : 'reviewModeQuick')}
          </Text>
          <Text muted size="xs">
            {translateKey('reviewReviewerCount', { count: reviewerCount })}
          </Text>
          <Stack gap="xs">
            <Text size="sm" weight="medium">
              {translateKey('phaseReview')}
            </Text>
            <CompactProfilePicker
              overrideKey={overrideKey}
              phase="review"
              saved={profiles.resolved.review}
              models={models}
              modelsLoading={modelsLoading}
              modelsError={modelsError}
              onLoadModels={onLoadModels}
              disabled={busyKey !== null}
            />
            {issue ? (
              <Text size="xs" tone="warning">
                {issue}
              </Text>
            ) : null}
          </Stack>
          {planIncomplete ? (
            <Callout tone="warning" icon="warning">
              <Stack gap="xs">
                <Text size="sm">{translateKey('reason_plan_incomplete')}</Text>
                {missingArtifacts.length > 0 ? (
                  <Text size="xs" muted>
                    {missingArtifacts.join(', ')}
                  </Text>
                ) : null}
              </Stack>
            </Callout>
          ) : null}
          {!actions.review ? (
            <Text size="xs" muted>
              {translateKey('reason_actions_disabled')}
            </Text>
          ) : null}
          {confirm ? (
            <Callout tone="warning" icon="warning">
              <Stack gap="sm">
                <Text size="sm">{translateKey('reviewApproveWarning')}</Text>
                <Row gap="xs" wrap>
                  <Button
                    variant="solid"
                    tone="accent"
                    size="xs"
                    disabled={busyKey !== null}
                    onPress={() => {
                      void doStart();
                    }}
                  >
                    {translateKey('reviewStartAnyway')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={busyKey !== null}
                    onPress={() => setConfirmStart(detail.change, false)}
                  >
                    {translateKey('cancel')}
                  </Button>
                </Row>
              </Stack>
            </Callout>
          ) : (
            <Row>
              <Button
                variant="solid"
                tone="accent"
                size="sm"
                disabled={reviewDisabled}
                onPress={requestStart}
              >
                {busyKey === `start:${detail.change}`
                  ? translateKey('reviewStarting')
                  : translateKey('reviewStart')}
              </Button>
            </Row>
          )}
        </Stack>
      ) : null}

      {error ? <FailureBody failure={error} /> : null}

      {(() => {
        const earlierRounds = detail.rounds.filter(
          (round) => !lastRound || round.id !== lastRound.id,
        );
        if (detail.rounds.length === 0) {
          return (
            <Text muted size="xs">
              {translateKey('reviewNoRounds')}
            </Text>
          );
        }
        if (earlierRounds.length === 0) return null;
        return (
          <Stack gap="sm">
            <Text size="sm" weight="medium">
              {translateKey('reviewPreviousRounds')}
            </Text>
            {earlierRounds.map((round) => (
              <RoundSummaryRow
                key={round.id}
                round={round}
                busyKey={busyKey}
                onResume={(roundId) => {
                  void resumeSummaryRound(roundId);
                }}
              />
            ))}
          </Stack>
        );
      })()}

      <ConvergenceBlock detail={detail} />
    </Stack>
  );
}
