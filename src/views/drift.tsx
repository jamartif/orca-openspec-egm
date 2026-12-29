import {
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  Heading,
  Input,
  Row,
  Stack,
  Text,
  Textarea,
  atom,
  read,
  set,
  update,
} from 'orca';
import type { MessageKey } from '../i18n.ts';
import {
  validateChangeName,
} from './new-change.tsx';
import type { NameProblem } from './new-change.tsx';
import type {
  ActionAvailability,
  CapabilitySummary,
  ChangeGetResponse,
  DriftAction,
  DriftCapabilityView,
  DriftDifference,
  DriftDifferenceRef,
  DriftKind,
  DriftPriority,
  DriftSummary,
  ModelsGetResponse,
  ProfilesState,
  RequestFailure,
} from '../protocol.ts';
import { isNotImplemented } from './actions.tsx';
import { isRequestFailure } from '../protocol.ts';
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
import { callRequest, withWorkspace } from './request.ts';
import { formatReviewerError } from './review-slot.tsx';
import { translateKey } from './text.tsx';

interface DriftEntry {
  signature: string;
  loading: boolean;
  record: DriftCapabilityView | null;
  error: RequestFailure | null;
}

const capabilityEntries = atom<Record<string, DriftEntry>>('driftCapabilityEntries', {});
const selectedCapabilities = atom<string[]>('driftSelectedCapabilities', []);
const selectedDifferences = atom<DriftDifferenceRef[]>('driftSelectedDifferences', []);
const driftBusy = atom<string | null>('driftBusy', null);
const driftError = atom<RequestFailure | null>('driftError', null);
const driftFileProblem = atom<{ path: string; failure: RequestFailure } | null>(
  'driftFileProblem',
  null,
);
const createName = atom('driftCreateName', '');
const createDescription = atom('driftCreateDescription', '');
const createSubmitted = atom(false);
const createError = atom<RequestFailure | null>(null);
const createBusy = atom(false);

export function resetDriftData(): void {
  set(capabilityEntries, {});
  set(selectedCapabilities, []);
  set(selectedDifferences, []);
  set(driftBusy, null);
  set(driftError, null);
  set(driftFileProblem, null);
  set(createName, '');
  set(createDescription, '');
  set(createSubmitted, false);
  set(createError, null);
  set(createBusy, false);
}

function summarySignature(summary: DriftSummary): string {
  return JSON.stringify([summary.status, summary.at, summary.differenceCount, summary.outdated]);
}

export async function prefetchCapabilityDrift(
  workspaceId: string | null,
  capabilities: readonly CapabilitySummary[],
): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const capability of capabilities) {
    if (capability.comparison === null) continue;
    const summary = capability.comparison;
    const signature = summarySignature(summary);
    const existing = read(capabilityEntries)[capability.name];
    if (existing && existing.signature === signature && (existing.loading || existing.record !== null || existing.error !== null)) {
      continue;
    }
    update(capabilityEntries, (current) => ({
      ...current,
      [capability.name]: {
        signature,
        loading: true,
        record: existing && existing.signature === signature ? existing.record : null,
        error: null,
      },
    }));
    tasks.push(
      (async () => {
        const result = await callRequest('drift.get', {
          ...withWorkspace(workspaceId),
          capability: capability.name,
        } as never);
        update(capabilityEntries, (current) => {
          const previous = current[capability.name];
          if (!previous || previous.signature !== signature) return current;
          if (isRequestFailure(result)) {
            return {
              ...current,
              [capability.name]: {
                signature,
                loading: false,
                record: previous.record,
                error: result,
              },
            };
          }
          const record =
            result !== null &&
            typeof result === 'object' &&
            'status' in result
              ? (result as unknown as DriftCapabilityView)
              : null;
          return {
            ...current,
            [capability.name]: {
              signature,
              loading: false,
              record,
              error: null,
            },
          };
        });
      })(),
    );
  }
  await Promise.all(tasks);
}

function differenceKey(ref: DriftDifferenceRef): string {
  return JSON.stringify([
    ref.change ?? '',
    ref.capability,
    ref.at,
    ref.index,
  ]);
}

