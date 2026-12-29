import {
  Badge,
  Box,
  Button,
  Callout,
  Heading,
  Input,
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
  CurrentFinding,
  DecisionInputKind,
  FindingView,
  RequestFailure,
  Severity,
} from '../protocol.ts';
import { isNotImplemented } from './actions.tsx';
import { FailureBody } from './errors.tsx';
import { callRequest, withWorkspace } from './request.ts';
import { translateKey } from './text.tsx';

const reasons = atom<Record<string, string>>('findingReasons', {});
const dismissOpen = atom<Record<string, boolean>>('findingDismissOpen', {});
const reasonErrors = atom<Record<string, string>>('findingReasonErrors', {});
const confirmDecision = atom<{
  change: string;
  planHash: string;
  key: string;
  decision: DecisionInputKind | null;
  reason?: string;
} | null>('findingConfirmDecision', null);
const busy = atom<string | null>('findingBusy', null);
const error = atom<RequestFailure | null>('findingError', null);
const fixError = atom<RequestFailure | null>('findingFixError', null);

function itemId(change: string, key: string): string {
  return `${change}\u0000${key}`;
}

function severityKey(severity: Severity): MessageKey {
  switch (severity) {
    case 'blocker':
      return 'severityBlocker';
    case 'major':
      return 'severityMajor';
    case 'nit':
      return 'severityNit';
  }
}

function severityTone(severity: Severity): 'danger' | 'warning' | 'neutral' {
  return severity === 'blocker' ? 'danger' : severity === 'major' ? 'warning' : 'neutral';
}

function reasonRequired(finding: CurrentFinding): boolean {
  if (finding.finding.source === 'check') return false;
  return finding.finding.severity === 'blocker' || finding.finding.severity === 'major';
}

