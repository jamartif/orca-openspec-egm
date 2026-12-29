import {
  Badge,
  Box,
  Button,
  Callout,
  Heading,
  Row,
  Spinner,
  Stack,
  Text,
  atom,
  read,
  update,
} from 'orca';
import { isAgentAllowed, PHASE_INHERITS } from '../core/profiles.ts';
import type { StoredProfile } from '../core/profiles.ts';
import type {
  ModelsGetResponse,
  ProfilePhase,
  ProfileSelection,
  ProfilesState,
  RequestFailure,
  ReviewerCli,
  ReviewerCliState,
} from '../protocol.ts';
import { FailureBody } from './errors.tsx';
import { phaseLabelKey, ProfileControls } from './profile-options.tsx';
import type { CustomModelControl } from './profile-options.tsx';
import { reviewerExcludedReason } from './reviewers.ts';
import { translateKey } from './text.tsx';

/** Text the person typed in a custom model field survives background refreshes. */
const customDrafts = atom<Record<string, string>>('modelsCustomDrafts', {});
const customOpen = atom<Record<string, boolean>>('modelsCustomOpen', {});
const customErrors = atom<Record<string, string | null>>('modelsCustomErrors', {});

function setDraft(phase: ProfilePhase, value: string): void {
  update(customDrafts, (current) => ({ ...current, [phase]: value }));
}

function clearDraft(phase: ProfilePhase): void {
  update(customDrafts, (current) => {
    const next = { ...current };
    delete next[phase];
    return next;
  });
  update(customOpen, (current) => {
    const next = { ...current };
    delete next[phase];
    return next;
  });
  update(customErrors, (current) => {
    const next = { ...current };
    delete next[phase];
    return next;
  });
}

export interface ModelsViewProps {
  profiles: ProfilesState;
  models: ModelsGetResponse | null;
  modelsLoading: boolean;
  modelsError: RequestFailure | null;
  reviewers: Record<ReviewerCli, ReviewerCliState>;
  savingPhase: ProfilePhase | null;
  saveError: RequestFailure | null;
  profilesSetDisabled: boolean;
  onLoadModels: (refresh?: boolean) => void;
  onSaveProfile: (phase: ProfilePhase, profile: ProfileSelection | null) => void;
}