function isDifferenceSelected(ref: DriftDifferenceRef): boolean {
  const key = differenceKey(ref);
  return read(selectedDifferences).some((item) => differenceKey(item) === key);
}

function toggleDifference(ref: DriftDifferenceRef): void {
  update(selectedDifferences, (current) => {
    const key = differenceKey(ref);
    if (current.some((item) => differenceKey(item) === key)) {
      return current.filter((item) => differenceKey(item) !== key);
    }
    const next: DriftDifferenceRef = {
      ...(ref.change !== undefined ? { change: ref.change } : {}),
      capability: ref.capability,
      at: ref.at,
      index: ref.index,
    };
    return [...current, next];
  });
}

function toggleCapability(name: string): void {
  update(selectedCapabilities, (current) =>
    current.includes(name) ? current.filter((item) => item !== name) : [...current, name],
  );
}

function kindLabel(kind: DriftKind): string {
  return translateKey(kind === 'missing' ? 'driftKindMissing' : 'driftKindDeviation');
}

function priorityLabel(priority: DriftPriority): string {
  switch (priority) {
    case 'high':
      return translateKey('driftPriorityHigh');
    case 'medium':
      return translateKey('driftPriorityMedium');
    case 'low':
      return translateKey('driftPriorityLow');
  }
}

function priorityTone(priority: DriftPriority): 'danger' | 'warning' | 'neutral' {
  return priority === 'high' ? 'danger' : priority === 'medium' ? 'warning' : 'neutral';
}

function actionLabel(action: DriftAction): string {
  return translateKey(action === 'code' ? 'driftActionCode' : 'driftActionSpec');
}

function statusLabel(status: string, count: number): string {
  switch (status) {
    case 'running':
      return translateKey('driftRunning');
    case 'match':
      return translateKey('driftMatch');
    case 'differences':
      return count === 1
        ? translateKey('driftDifferencesOne')
        : translateKey('driftDifferencesMany', { count });
    case 'failed':
      return translateKey('driftFailed');
    default:
      return translateKey('driftFailed');
  }
}

function statusTone(status: string): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'running':
      return 'accent';
    case 'match':
      return 'success';
    case 'differences':
      return 'warning';
    case 'failed':
      return 'danger';
    default:
      return 'neutral';
  }
}

function openFile(path: string, workspaceId: string | null): void {
  void (async () => {
    const result = await callRequest('file.open', {
      ...withWorkspace(workspaceId),
      path,
    } as never);
    if ('error' in result) set(driftFileProblem, { path, failure: result });
    else set(driftFileProblem, null);
  })();
}

function DifferenceCard({
  difference,
  refValue,
  workspaceId,
}: {
  difference: DriftDifference;
  refValue: DriftDifferenceRef;
  workspaceId: string | null;
}) {
  const selected = isDifferenceSelected(refValue);
  const fileProblem = read(driftFileProblem);
  const notVerified = difference.kind === 'deviation' && !difference.verified;
  return (
    <Box border radius="sm" padding="sm">
      <Stack gap="xs">
        <Checkbox
          label={translateKey('driftSelectDifference', {
            requirement: difference.requirement,
          })}
          checked={selected}
          onChange={() => toggleDifference(refValue)}
        />
        <Row gap="xs" align="center" wrap>
          <Badge tone={difference.kind === 'deviation' ? 'warning' : 'danger'}>
            {kindLabel(difference.kind)}
          </Badge>
          <Badge tone={priorityTone(difference.priority)}>
            {priorityLabel(difference.priority)}
          </Badge>
          {notVerified ? <Badge tone="warning">{translateKey('driftNotVerified')}</Badge> : null}
        </Row>
        <Text size="sm" weight="medium">
          {difference.requirement}
        </Text>
        <Stack gap="xs">
          <Text muted size="xs">
            {translateKey('driftSpecSays')}
          </Text>
          <Text size="sm">{difference.specSays}</Text>
        </Stack>
        <Stack gap="xs">
          <Text muted size="xs">
            {translateKey('driftCodeDoes')}
          </Text>
          <Text size="sm">{difference.codeDoes}</Text>
        </Stack>
        {difference.file !== '' ? (
          <Stack gap="xs">
            <Text muted size="xs">
              {translateKey('driftFile')}
            </Text>
            <Row>
              <Button
                variant="ghost"
                size="xs"
                icon="file"
                onPress={() => openFile(difference.file, workspaceId)}
              >
                {difference.file}
              </Button>
            </Row>
            {fileProblem && fileProblem.path === difference.file ? (
              <FailureBody failure={fileProblem.failure} />
            ) : null}
          </Stack>
        ) : null}
        {difference.quote !== '' ? (
          <Stack gap="xs">
            <Text muted size="xs">
              {translateKey('driftQuote')}
            </Text>
            <Text size="sm">{difference.quote}</Text>
          </Stack>
        ) : null}
        <Stack gap="xs">
          <Text muted size="xs">
            {translateKey('driftSuggestedAction')}
          </Text>
          <Text size="sm">{actionLabel(difference.action)}</Text>
        </Stack>
      </Stack>
    </Box>
  );
}

