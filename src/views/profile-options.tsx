import {
  atom,
  Badge,
  Button,
  Callout,
  Input,
  read,
  Row,
  Select,
  Spinner,
  Stack,
  Text,
  update,
} from 'orca';
import type { MessageKey } from '../i18n.ts';
import {
  CLAUDE_MODEL_ALIASES,
  isAgentAllowed,
  isClaudeAlias,
  supportsEfforts,
  validateProfile,
} from '../core/profiles.ts';
import type { Catalogue, Profile, StoredProfile } from '../core/profiles.ts';
import type {
  ModelsGetResponse,
  ProfilePhase,
  ProfileSelection,
  RequestFailure,
} from '../protocol.ts';
import { FailureBody } from './errors.tsx';
import { translateKey } from './text.tsx';

export const MODEL_CUSTOM = '__custom__';
const SELECT_DEFAULT = '__default__';

const overrides = atom<Record<string, ProfileSelection>>({});
const overrideOpen = atom<Record<string, boolean>>({});

/** One choice per change and phase: a model picked to fix must not be used to review. */
export function phaseOverrideKey(change: string, phase: ProfilePhase): string {
  return `${change}:${phase}`;
}

export function overrideFor(key: string): ProfileSelection | null {
  return read(overrides)[key] ?? null;
}

export function setOverrideFor(key: string, selection: ProfileSelection | null): void {
  update(overrides, (current) => {
    const next = { ...current };
    if (selection === null) delete next[key];
    else next[key] = selection;
    return next;
  });
}

export function clearOverrideFor(key: string): void {
  setOverrideFor(key, null);
}

export function clearAllOverrides(): void {
  update(overrides, () => ({}));
  update(overrideOpen, () => ({}));
}

export function isOverrideOpen(key: string): boolean {
  return read(overrideOpen)[key] === true;
}

export function setOverrideOpen(key: string, open: boolean): void {
  update(overrideOpen, (current) => ({ ...current, [key]: open }));
}

export function phaseLabelKey(phase: ProfilePhase): MessageKey {
  switch (phase) {
    case 'draft':
      return 'phaseDraft';
    case 'fix':
      return 'phaseFix';
    case 'review':
      return 'phaseReview';
    case 'implement':
      return 'phaseImplement';
    case 'drift':
      return 'phaseDrift';
  }
}

export function fromSelection(selection: ProfileSelection): StoredProfile {
  const profile: StoredProfile = {
    agent: selection.agent,
    model: selection.model ?? '',
    effort: selection.effort ?? '',
  };
  if (selection.custom === true) profile.custom = true;
  return profile;
}

export function toSelection(profile: StoredProfile | Profile): ProfileSelection {
  const selection: ProfileSelection = {
    agent: profile.agent,
    model: profile.model,
    effort: profile.effort,
  };
  if ('custom' in profile && profile.custom === true) selection.custom = true;
  return selection;
}

export function catalogueOf(models: ModelsGetResponse | null): Catalogue {
  if (!models || models.status !== 'available') {
    return { installed: null, models: {} };
  }
  const modelsByAgent: Record<string, { status: 'available'; agent: string; models: { id: string; label: string; isDefault: boolean; efforts: string[]; effortsKnown: boolean }[] } | { status: 'unavailable' }> = {};
  for (const agent of models.agents) {
    modelsByAgent[agent.id] =
      agent.models.status === 'available'
        ? {
            status: 'available',
            agent: agent.id,
            models: agent.models.models.map((model) => ({
              id: model.id,
              label: model.label,
              isDefault: model.isDefault,
              efforts: model.efforts,
              effortsKnown: model.effortsKnown,
            })),
          }
        : { status: 'unavailable' };
  }
  return {
    installed: models.agents.map((agent) => agent.id),
    models: modelsByAgent,
    admittedReviewers: models.admittedReviewers,
  };
}

export function profileIssueText(
  phase: ProfilePhase,
  profile: StoredProfile,
  models: ModelsGetResponse | null,
): string | null {
  if (!models || models.status !== 'available') return null;
  const validation = validateProfile(phase, profile, catalogueOf(models));
  if (validation.ok) return null;
  switch (validation.reason) {
    case 'agent_not_allowed':
      return translateKey('reason_agent_not_allowed');
    case 'agent_not_installed':
      return translateKey('reason_agent_not_installed');
    case 'model_unavailable':
      return translateKey('reason_model_unavailable');
    case 'effort_unavailable':
      return translateKey('reason_effort_unavailable');
  }
}