function FindingCard({
  detail,
  item,
  workspaceId,
  actions,
  onOpenFile,
  onChanged,
}: {
  detail: ChangeGetResponse;
  item: FindingView;
  workspaceId: string | null;
  actions: ActionAvailability;
  onOpenFile: (path: string) => void;
  onChanged: () => void;
}) {
  const finding = item.finding;
  const id = itemId(detail.change, finding.key);
  const reasonValue = read(reasons)[id] ?? '';
  const open = read(dismissOpen)[id] === true;
  const fieldError = read(reasonErrors)[id] ?? null;
  const busyKey = read(busy);
  const approved = detail.approval !== null && detail.approval.planHash === detail.planHash;
  const pending = item.status === 'pending' || item.status === 'unverified';
  const canDismiss = item.dismissable && pending;
  const canAccept = pending && finding.source !== 'check' ? true : pending && item.dismissable;
  const filePath = (() => {
    if (finding.file === '') return null;
    const known = detail.files.find((file) => file.relativePath === finding.file);
    if (known) return known.path;
    if (finding.file.startsWith('openspec/')) return finding.file;
    return `openspec/changes/${detail.change}/${finding.file}`;
  })();

  const send = async (
    decision: DecisionInputKind | null,
    reason: string | undefined,
  ): Promise<void> => {
    set(error, null);
    set(busy, `decide:${finding.key}`);
    const result = await callRequest('finding.decide', {
      ...withWorkspace(workspaceId),
      change: detail.change,
      planHash: detail.planHash,
      key: finding.key,
      decision,
      ...(decision === 'dismissed' ? { reason: reason ?? '' } : {}),
    } as never);
    set(busy, null);
    if ('error' in result) {
      set(error, result);
      return;
    }
    update(reasons, (current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    update(dismissOpen, (current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    update(reasonErrors, (current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    set(confirmDecision, null);
    onChanged();
  };

  const ask = (
    decision: DecisionInputKind | null,
    reason: string | undefined,
  ): void => {
    if (!actions.decide || busyKey !== null) return;
    if (approved) {
      set(confirmDecision, {
        change: detail.change,
        planHash: detail.planHash,
        key: finding.key,
        decision,
        ...(reason !== undefined ? { reason } : {}),
      });
      return;
    }
    void send(decision, reason);
  };

  const accept = (): void => ask('accepted', undefined);

  const dismiss = (value?: string): void => {
    if (!open) {
      update(dismissOpen, (current) => ({ ...current, [id]: true }));
      return;
    }
    const trimmed = (value ?? reasonValue).trim();
    if (reasonRequired(item) && trimmed === '') {
      update(reasonErrors, (current) => ({
        ...current,
        [id]: translateKey('reason_decision_reason_required'),
      }));
      return;
    }
    update(reasonErrors, (current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    ask('dismissed', trimmed);
  };

  const undo = (): void => ask(null, undefined);

  const controlsDisabled = !actions.decide || busyKey !== null;

  return (
    <Box border radius="sm" padding="sm">
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={severityTone(finding.severity)}>
            {translateKey(severityKey(finding.severity))}
          </Badge>
          {finding.source === 'check' ? (
            <Badge>{translateKey('findingsAutomatic')}</Badge>
          ) : null}
          {!finding.verified ? (
            <Badge tone="warning">{translateKey('findingsNotVerified')}</Badge>
          ) : null}
          {item.autoAccepted ? (
            <Badge tone="danger">{translateKey('findingsAutoAccepted')}</Badge>
          ) : null}
        </Row>
        {filePath ? (
          <Row>
            <Button
              variant="ghost"
              size="xs"
              icon="file"
              onPress={() => onOpenFile(filePath)}
            >
              {finding.file}
            </Button>
          </Row>
        ) : null}
        {finding.quote !== '' ? (
          <Stack gap="xs">
            <Text muted size="xs">
              {translateKey('findingsQuote')}
            </Text>
            <Text size="sm">{finding.quote}</Text>
          </Stack>
        ) : null}
        <Stack gap="sm">
          {finding.reports.map((report, index) => (
            <Stack key={`${report.reviewer}:${index}`} gap="xs">
              <Text muted size="xs">
                {finding.source === 'check'
                  ? translateKey('findingsAutomatic')
                  : translateKey('findingsBy', { reviewer: report.reviewer })}
              </Text>
              {report.problem !== '' ? <Text size="sm">{report.problem}</Text> : null}
              {report.suggestion !== '' ? (
                <Stack gap="xs">
                  <Text muted size="xs">
                    {translateKey('findingsSuggestion')}
                  </Text>
                  <Text size="sm">{report.suggestion}</Text>
                </Stack>
              ) : null}
            </Stack>
          ))}
        </Stack>
        {item.previousDecision &&
        item.previousDecision.decision === 'dismissed' &&
        item.previousDecision.reason.trim() !== '' ? (
          <Text muted size="xs">
            {translateKey('findingsPreviousReason', {
              reason: item.previousDecision.reason,
            })}
          </Text>
        ) : null}
        {item.decision && item.decision.decision === 'dismissed' && item.decision.reason.trim() !== '' ? (
          <Text muted size="xs">
            {translateKey('findingsDismissReason', { reason: item.decision.reason })}
          </Text>
        ) : null}
        {pending ? (
          <Stack gap="xs">
            <Row gap="xs" wrap>
              {canAccept ? (
                <Button
                  variant="outline"
                  tone="accent"
                  size="xs"
                  disabled={controlsDisabled}
                  onPress={accept}
                >
                  {translateKey('findingsAccept')}
                </Button>
              ) : null}
              {canDismiss ? (
                <Button
                  variant="outline"
                  tone="danger"
                  size="xs"
                  disabled={controlsDisabled}
                  onPress={dismiss}
                >
                  {translateKey('findingsDismiss')}
                </Button>
              ) : null}
            </Row>
            {open && canDismiss ? (
              <Stack gap="xs">
                <Input
                  label={translateKey('findingsReasonLabel')}
                  placeholder={translateKey('findingsReasonPlaceholder')}
                  value={reasonValue}
                  invalid={fieldError !== null}
                  disabled={controlsDisabled}
                  onChange={(value) => {
                    update(reasons, (current) => ({ ...current, [id]: value }));
                    update(reasonErrors, (current) => {
                      const next = { ...current };
                      delete next[id];
                      return next;
                    });
                  }}
                  onSubmit={(value) => dismiss(value)}
                />
                {fieldError ? (
                  <Text size="xs" tone="danger">
                    {fieldError}
                  </Text>
                ) : null}
              </Stack>
            ) : null}
          </Stack>
        ) : null}
        {item.decision && (item.status === 'accepted' || item.status === 'dismissed') ? (
          <Row>
            <Button
              variant="ghost"
              size="xs"
              disabled={controlsDisabled}
              onPress={undo}
            >
              {translateKey('findingsUndo')}
            </Button>
          </Row>
        ) : null}
      </Stack>
    </Box>
  );
}

export interface FindingsSectionProps {
  detail: ChangeGetResponse;
  workspaceId: string | null;
  actions: ActionAvailability;
  onOpenFile: (path: string) => void;
  onChanged: () => void;
}

export function FindingsSection({
  detail,
  workspaceId,
  actions,
  onOpenFile,
  onChanged,
}: FindingsSectionProps) {
  const errorValue = read(error);
  const fixProblem = read(fixError);
  const busyKey = read(busy);
  const pendingConfirm = read(confirmDecision);
  const confirmHere =
    pendingConfirm !== null &&
    pendingConfirm.change === detail.change &&
    pendingConfirm.planHash === detail.planHash;

  const groups: { status: CurrentFinding['status']; key: MessageKey }[] = [
    { status: 'pending', key: 'findingsGroupPending' },
    { status: 'accepted', key: 'findingsGroupAccepted' },
    { status: 'dismissed', key: 'findingsGroupDismissed' },
    { status: 'unverified', key: 'findingsGroupUnverified' },
  ];

  const confirmSend = async (): Promise<void> => {
    if (!pendingConfirm) return;
    const decision = pendingConfirm.decision;
    set(confirmDecision, null);
    set(error, null);
    set(busy, `decide:${pendingConfirm.key}`);
    const result = await callRequest('finding.decide', {
      ...withWorkspace(workspaceId),
      change: detail.change,
      planHash: pendingConfirm.planHash,
      key: pendingConfirm.key,
      decision,
      ...(decision === 'dismissed' ? { reason: pendingConfirm.reason ?? '' } : {}),
    } as never);
    set(busy, null);
    if ('error' in result) {
      set(error, result);
      return;
    }
    const id = itemId(detail.change, pendingConfirm.key);
    update(reasons, (current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    update(dismissOpen, (current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    update(reasonErrors, (current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    onChanged();
  };

  const runFix = async (): Promise<void> => {
    if (busyKey !== null) return;
    set(fixError, null);
    set(busy, 'fix');
    const result = await callRequest('change.fix', {
      ...withWorkspace(workspaceId),
      change: detail.change,
      planHash: detail.planHash,
    } as never);
    if ('error' in result) {
      set(busy, null);
      set(fixError, result);
      return;
    }
    const focus = await callRequest('terminal.focus', {
      ...withWorkspace(workspaceId),
      terminalId: result.terminalId,
    } as never);
    set(busy, null);
    if ('error' in focus) {
      set(fixError, focus);
      return;
    }
    onChanged();
  };

  const focusTerminal = async (terminalId: string): Promise<void> => {
    set(fixError, null);
    const focus = await callRequest('terminal.focus', {
      ...withWorkspace(workspaceId),
      terminalId,
    } as never);
    if ('error' in focus) set(fixError, focus);
  };

  const fixBlockedKey: MessageKey | null = !actions.fix
    ? 'reason_actions_disabled'
    : isNotImplemented('change.fix')
      ? 'reason_not_implemented'
      : null;

  return (
    <Stack gap="sm">
      <Heading level={3}>{translateKey('sectionFindings')}</Heading>
      {errorValue ? <FailureBody failure={errorValue} /> : null}
      {confirmHere && pendingConfirm ? (
        <Callout tone="warning" icon="warning">
          <Stack gap="sm">
            <Text size="sm">{translateKey('findingsApprovedWarning')}</Text>
            <Row gap="xs" wrap>
              <Button
                variant="solid"
                tone="danger"
                size="xs"
                disabled={busyKey !== null}
                onPress={() => {
                  void confirmSend();
                }}
              >
                {translateKey('findingsConfirmDecision')}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={busyKey !== null}
                onPress={() => set(confirmDecision, null)}
              >
                {translateKey('cancel')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
      {detail.findings.length === 0 ? (
        <Text muted size="sm">
          {translateKey('findingsNone')}
        </Text>
      ) : (
        <Stack gap="md">
          {groups.map((group) => {
            const items = detail.findings.filter((item) => item.status === group.status);
            if (items.length === 0) return null;
            return (
              <Stack key={group.status} gap="sm">
                <Text size="sm" weight="medium">
                  {`${translateKey(group.key)} (${items.length})`}
                </Text>
                {items.map((item) => (
                  <FindingCard
                    key={item.finding.key}
                    detail={detail}
                    item={item}
                    workspaceId={workspaceId}
                    actions={actions}
                    onOpenFile={onOpenFile}
                    onChanged={onChanged}
                  />
                ))}
              </Stack>
            );
          })}
        </Stack>
      )}
      <Stack gap="xs">
        <Text size="sm" weight="medium">
          {translateKey('actionFix')}
        </Text>
        <Text muted size="xs">
          {translateKey(
            detail.reusesDrafter ? 'fixReusesDrafter' : 'fixOpensNew',
          )}
        </Text>
        {fixBlockedKey ? (
          <Text muted size="xs">
            {translateKey(fixBlockedKey)}
          </Text>
        ) : null}
        {fixProblem ? (
          <Callout tone="danger" icon="warning">
            <Stack gap="xs">
              <FailureBody failure={fixProblem} />
              {fixProblem.error.terminalId ? (
                <Row>
                  <Button
                    variant="outline"
                    size="xs"
                    icon="terminal"
                    onPress={() => {
                      if (fixProblem.error.terminalId) {
                        void focusTerminal(fixProblem.error.terminalId);
                      }
                    }}
                  >
                    {translateKey('actionFocusTerminal')}
                  </Button>
                </Row>
              ) : null}
            </Stack>
          </Callout>
        ) : null}
        <Row>
          <Button
            variant="outline"
            tone="accent"
            size="sm"
            disabled={fixBlockedKey !== null || busyKey !== null}
            onPress={() => {
              void runFix();
            }}
          >
            {busyKey === 'fix'
              ? translateKey('actionWorking')
              : translateKey('actionFix')}
          </Button>
        </Row>
      </Stack>
    </Stack>
  );
}