export function DifferenceList({
  differences,
  capability,
  change,
  at,
  workspaceId,
}: {
  differences: readonly DriftDifference[];
  capability: string;
  change?: string;
  at: string;
  workspaceId: string | null;
}) {
  return (
    <Stack gap="sm">
      {differences.map((difference, index) => {
        const refValue: DriftDifferenceRef = {
          ...(change !== undefined ? { change } : {}),
          capability,
          at,
          index,
        };
        return (
          <DifferenceCard
            key={`${index}:${difference.requirement}`}
            difference={difference}
            refValue={refValue}
            workspaceId={workspaceId}
          />
        );
      })}
    </Stack>
  );
}

function DriftResultSummary({
  status,
  at,
  cli,
  model,
  effort,
  outdated,
  head,
  error,
  count,
}: {
  status: string;
  at: string;
  cli: string;
  model: string;
  effort: string;
  outdated: boolean;
  head: string | null;
  error: string | null;
  count: number;
}) {
  const modelName = model || translateKey('profileDefaultModel');
  const effortName = effort || translateKey('profileDefaultEffort');
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center" wrap>
        <Badge tone={statusTone(status)}>{statusLabel(status, count)}</Badge>
        {outdated ? <Badge tone="warning">{translateKey('driftOutdated')}</Badge> : null}
      </Row>
      {status !== 'running' ? (
        <Text muted size="xs">
          {translateKey('driftDateCommit', {
            date: at.slice(0, 10),
            head: head ? head.slice(0, 7) : '—',
          })}
        </Text>
      ) : null}
      <Text muted size="xs">
        {translateKey('driftCheckedWith', {
          cli,
          model: modelName,
          effort: effortName,
        })}
      </Text>
      {status === 'failed' && error ? (
        <Text size="xs" tone="danger">
          {formatReviewerError(error)}
        </Text>
      ) : null}
    </Stack>
  );
}

function CapabilityDriftBody({
  capability,
  workspaceId,
}: {
  capability: CapabilitySummary;
  workspaceId: string | null;
}) {
  const entries = read(capabilityEntries);
  const summary = capability.comparison;
  if (summary === null) {
    return (
      <Row gap="xs" align="center" wrap>
        <Badge>{translateKey('capabilityNoDrift')}</Badge>
      </Row>
    );
  }
  const entry = entries[capability.name];
  const fresh = entry && entry.signature === summarySignature(summary);
  const record = fresh ? entry.record : null;
  const status = summary.status;
  const count = record ? record.differences.length : summary.differenceCount;
  const at = record?.at ?? summary.at;
  const cli = record?.cli ?? summary.cli;
  const model = record?.model ?? summary.model;
  const effort = record?.effort ?? summary.effort;
  const outdated = summary.outdated || record?.outdated === true;
  const head = record?.head ?? null;
  const error = record?.error ?? null;
  const differences = record?.differences ?? [];
  return (
    <Stack gap="sm">
      <DriftResultSummary
        status={status}
        at={at}
        cli={cli}
        model={model}
        effort={effort}
        outdated={outdated}
        head={head}
        error={error}
        count={count}
      />
      {status === 'running' && !record ? (
        <Text muted size="xs">
          {translateKey('driftRunningDetail')}
        </Text>
      ) : null}
      {status === 'differences' && differences.length > 0 ? (
        <DifferenceList
          differences={differences}
          capability={capability.name}
          at={at}
          workspaceId={workspaceId}
        />
      ) : null}
    </Stack>
  );
}