export function profileSummary(
  profile: StoredProfile | Profile | ProfileSelection,
  models: ModelsGetResponse | null,
): string {
  const agentEntry = models?.agents.find((agent) => agent.id === profile.agent);
  const agentName = agentEntry?.name ?? profile.agent;
  const model = profile.model ?? '';
  const modelName =
    model === ''
      ? translateKey('profileDefaultModel')
      : (agentEntry?.models.models.find((entry) => entry.id === model)?.label ?? model);
  const effort = profile.effort ?? '';
  const effortName =
    effort === '' ? translateKey('profileDefaultEffort') : effort;
  return `${agentName || profile.agent} · ${modelName} · ${effortName}`;
}

function agentOptions(
  phase: ProfilePhase,
  models: ModelsGetResponse | null,
): { value: string; label: string }[] {
  if (!models) return [];
  const admitted = models.admittedReviewers;
  return models.agents
    .filter((agent) => isAgentAllowed(phase, agent.id, admitted))
    .map((agent) => ({ value: agent.id, label: agent.name }));
}

function modelOptions(
  agentId: string,
  models: ModelsGetResponse | null,
): {
  available: boolean;
  options: {
    id: string;
    label: string;
    isDefault: boolean;
    efforts: string[];
    effortsKnown: boolean;
  }[];
} {
  const entry = models?.agents.find((agent) => agent.id === agentId);
  if (!entry || entry.models.status !== 'available') {
    return { available: false, options: [] };
  }
  return {
    available: true,
    options: entry.models.models.map((model) => ({
      id: model.id,
      label: model.label,
      isDefault: model.isDefault,
      efforts: model.efforts,
      effortsKnown: model.effortsKnown,
    })),
  };
}

export interface CustomModelControl {
  value: string;
  open: boolean;
  onOpen: (open: boolean) => void;
  onChange: (value: string) => void;
  onCommit: (value?: string) => void;
  error?: string | null;
  saving?: boolean;
  disabled?: boolean;
  saveLabel?: string;
}

export interface ProfileControlsProps {
  phase: ProfilePhase;
  profile: StoredProfile;
  models: ModelsGetResponse | null;
  onChange: (next: ProfileSelection) => void;
  disabled?: boolean;
  customModel?: CustomModelControl;
}

