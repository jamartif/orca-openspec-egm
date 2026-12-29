import {
  Badge,
  Button,
  Callout,
  Heading,
  Row,
  Stack,
  Text,
  atom,
  read,
  set,
} from 'orca';
import type { MessageKey } from '../i18n.ts';
import type {
  ActionAvailability,
  ApprovalRecord,
  ChangeGetResponse,
  RequestFailure,
} from '../protocol.ts';
import { isNotImplemented } from './actions.tsx';
import { FailureBody } from './errors.tsx';
import { callRequest, withWorkspace } from './request.ts';
import { translateKey } from './text.tsx';

const confirmUnreviewed = atom<{ change: string; planHash: string } | null>(
  'approvalConfirmUnreviewed',
  null,
);
const busy = atom<string | null>('approvalBusy', null);
const error = atom<RequestFailure | null>('approvalError', null);

function approvalModeKey(mode: ApprovalRecord['reviewMode']): MessageKey {
  switch (mode) {
    case 'quick':
      return 'approvalModeQuick';
    case 'full':
      return 'approvalModeFull';
    case 'none':
      return 'approvalModeNone';
  }
}

export interface ApprovalSectionProps {
  detail: ChangeGetResponse;
  workspaceId: string | null;
  actions: ActionAvailability;
  onChanged: () => void;
}

export function ApprovalSection({
  detail,
  workspaceId,
  actions,
  onChanged,
}: ApprovalSectionProps) {
  const pending = read(confirmUnreviewed);
  const busyKey = read(busy);
  const problem = read(error);
  const approval = detail.approval;
  const current = approval !== null && approval.planHash === detail.planHash;
  const suspended = detail.summary.warnings.includes('approval_suspended');
  const reviewedCurrent = detail.rounds.some(
    (round) => round.planHash === detail.planHash && round.status === 'finished',
  );
  const pendingCount = detail.findings.filter((item) => item.status === 'pending').length;
  const autoBlockerCount = detail.findings.filter(
    (item) => item.status === 'accepted' && item.autoAccepted,
  ).length;
  const acceptedCount = detail.findings.filter(
    (item) => item.status === 'accepted' && !item.autoAccepted,
  ).length;
  const conditionKey: MessageKey | null =
    pendingCount > 0
      ? 'reason_pending_findings'
      : autoBlockerCount > 0
        ? 'reason_automatic_blockers'
        : acceptedCount > 0
          ? 'reason_accepted_findings'
          : null;
  const blockedKey: MessageKey | null = !actions.approve
    ? 'reason_actions_disabled'
    : isNotImplemented('plan.approve')
      ? 'reason_not_implemented'
      : conditionKey;
  const showConfirm =
    pending !== null &&
    pending.change === detail.change &&
    pending.planHash === detail.planHash;

  const approve = async (unreviewed: boolean): Promise<void> => {
    if (busyKey !== null) return;
    set(error, null);
    set(confirmUnreviewed, null);
    set(busy, unreviewed ? 'unreviewed' : 'reviewed');
    const result = await callRequest('plan.approve', {
      ...withWorkspace(workspaceId),
      change: detail.change,
      planHash: detail.planHash,
      unreviewed,
    } as never);
    set(busy, null);
    if ('error' in result) {
      set(error, result);
      return;
    }
    onChanged();
  };

  const start = (): void => {
    if (blockedKey !== null || busyKey !== null) return;
    if (!reviewedCurrent) {
      set(confirmUnreviewed, {
        change: detail.change,
        planHash: detail.planHash,
      });
      return;
    }
    void approve(false);
  };

  return (
    <Stack gap="sm">
      <Heading level={3}>{translateKey('sectionApproval')}</Heading>
      {approval === null ? (
        <Text muted size="sm">
          {translateKey('approvalNone')}
        </Text>
      ) : (
        <Stack gap="xs">
          <Row gap="xs" align="center" wrap>
            <Badge tone={current ? 'success' : 'warning'}>
              {translateKey(current ? 'approvalCurrent' : 'approvalPrevious')}
            </Badge>
            {current && suspended ? (
              <Badge tone="warning">{translateKey('approvalSuspended')}</Badge>
            ) : null}
          </Row>
          <Text size="sm">
            {translateKey('approvalCurrentAt', {
              date: approval.at.slice(0, 10),
              mode: translateKey(approvalModeKey(approval.reviewMode)),
            })}
          </Text>
          {!current ? (
            <Text size="xs" muted>
              {translateKey('approvalOutdated')}
            </Text>
          ) : null}
        </Stack>
      )}
      {!current ? (
        showConfirm ? (
          <Callout tone="warning" icon="warning">
            <Stack gap="sm">
              <Text size="sm">{translateKey('approvalUnreviewedWarning')}</Text>
              <Row gap="xs" wrap>
                <Button
                  variant="solid"
                  tone="accent"
                  size="xs"
                  disabled={busyKey !== null}
                  onPress={() => {
                    void approve(true);
                  }}
                >
                  {translateKey('approvalUnreviewedConfirm')}
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busyKey !== null}
                  onPress={() => set(confirmUnreviewed, null)}
                >
                  {translateKey('cancel')}
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : (
          <Stack gap="xs">
            {blockedKey ? (
              <Text muted size="xs">
                {translateKey(blockedKey)}
              </Text>
            ) : null}
            <Row>
              <Button
                variant="solid"
                tone="accent"
                size="sm"
                disabled={blockedKey !== null || busyKey !== null}
                onPress={start}
              >
                {busyKey !== null
                  ? translateKey('actionWorking')
                  : translateKey('actionApprove')}
              </Button>
            </Row>
          </Stack>
        )
      ) : suspended ? (
        <Text muted size="xs">
          {translateKey('warningApprovalSuspended')}
        </Text>
      ) : null}
      {problem ? <FailureBody failure={problem} /> : null}
    </Stack>
  );
}