export interface SpecsViewProps {
  capabilities: readonly CapabilitySummary[];
  workspaceId: string | null;
  existingNames: readonly string[];
  profiles: ProfilesState;
  models: ModelsGetResponse | null;
  modelsLoading: boolean;
  modelsError: RequestFailure | null;
  actions: ActionAvailability;
  onLoadModels: (refresh?: boolean) => void;
  onChanged: () => void;
}

const NAME_KEYS: Record<NameProblem, MessageKey> = {
  required: 'nameErrorRequired',
  format: 'nameErrorFormat',
  reserved: 'nameErrorReserved',
  repeated: 'nameErrorRepeated',
};

export function CreateFromDifferences({
  workspaceId,
  existingNames,
  onCreated,
}: {
  workspaceId: string | null;
  existingNames: readonly string[];
  onCreated: () => void;
}) {
  const selected = read(selectedDifferences);
  const name = read(createName);
  const description = read(createDescription);
  const submitted = read(createSubmitted);
  const problem = read(createError);
  const creating = read(createBusy);
  if (selected.length === 0) return null;
  const nameProblem =
    name !== '' || submitted ? validateChangeName(name, existingNames) : null;
  const descriptionProblem =
    submitted && description.trim() === ''
      ? translateKey('descriptionErrorRequired')
      : undefined;
  const blockedKey = isNotImplemented('change.create')
    ? 'reason_not_implemented'
    : null;

  const submit = async (): Promise<void> => {
    set(createSubmitted, true);
    if (validateChangeName(name, existingNames) !== null) return;
    if (description.trim() === '') return;
    if (creating || blockedKey !== null) return;
    set(createBusy, true);
    set(createError, null);
    const refs = selected.map((ref) => ({
      ...(ref.change !== undefined ? { change: ref.change } : {}),
      capability: ref.capability,
      at: ref.at,
      index: ref.index,
    }));
    const result = await callRequest('change.create', {
      ...withWorkspace(workspaceId),
      name: name.trim(),
      description: description.trim(),
      differences: refs,
    } as never);
    if ('error' in result) {
      set(createBusy, false);
      set(createError, result);
      return;
    }
    const focus = await callRequest('terminal.focus', {
      ...withWorkspace(workspaceId),
      terminalId: result.terminalId,
    } as never);
    set(createBusy, false);
    if ('error' in focus) {
      set(createError, focus);
    }
    set(selectedDifferences, []);
    set(createName, '');
    set(createDescription, '');
    set(createSubmitted, false);
    onCreated();
  };

  return (
    <Box border radius="md" padding="sm">
      <Stack gap="sm">
        <Heading level={3}>{translateKey('driftCreateTitle')}</Heading>
        <Text muted size="xs">
          {translateKey('driftSelectedCount', { count: selected.length })}
        </Text>
        <Row>
          <Button
            variant="ghost"
            size="xs"
            onPress={() => {
              set(selectedDifferences, []);
              set(createName, '');
              set(createDescription, '');
              set(createSubmitted, false);
              set(createError, null);
            }}
          >
            {translateKey('driftSelectedClear')}
          </Button>
        </Row>
        {problem ? <FailureBody failure={problem} /> : null}
        <Input
          label={translateKey('driftCreateNameLabel')}
          placeholder={translateKey('fieldNamePlaceholder')}
          value={name}
          invalid={nameProblem !== null}
          disabled={creating}
          onChange={(value) => set(createName, value)}
        />
        {nameProblem ? (
          <Text size="xs" tone="danger">
            {translateKey(NAME_KEYS[nameProblem])}
          </Text>
        ) : null}
        <Textarea
          label={translateKey('driftCreateDescriptionLabel')}
          rows={3}
          placeholder={translateKey('driftCreateDescriptionPlaceholder')}
          value={description}
          invalid={descriptionProblem !== undefined}
          disabled={creating}
          onChange={(value) => set(createDescription, value)}
        />
        {descriptionProblem ? (
          <Text size="xs" tone="danger">
            {descriptionProblem}
          </Text>
        ) : null}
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
            disabled={creating || blockedKey !== null}
            onPress={() => {
              void submit();
            }}
          >
            {creating
              ? translateKey('formCreating')
              : translateKey('driftCreateSubmit')}
          </Button>
        </Row>
      </Stack>
    </Box>
  );
}