export function ProfileControls({
  phase,
  profile,
  models,
  onChange,
  disabled,
  customModel,
}: ProfileControlsProps) {
  const allowedAgents = agentOptions(phase, models);
  const agentMissing = !allowedAgents.some((option) => option.value === profile.agent);
  const missingOption =
    agentMissing && profile.agent !== ''
      ? [
          {
            value: profile.agent,
            label: translateKey('profileAgentMissingOption', {
              agent: profile.agent,
            }),
            disabled: true,
          },
        ]
      : [];
  const agentSelectOptions = [...missingOption, ...allowedAgents];
  const reviewerPhase = phase === 'review' || phase === 'drift';
  const modelInfo = modelOptions(profile.agent, models);

  const foundModel = modelInfo.options.find((model) => model.id === profile.model);
  const isAlias =
    profile.agent === 'claude' && profile.model !== '' && isClaudeAlias(profile.model);
  const custom = profile.custom === true || (customModel !== undefined && customModel.open);
  const retired =
    modelInfo.available &&
    !custom &&
    profile.model !== '' &&
    !foundModel &&
    !isAlias;

  const base = toSelection(profile);

  const handleAgent = (agent: string): void => {
    onChange({ agent, model: '', effort: '' });
  };

  const handleModelSelect = (value: string): void => {
    if (value === MODEL_CUSTOM) {
      if (customModel) {
        customModel.onOpen(true);
        return;
      }
      onChange({ agent: profile.agent, model: '', effort: '', custom: true });
      return;
    }
    if (customModel) customModel.onOpen(false);
    onChange({
      agent: profile.agent,
      model: value === SELECT_DEFAULT ? '' : value,
      effort: '',
    });
  };

  const handleCustomModel = (value: string): void => {
    const next: ProfileSelection = {
      agent: profile.agent,
      model: value,
      effort: '',
      custom: true,
    };
    onChange(next);
  };

  return (
    <Stack gap="xs">
      {agentSelectOptions.length > 0 ? (
        <Select
          label={translateKey('fieldAgent')}
          labelHidden
          value={profile.agent}
          placeholder={translateKey('chooseAgent')}
          options={agentSelectOptions}
          disabled={disabled || models === null}
          onChange={handleAgent}
        />
      ) : (
        <Callout tone="warning">
          <Text size="sm">
            {translateKey(
              reviewerPhase
                ? 'profileNoReviewer'
                : models === null
                  ? 'profileNoModels'
                  : 'modelsNoAgents',
            )}
          </Text>
        </Callout>
      )}
      {agentMissing && profile.agent !== '' ? (
        <Callout tone="warning">
          <Text size="sm">
            {translateKey('profileAgentMissing', { agent: profile.agent || '—' })}
          </Text>
        </Callout>
      ) : null}
      {modelInfo.available ? (
        <Stack gap="xs">
          <Select
            label={translateKey('fieldModel')}
            labelHidden
            value={
              custom
                ? MODEL_CUSTOM
                : profile.model === ''
                  ? SELECT_DEFAULT
                  : profile.model
            }
            options={[
              { value: SELECT_DEFAULT, label: translateKey('modelDefault') },
              ...(profile.agent === 'claude'
                ? CLAUDE_MODEL_ALIASES.filter(
                    (alias) => !modelInfo.options.some((model) => model.id === alias),
                  ).map((alias) => ({ value: alias, label: alias }))
                : []),
              ...modelInfo.options.map((model) => ({
                value: model.id,
                label: model.label,
              })),
              ...(retired
                ? [
                    {
                      value: profile.model,
                      label: translateKey('profileRetiredOption', { model: profile.model }),
                      disabled: true,
                    },
                  ]
                : []),
              { value: MODEL_CUSTOM, label: translateKey('modelCustom') },
            ]}
            disabled={disabled}
            onChange={handleModelSelect}
          />
          {retired ? (
            <Callout tone="warning">
              <Text size="sm">
                {translateKey('profileRetired', { model: profile.model })}
              </Text>
            </Callout>
          ) : null}
          {custom ? (
            <Stack gap="xs">
              <Input
                label={translateKey('modelCustomLabel')}
                labelHidden
                placeholder={translateKey('modelCustomPlaceholder')}
                {...(customModel
                  ? {
                      value: customModel.value,
                      disabled: customModel.disabled === true,
                      onChange: customModel.onChange,
                      onSubmit: (value: string) => customModel.onCommit(value),
                    }
                  : {
                      defaultValue: profile.model,
                      disabled,
                      onChange: handleCustomModel,
                    })}
              />
              <Badge>{translateKey('profileCustomBadge')}</Badge>
              {customModel ? (
                <Stack gap="xs">
                  {customModel.error ? (
                    <Text tone="danger" size="xs">
                      {customModel.error}
                    </Text>
                  ) : null}
                  <Row>
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={customModel.saving === true || customModel.disabled === true}
                      onPress={() => customModel.onCommit()}
                    >
                      {customModel.saveLabel ?? translateKey('modelCustomSave')}
                    </Button>
                  </Row>
                </Stack>
              ) : null}
            </Stack>
          ) : null}
        </Stack>
      ) : (
        <Stack gap="xs">
          {customModel ? (
            <Input
              label={translateKey('modelCustomLabel')}
              labelHidden
              placeholder={translateKey('modelCustomPlaceholder')}
              value={customModel.value}
              disabled={customModel.disabled === true}
              onChange={customModel.onChange}
              onSubmit={(value) => customModel.onCommit(value)}
            />
          ) : (
            <Input
              label={translateKey('modelCustomLabel')}
              labelHidden
              placeholder={translateKey('modelCustomPlaceholder')}
              defaultValue={profile.model}
              disabled={disabled}
              onChange={(value) =>
                onChange({ ...base, model: value, custom: value !== '' ? true : undefined })
              }
            />
          )}
          {customModel ? (
            <Stack gap="xs">
              {customModel.error ? (
                <Text tone="danger" size="xs">
                  {customModel.error}
                </Text>
              ) : null}
              <Row>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={customModel.saving === true || customModel.disabled === true}
                  onPress={() => customModel.onCommit()}
                >
                  {customModel.saveLabel ?? translateKey('modelCustomSave')}
                </Button>
              </Row>
            </Stack>
          ) : null}
          <Text muted size="xs">
            {translateKey('profileNoModels')}
          </Text>
        </Stack>
      )}
      {foundModel && supportsEfforts(foundModel) ? (
        <Select
          label={translateKey('fieldEffort')}
          labelHidden
          value={
            foundModel.efforts.includes(profile.effort)
              ? profile.effort
              : SELECT_DEFAULT
          }
          options={[
            { value: SELECT_DEFAULT, label: translateKey('effortDefault') },
            ...foundModel.efforts.map((effort) => ({ value: effort, label: effort })),
          ]}
          disabled={disabled}
          onChange={(value) =>
            onChange({
              ...base,
              effort: value === SELECT_DEFAULT ? '' : value,
            })
          }
        />
      ) : null}
      {foundModel &&
      supportsEfforts(foundModel) &&
      profile.effort !== '' &&
      !foundModel.efforts.includes(profile.effort) ? (
        <Callout tone="warning">
          <Text size="sm">{translateKey('profileEffortInvalid')}</Text>
        </Callout>
      ) : null}
    </Stack>
  );
}