export function ModelsView({
  profiles,
  models,
  modelsLoading,
  modelsError,
  reviewers,
  savingPhase,
  saveError,
  profilesSetDisabled,
  onLoadModels,
  onSaveProfile,
}: ModelsViewProps) {
  const available = models !== null && models.status === 'available';
  const admitted = models?.admittedReviewers ?? [];
  const excluded =
    models === null
      ? []
      : models.agents.filter((agent) => !isAgentAllowed('review', agent.id, admitted));
  const drafts = read(customDrafts);
  const opens = read(customOpen);
  const errors = read(customErrors);

  return (
    <Stack gap="md">
      <Text muted size="sm">
        {translateKey('modelsDescription')}
      </Text>
      {profilesSetDisabled ? (
        <Callout tone="warning">
          <Text size="sm">{translateKey('actionNotAvailable')}</Text>
        </Callout>
      ) : null}
      {saveError ? (
        <Callout tone="danger">
          <FailureBody failure={saveError} />
        </Callout>
      ) : null}
      <Callout icon="info">
        <Text size="sm">{translateKey('modelsReviewNote')}</Text>
        {excluded.map((agent) => {
          const reason =
            agent.id === 'claude' || agent.id === 'codex'
              ? reviewerExcludedReason(agent.id, reviewers[agent.id])
              : translateKey('reviewerReasonNotSupported');
          return (
            <Text key={agent.id} size="sm" muted>
              {translateKey('modelsExcludedAgent', { agent: agent.name, reason })}
            </Text>
          );
        })}
      </Callout>
      {modelsLoading && models === null ? (
        <Stack gap="xs" align="center">
          <Spinner label={translateKey('loadingModels')} labelHidden />
          <Text muted size="sm">
            {translateKey('loadingModels')}
          </Text>
        </Stack>
      ) : modelsError && models === null ? (
        <Stack gap="sm">
          <Callout tone="danger">
            <FailureBody failure={modelsError} />
          </Callout>
          <Row>
            <Button
              variant="outline"
              icon="refresh"
              onPress={() => onLoadModels(true)}
            >
              {translateKey('retry')}
            </Button>
          </Row>
        </Stack>
      ) : !available ? (
        <Stack gap="sm">
          <Callout tone="danger">
            <Text size="sm">{translateKey('modelsLoadFailed')}</Text>
          </Callout>
          <Row>
            <Button
              variant="outline"
              icon="refresh"
              onPress={() => onLoadModels(true)}
            >
              {translateKey('retry')}
            </Button>
          </Row>
        </Stack>
      ) : (
        <Stack gap="md">
          <Row justify="end">
            <Button
              variant="ghost"
              size="xs"
              icon="refresh"
              onPress={() => onLoadModels(true)}
            >
              {translateKey('refreshModels')}
            </Button>
          </Row>
          {models.agents.length === 0 ? (
            <Callout tone="warning">
              <Text size="sm">{translateKey('modelsNoAgents')}</Text>
            </Callout>
          ) : null}
          {profiles.phases.map((phase) => {
            const resolved = profiles.resolved[phase];
            const own = profiles.saved[phase];
            const ownUsable =
              own !== undefined &&
              own !== null &&
              typeof own.agent === 'string' &&
              own.agent.length > 0;
            const parent = PHASE_INHERITS[phase];
            const inherited = parent !== undefined && !ownUsable;
            const effective: StoredProfile = {
              agent: resolved.agent,
              model: resolved.model,
              effort: resolved.effort,
              ...(resolved.custom ? { custom: true } : {}),
            };
            const draft = drafts[phase];
            const customValue = draft ?? resolved.model;
            const customControl: CustomModelControl = {
              value: customValue,
              open: opens[phase] === true,
              onOpen: (next) => {
                update(customOpen, (current) => {
                  const copy = { ...current };
                  if (next) copy[phase] = true;
                  else delete copy[phase];
                  return copy;
                });
                if (next && effective.custom !== true) setDraft(phase, '');
              },
              onChange: (value) => {
                setDraft(phase, value);
                update(customErrors, (current) => ({ ...current, [phase]: null }));
              },
              onCommit: (value) => {
                const trimmed = (value ?? customValue).trim();
                if (trimmed === '') {
                  update(customErrors, (current) => ({
                    ...current,
                    [phase]: translateKey('modelCustomRequired'),
                  }));
                  return;
                }
                update(customErrors, (current) => ({ ...current, [phase]: null }));
                onSaveProfile(phase, {
                  agent: effective.agent,
                  model: trimmed,
                  effort: '',
                  custom: true,
                });
              },
              error: errors[phase] ?? null,
              saving: savingPhase === phase,
              disabled: profilesSetDisabled,
            };
            return (
              <Box key={phase} border radius="md" padding="sm">
                <Stack gap="sm">
                  <Row gap="xs" align="center" justify="between" wrap>
                    <Heading level={3}>{translateKey(phaseLabelKey(phase))}</Heading>
                    {inherited && parent ? (
                      <Badge>
                        {translateKey('profileInherited', {
                          phase: translateKey(phaseLabelKey(parent)),
                        })}
                      </Badge>
                    ) : null}
                  </Row>
                  <ProfileControls
                    phase={phase}
                    profile={effective}
                    models={models}
                    disabled={savingPhase === phase || profilesSetDisabled}
                    customModel={customControl}
                    onChange={(next) => {
                      clearDraft(phase);
                      onSaveProfile(phase, next);
                    }}
                  />
                  {!inherited && parent ? (
                    <Row>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={savingPhase === phase || profilesSetDisabled}
                        onPress={() => {
                          clearDraft(phase);
                          onSaveProfile(phase, null);
                        }}
                      >
                        {translateKey('profileInheritsToggle', {
                          phase: translateKey(phaseLabelKey(parent)),
                        })}
                      </Button>
                    </Row>
                  ) : null}
                </Stack>
              </Box>
            );
          })}
        </Stack>
      )}
    </Stack>
  );
}
