import {
  Badge,
  Box,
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
import type {
  ArchiveTotals,
  ChangeArchiveResponse,
  ChangeFileView,
  ChangeGetResponse,
  RequestFailure,
} from '../protocol.ts';
import { FailureBody } from './errors.tsx';
import { callRequest, withWorkspace } from './request.ts';
import { translateKey } from './text.tsx';

export function specsFromFiles(files: readonly ChangeFileView[]): string[] {
  const specs = new Set<string>();
  for (const file of files) {
    const match = /^specs\/([^/]+)\/spec\.md$/.exec(file.relativePath);
    if (match && match[1]) specs.add(match[1]);
  }
  return [...specs].sort();
}

export function ArchiveConfirmation({
  change,
  specs,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  change: string;
  specs: readonly string[];
  busy: boolean;
  error: RequestFailure | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Callout tone="warning" icon="warning">
      <Stack gap="sm">
        <Text size="sm" weight="medium">
          {translateKey('archiveConfirmTitle', { change })}
        </Text>
        <Text size="sm">
          {specs.length > 0
            ? translateKey('archiveConfirmSpecs', { specs: specs.join(', ') })
            : translateKey('archiveConfirmNoSpecs')}
        </Text>
        <Text size="sm">{translateKey('archiveConfirmRegistry')}</Text>
        {error ? <FailureBody failure={error} /> : null}
        <Row gap="xs" wrap>
          <Button
            variant="solid"
            tone="danger"
            size="xs"
            disabled={busy}
            onPress={onConfirm}
          >
            {busy ? translateKey('archiveArchiving') : translateKey('archiveConfirmAction')}
          </Button>
          <Button variant="ghost" size="xs" disabled={busy} onPress={onCancel}>
            {translateKey('cancel')}
          </Button>
        </Row>
      </Stack>
    </Callout>
  );
}

function totalCount(totals: ArchiveTotals, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = totals[key];
    if (typeof value === 'number') return value;
  }
  return null;
}

export function ArchiveResultView({
  change,
  response,
}: {
  change: string;
  response: ChangeArchiveResponse;
}) {
  const totals = response.totals;
  const showTotals = totals !== null && !response.archivedWithoutBreakdown;
  return (
    <Callout tone="success" icon="check">
      <Stack gap="xs">
        <Text size="sm" weight="medium">
          {translateKey('archiveResultTitle', { change })}
        </Text>
        {showTotals && totals !== null ? (
          <Stack gap="xs">
            <Text size="sm">
              {translateKey('archiveTotalsAdded', {
                count: totalCount(totals, ['added']) ?? 0,
              })}
            </Text>
            <Text size="sm">
              {translateKey('archiveTotalsModified', {
                count: totalCount(totals, ['modified']) ?? 0,
              })}
            </Text>
            <Text size="sm">
              {translateKey('archiveTotalsRemoved', {
                count: totalCount(totals, ['removed', 'deleted']) ?? 0,
              })}
            </Text>
            <Text size="sm">
              {translateKey('archiveTotalsRenamed', {
                count: totalCount(totals, ['renamed']) ?? 0,
              })}
            </Text>
          </Stack>
        ) : (
          <Text size="sm">{translateKey('archiveNoBreakdown')}</Text>
        )}
      </Stack>
    </Callout>
  );
}

const detailConfirm = atom<{ change: string; planHash: string; specs: string[] } | null>(
  'detailArchiveConfirm',
  null,
);
const detailBusy = atom(false);
const detailError = atom<RequestFailure | null>(null);

export interface ChangeArchiveSectionProps {
  detail: ChangeGetResponse;
  workspaceId: string | null;
  archiveAllowed: boolean;
  onArchived: (change: string, response: ChangeArchiveResponse) => void;
}

export function ChangeArchiveSection({
  detail,
  workspaceId,
  archiveAllowed,
  onArchived,
}: ChangeArchiveSectionProps) {
  const confirm = read(detailConfirm);
  const busy = read(detailBusy);
  const error = read(detailError);
  const pendingTasks = Math.max(
    0,
    detail.summary.progress.total - detail.summary.progress.completed,
  );
  const approvalCurrent =
    detail.approval !== null && detail.approval.planHash === detail.planHash;
  const ready = detail.summary.stage === 'ready_to_archive' && approvalCurrent && archiveAllowed;
  const autoBlockers = detail.findings.some(
    (item) => item.status === 'accepted' && item.autoAccepted,
  );
  const blocked =
    pendingTasks > 0
      ? translateKey('reason_tasks_pending')
      : !approvalCurrent
        ? translateKey('reason_approval_missing')
        : autoBlockers
          ? translateKey('reason_automatic_blockers')
          : !archiveAllowed
            ? translateKey('reason_actions_disabled')
            : !ready
              ? translateKey('reason_actions_disabled')
              : null;

  const startConfirm = (): void => {
    set(detailError, null);
    set(detailConfirm, {
      change: detail.change,
      planHash: detail.planHash,
      specs: specsFromFiles(detail.files),
    });
  };

  const confirmArchive = async (): Promise<void> => {
    if (!confirm || busy) return;
    set(detailBusy, true);
    set(detailError, null);
    const result = await callRequest('change.archive', {
      ...withWorkspace(workspaceId, {}),
      change: confirm.change,
      planHash: confirm.planHash,
    } as never);
    set(detailBusy, false);
    if ('error' in result) {
      set(detailError, result);
      return;
    }
    set(detailConfirm, null);
    onArchived(confirm.change, result);
  };

  return (
    <Stack gap="sm">
      <Heading level={3}>{translateKey('archiveTitle')}</Heading>
      {confirm && confirm.change === detail.change ? (
        <ArchiveConfirmation
          change={confirm.change}
          specs={confirm.specs}
          busy={busy}
          error={error}
          onConfirm={() => {
            void confirmArchive();
          }}
          onCancel={() => {
            set(detailConfirm, null);
            set(detailError, null);
          }}
        />
      ) : (
        <Stack gap="xs">
          {blocked && !ready ? (
            <Row gap="xs" align="center" wrap>
              <Badge tone="warning">{blocked}</Badge>
            </Row>
          ) : null}
          {pendingTasks > 0 ? (
            <Text muted size="xs">
              {translateKey('archiveTasksPending', { count: pendingTasks })}
            </Text>
          ) : null}
          <Row>
            <Button
              variant="solid"
              tone="accent"
              size="sm"
              disabled={!ready || busy}
              onPress={startConfirm}
            >
              {translateKey('actionArchive')}
            </Button>
          </Row>
        </Stack>
      )}
    </Stack>
  );
}
