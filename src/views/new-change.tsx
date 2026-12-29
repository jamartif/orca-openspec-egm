import {
  atom,
  Button,
  Callout,
  Field,
  Heading,
  Input,
  read,
  Row,
  set,
  Stack,
  Text,
  Textarea,
} from 'orca';
import type { MessageKey } from '../i18n.ts';
import type { StoredProfile } from '../core/profiles.ts';
import type {
  ModelsGetResponse,
  ProfileSelection,
  RequestFailure,
} from '../protocol.ts';
import { FailureBody } from './errors.tsx';
import {
  CompactProfilePicker,
  fromSelection,
  overrideFor,
  profileIssueText,
} from './profile-options.tsx';
import { translateKey } from './text.tsx';

export const NEW_CHANGE_OVERRIDE = 'new-change';

const nameAtom = atom('');
const descriptionAtom = atom('');
const submittedAtom = atom(false);

export function resetNewChangeForm(): void {
  set(nameAtom, '');
  set(descriptionAtom, '');
  set(submittedAtom, false);
}

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export type NameProblem = 'required' | 'format' | 'reserved' | 'repeated';

export function validateChangeName(
  name: string,
  existingNames: readonly string[],
): NameProblem | null {
  if (name === '') return 'required';
  if (!NAME_PATTERN.test(name)) return 'format';
  if (name === 'archive') return 'reserved';
  if (existingNames.includes(name)) return 'repeated';
  return null;
}

function nameProblemKey(problem: NameProblem): MessageKey {
  switch (problem) {
    case 'required':
      return 'nameErrorRequired';
    case 'format':
      return 'nameErrorFormat';
    case 'reserved':
      return 'nameErrorReserved';
    case 'repeated':
      return 'nameErrorRepeated';
  }
}

export interface NewChangeInput {
  name: string;
  description: string;
  profile: ProfileSelection | null;
}

export interface NewChangeViewProps {
  existingNames: readonly string[];
  models: ModelsGetResponse | null;
  modelsLoading: boolean;
  modelsError: RequestFailure | null;
  draftProfile: StoredProfile;
  creating: boolean;
  error: RequestFailure | null;
  createBlockedKey: MessageKey | null;
  onLoadModels: (refresh?: boolean) => void;
  onSubmit: (input: NewChangeInput) => void;
  onCancel: () => void;
}

export function NewChangeView({
  existingNames,
  models,
  modelsLoading,
  modelsError,
  draftProfile,
  creating,
  error,
  createBlockedKey,
  onLoadModels,
  onSubmit,
  onCancel,
}: NewChangeViewProps) {
  const name = read(nameAtom);
  const description = read(descriptionAtom);
  const submitted = read(submittedAtom);

  const problem =
    name !== '' || submitted ? validateChangeName(name, existingNames) : null;
  const nameError = problem ? translateKey(nameProblemKey(problem)) : undefined;
  const descriptionError =
    submitted && description.trim() === ''
      ? translateKey('descriptionErrorRequired')
      : undefined;

  const override = overrideFor(NEW_CHANGE_OVERRIDE);
  const effective: StoredProfile = override ? fromSelection(override) : draftProfile;
  const issue = profileIssueText('draft', effective, models);

  const submit = (): void => {
    set(submittedAtom, true);
    if (validateChangeName(name, existingNames) !== null) return;
    if (description.trim() === '') return;
    if (issue !== null || creating || createBlockedKey !== null) return;
    onSubmit({
      name: name.trim(),
      description: description.trim(),
      profile: override,
    });
  };

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap gap="xs">
        <Heading level={2}>{translateKey('formTitle')}</Heading>
      </Row>
      {error ? (
        <Callout tone="danger" icon="warning">
          <FailureBody failure={error} />
        </Callout>
      ) : null}
      <Field label={translateKey('fieldName')} error={nameError} required>
        <Input
          label={translateKey('fieldName')}
          labelHidden
          placeholder={translateKey('fieldNamePlaceholder')}
          value={name}
          invalid={nameError !== undefined}
          disabled={creating}
          onChange={(value) => set(nameAtom, value)}
        />
      </Field>
      <Field
        label={translateKey('fieldDescription')}
        error={descriptionError}
        required
      >
        <Textarea
          label={translateKey('fieldDescription')}
          labelHidden
          rows={4}
          placeholder={translateKey('fieldDescriptionPlaceholder')}
          value={description}
          invalid={descriptionError !== undefined}
          disabled={creating}
          onChange={(value) => set(descriptionAtom, value)}
        />
      </Field>
      <Stack gap="xs">
        <Text size="sm" weight="medium">
          {translateKey('formProfile')}
        </Text>
        <CompactProfilePicker
          overrideKey={NEW_CHANGE_OVERRIDE}
          phase="draft"
          saved={draftProfile}
          models={models}
          modelsLoading={modelsLoading}
          modelsError={modelsError}
          onLoadModels={onLoadModels}
          disabled={creating}
        />
        {issue ? (
          <Text tone="warning" size="xs">
            {issue}
          </Text>
        ) : null}
      </Stack>
      {createBlockedKey ? (
        <Text muted size="xs">
          {translateKey(createBlockedKey)}
        </Text>
      ) : null}
      <Row gap="xs" wrap>
        <Button
          variant="solid"
          tone="accent"
          icon="add"
          disabled={creating || issue !== null || createBlockedKey !== null}
          onPress={submit}
        >
          {creating ? translateKey('formCreating') : translateKey('formSubmit')}
        </Button>
        <Button
          variant="ghost"
          disabled={creating}
          onPress={() => {
            resetNewChangeForm();
            onCancel();
          }}
        >
          {translateKey('cancel')}
        </Button>
      </Row>
    </Stack>
  );
}