export function SpecsView({
  capabilities,
  workspaceId,
  existingNames,
  profiles,
  models,
  modelsLoading,
  modelsError,
  actions,
  onLoadModels,
  onChanged,
}: SpecsViewProps) {
  const selected = read(selectedCapabilities);
  const busyKey = read(driftBusy);
  const problem = read(driftError);
  const override = overrideFor('drift:specs');
  const effective = override ? fromSelection(override) : profiles.resolved.drift;
  const issue = profileIssueText('drift', effective, models);
  const availableSelected = capabilities
    .map((capability) => capability.name)
    .filter((name) => selected.includes(name));
  const count = availableSelected.length;
  const blockedKey: MessageKey | null = !actions.drift
    ? 'reason_actions_disabled'
    : isNotImplemented('drift.start')
      ? 'reason_not_implemented'
      : null;
  const disabled =
    count === 0 || issue !== null || blockedKey !== null || busyKey !== null;

  const start = async (): Promise<void> => {
    if (disabled) return;
    set(driftError, null);
    set(driftBusy, 'start');
    const result = await callRequest('drift.start', {
      ...withWorkspace(workspaceId),
      capabilities: availableSelected,
      ...(override ? { profile: override } : {}),
    } as never);
    set(driftBusy, null);
    if ('error' in result) {
      set(driftError, result);
      return;
    }
    clearOverrideFor('drift:specs');
    setOverrideOpen('drift:specs', false);
    onChanged();
  };

  return (
    <Stack gap="md">
      <Heading level={2}>{translateKey('tabSpecs')}</Heading>
      {capabilities.length === 0 ? (
        <Callout>
          <Text size="sm">{translateKey('specsEmptyTitle')}</Text>
          <Text muted size="sm">
            {translateKey('specsEmptyBody')}
          </Text>
        </Callout>
      ) : (
        <>
          <Stack gap="sm">
            <Text muted size="sm">
              {translateKey('driftSelectHint')}
            </Text>
            <Stack gap="xs">
              <Text size="sm" weight="medium">
                {translateKey('phaseDrift')}
              </Text>
              <CompactProfilePicker
                overrideKey="drift:specs"
                phase="drift"
                saved={profiles.resolved.drift}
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
            <Text size="sm">
              {count === 1
                ? translateKey('driftReviewerCountOne')
                : translateKey('driftReviewerCount', { count })}
            </Text>
            {blockedKey ? (
              <Text muted size="xs">
                {translateKey(blockedKey)}
              </Text>
            ) : null}
            {problem ? <FailureBody failure={problem} /> : null}
            <Row>
              <Button
                variant="solid"
                tone="accent"
                size="sm"
                disabled={disabled}
                onPress={() => {
                  void start();
                }}
              >
                {busyKey === 'start'
                  ? translateKey('driftComparing')
                  : translateKey('driftCompare')}
              </Button>
            </Row>
          </Stack>
          <Stack gap="md">
            {capabilities.map((capability) => (
              <Box key={capability.name} border radius="md" padding="sm">
                <Stack gap="sm">
                  <Checkbox
                    label={capability.name}
                    checked={selected.includes(capability.name)}
                    onChange={() => toggleCapability(capability.name)}
                  />
                  <CapabilityDriftBody
                    capability={capability}
                    workspaceId={workspaceId}
                  />
                </Stack>
              </Box>
            ))}
          </Stack>
          <CreateFromDifferences
            workspaceId={workspaceId}
            existingNames={existingNames}
            onCreated={onChanged}
          />
        </>
      )}
    </Stack>
  );
}

export interface ChangeDriftSectionProps {
  detail: ChangeGetResponse;
  workspaceId: string | null;
  existingNames: readonly string[];
  profiles: ProfilesState;
  models: ModelsGetResponse | null;
  modelsLoading: boolean;
  modelsError: RequestFailure | null;
  actions: ActionAvailability;
  onLoadModels: (refresh?: boolean) => void;
  onChanged: () => void;
}