export interface CompactProfilePickerProps {
  overrideKey: string;
  phase: ProfilePhase;
  saved: StoredProfile;
  models: ModelsGetResponse | null;
  modelsLoading: boolean;
  modelsError: RequestFailure | null;
  onLoadModels: (refresh?: boolean) => void;
  disabled?: boolean;
}

export function CompactProfilePicker({
  overrideKey,
  phase,
  saved,
  models,
  modelsLoading,
  modelsError,
  onLoadModels,
  disabled,
}: CompactProfilePickerProps) {
  const override = overrideFor(overrideKey);
  const active: StoredProfile = override
    ? { agent: override.agent, model: override.model ?? '', effort: override.effort ?? '', ...(override.custom ? { custom: true } : {}) }
    : saved;
  const open = isOverrideOpen(overrideKey);
  const unavailable = models !== null && models.status === 'unavailable';

  return (
    <Stack gap="xs">
      <Text muted size="xs">
        {profileSummary(active, models)}
      </Text>
      <Stack gap="xs">
        <Button
          variant="ghost"
          size="xs"
          icon="settings"
          disabled={disabled}
          onPress={() => {
            const next = !open;
            setOverrideOpen(overrideKey, next);
            if (next) onLoadModels(false);
          }}
        >
          {translateKey('profileOverride')}
        </Button>
        {override ? (
          <Text size="xs" tone="accent">
            {translateKey('profileOverrideActive')}
          </Text>
        ) : null}
      </Stack>
      {open ? (
        <Stack gap="xs">
          <Text size="xs" muted>
            {translateKey('profileOverrideTitle')}
          </Text>
          {modelsLoading || (models === null && !modelsError) ? (
            <Stack gap="xs">
              <Spinner label={translateKey('loadingModels')} labelHidden />
              <Text muted size="xs">
                {translateKey('loadingModels')}
              </Text>
            </Stack>
          ) : modelsError || unavailable ? (
            <Stack gap="xs">
              <Callout tone="danger">
                {modelsError ? (
                  <FailureBody failure={modelsError} />
                ) : (
                  <Text size="sm">{translateKey('modelsLoadFailed')}</Text>
                )}
              </Callout>
              <Button
                variant="outline"
                size="xs"
                icon="refresh"
                onPress={() => onLoadModels(true)}
              >
                {translateKey('retry')}
              </Button>
            </Stack>
          ) : (
            <ProfileControls
              phase={phase}
              profile={active}
              models={models}
              disabled={disabled}
              onChange={(next) => setOverrideFor(overrideKey, next)}
            />
          )}
          {override ? (
            <Row>
              <Button
                variant="ghost"
                size="xs"
                onPress={() => clearOverrideFor(overrideKey)}
              >
                {translateKey('profileOverrideReset')}
              </Button>
            </Row>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  );
}