export function ChangeDriftSection({
  detail,
  workspaceId,
  existingNames,
  profiles,
  models,
  modelsLoading,
  modelsError,
  actions,
  onLoadModels,
  onChanged,
}: ChangeDriftSectionProps) {
  const busyKey = read(driftBusy);
  const problem = read(driftError);
  const overrideKey = phaseOverrideKey(detail.change, 'drift');
  const override = overrideFor(overrideKey);
  const effective = override ? fromSelection(override) : profiles.resolved.drift;
  const issue = profileIssueText('drift', effective, models);
  const blockedKey: MessageKey | null = !actions.drift
    ? 'reason_actions_disabled'
    : isNotImplemented('drift.start')
      ? 'reason_not_implemented'
      : null;
  const drift = detail.drift;
  const entries = drift ? Object.entries(drift.capabilities).sort(([a], [b]) => a.localeCompare(b)) : [];
  const recommended =
    detail.summary.stage === 'ready_to_archive' &&
    (drift === null ||
      drift.outdated ||
      entries.length === 0 ||
      entries.some(
        ([, record]) =>
          record.outdated || (record.status !== 'match' && record.status !== 'differences'),
      ));
  const disabled = issue !== null || blockedKey !== null || busyKey !== null;

  const start = async (): Promise<void> => {
    if (disabled) return;
    set(driftError, null);
    set(driftBusy, `change:${detail.change}`);
    const result = await callRequest('drift.start', {
      ...withWorkspace(workspaceId),
      change: detail.change,
      ...(override ? { profile: override } : {}),
    } as never);
    set(driftBusy, null);
    if ('error' in result) {
      set(driftError, result);
      return;
    }
    clearOverrideFor(overrideKey);
    setOverrideOpen(overrideKey, false);
    onChanged();
  };

  return (
    <Stack gap="sm">
      <Heading level={3}>{translateKey('driftCompare')}</Heading>
      {recommended ? (
        <Callout icon="info">
          <Text size="sm">{translateKey('driftRecommended')}</Text>
        </Callout>
      ) : null}
      <Stack gap="xs">
        <Text size="sm" weight="medium">
          {translateKey('phaseDrift')}
        </Text>
        <CompactProfilePicker
          overrideKey={overrideKey}
          phase="drift"
          saved={profiles.resolved.drift}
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
      {blockedKey ? (
        <Text muted size="xs">
          {translateKey(blockedKey)}
        </Text>
      ) : null}
      {problem ? <FailureBody failure={problem} /> : null}
      <Row>
        <Button
          variant="solid"
          tone="accent"
          size="sm"
          disabled={disabled}
          onPress={() => {
            void start();
          }}
        >
          {busyKey === `change:${detail.change}`
            ? translateKey('driftComparing')
            : translateKey('driftCompare')}
        </Button>
      </Row>
      {drift === null ? (
        <Text muted size="sm">
          {translateKey('driftNoComparison')}
        </Text>
      ) : (
        <Stack gap="sm">
          {drift.outdated ? (
            <Row>
              <Badge tone="warning">{translateKey('driftOutdated')}</Badge>
            </Row>
          ) : null}
          {entries.map(([capability, record]) => {
            const differences = record.differences ?? [];
            const count = differences.length;
            return (
              <Box key={capability} border radius="sm" padding="sm">
                <Stack gap="sm">
                  <Text size="sm" weight="medium">
                    {capability}
                  </Text>
                  <DriftResultSummary
                    status={record.status}
                    at={record.at}
                    cli={record.cli}
                    model={record.model}
                    effort={record.effort}
                    outdated={record.outdated || drift.outdated}
                    head={record.head}
                    error={record.error}
                    count={count}
                  />
                  {record.status === 'differences' && differences.length > 0 ? (
                    <DifferenceList
                      differences={differences}
                      capability={capability}
                      change={detail.change}
                      at={record.at}
                      workspaceId={workspaceId}
                    />
                  ) : null}
                </Stack>
              </Box>
            );
          })}
        </Stack>
      )}
      <CreateFromDifferences
        workspaceId={workspaceId}
        existingNames={existingNames}
        onCreated={onChanged}
      />
    </Stack>
  );
}
