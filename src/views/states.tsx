import { Button, Callout, EmptyState, Spinner, Stack, Text } from 'orca';
import type { ProjectCompatibility, RequestFailure } from '../protocol.ts';
import { FailureBody, reasonKey, reasonText } from './errors.tsx';
import { translateKey } from './text.tsx';

export function LoadingState({ label }: { label: string }) {
  return (
    <Stack gap="sm" align="center">
      <Spinner label={label} labelHidden />
      <Text muted>{label}</Text>
    </Stack>
  );
}

export function ErrorState({
  failure,
  onRetry,
}: {
  failure: RequestFailure;
  onRetry: () => void;
}) {
  return (
    <Stack gap="sm">
      <Callout tone="danger" title={translateKey('errorTitle')} icon="warning">
        <FailureBody failure={failure} />
      </Callout>
      <Button variant="outline" icon="refresh" onPress={onRetry}>
        {translateKey('retry')}
      </Button>
    </Stack>
  );
}

interface BlockedState {
  title: string;
  body: string;
  action: 'none' | 'retry' | 'init';
  detail?: string;
}

function configBody(
  reason: string | null | undefined,
  file: string | null | undefined,
  line: number | null | undefined,
): string | null {
  switch (reason) {
    case 'unsupported_presets':
      return translateKey('stateConfigPresets');
    case 'unsupported_store':
      return translateKey('stateConfigStore');
    case 'unsupported_schema':
      return translateKey('stateConfigSchema');
    case 'unsupported_preset':
      return translateKey('stateConfigPreset');
    case 'config_unreadable':
    case 'config_ambiguous':
    case 'config_conflict':
    case 'duplicate_key':
      return translateKey('stateConfigUnreadable', {
        path: file ?? 'openspec/config.yaml',
        line: line ?? 1,
      });
    default:
      return null;
  }
}

export function blockedState(compatibility: ProjectCompatibility): BlockedState | null {
  const { workspace, workspaceReason } = compatibility;
  if (workspaceReason === 'unsupported_platform' || compatibility.platform === 'win32') {
    return {
      title: translateKey('stateWindowsTitle'),
      body: translateKey('stateWindowsBody'),
      action: 'none',
    };
  }
  if (workspaceReason === 'remote_workspace' || workspaceReason === 'wsl_workspace') {
    return {
      title: translateKey('stateRemoteTitle'),
      body: translateKey('stateRemoteBody'),
      action: 'none',
    };
  }
  if (workspaceReason === 'no_workspace' || workspace === null) {
    return {
      title: translateKey('stateNoWorkspaceTitle'),
      body: translateKey('stateNoWorkspaceBody'),
      action: 'none',
    };
  }
  if (workspace.kind !== 'local') {
    return {
      title: translateKey('stateRemoteTitle'),
      body: translateKey('stateRemoteBody'),
      action: 'none',
    };
  }
  if (!compatibility.git.ok) {
    return {
      title: translateKey('stateNoGitTitle'),
      body: translateKey('stateNoGitBody'),
      action: 'none',
    };
  }
  if (!compatibility.hasOpenSpecDir) {
    return {
      title: translateKey('stateNoOpenspecTitle'),
      body: translateKey('stateNoOpenspecBody'),
      action: 'init',
    };
  }
  const openspec = compatibility.openspec;
  if (openspec.status === 'missing') {
    if (openspec.reason === 'openspec_inside_repo') {
      return {
        title: translateKey('stateOpenspecInvalidTitle'),
        body: translateKey('stateExecutableInsideRepo'),
        action: 'retry',
        detail: openspec.detail,
      };
    }
    return {
      title: translateKey('stateOpenspecMissingTitle'),
      body: translateKey('stateOpenspecMissingBody'),
      action: 'retry',
      detail: openspec.detail,
    };
  }
  if (openspec.status === 'invalid' || openspec.status === 'unavailable') {
    const body =
      openspec.reason === 'openspec_inside_repo'
        ? translateKey('stateExecutableInsideRepo')
        : reasonText(openspec.reason ?? null);
    return {
      title: translateKey('stateOpenspecInvalidTitle'),
      body,
      action: 'retry',
      detail: openspec.detail,
    };
  }
  if (openspec.status === 'incompatible') {
    if (openspec.reason === 'openspec_too_old' || (openspec.version ?? '').startsWith('1.')) {
      return {
        title: translateKey('stateOpenspecOldTitle'),
        body: translateKey('stateOpenspecOldBody'),
        action: 'retry',
        detail: openspec.detail,
      };
    }
    const version = openspec.version ?? '—';
    const command = openspec.command ?? '';
    if (command !== '' && openspec.field) {
      return {
        title: translateKey('stateIncompatibleTitle'),
        body: translateKey('stateIncompatibleBody', {
          version,
          command,
          field: openspec.field,
        }),
        action: 'retry',
        detail: openspec.detail,
      };
    }
    return {
      title: translateKey('stateIncompatibleTitle'),
      body: openspec.command
        ? translateKey('stateIncompatibleNoField', { version, command })
        : reasonText(openspec.reason ?? null),
      action: 'retry',
      detail: openspec.detail,
    };
  }
  const blocker = compatibility.blocker;
  if (blocker !== null) {
    const configured = configBody(blocker, compatibility.guards.file, compatibility.guards.line);
    if (configured !== null) {
      return {
        title: translateKey('stateUnsupportedConfigTitle'),
        body: configured,
        action: 'retry',
      };
    }
    if (blocker === 'template_not_package') {
      return {
        title: translateKey('stateUnsupportedConfigTitle'),
        body: translateKey('reason_template_not_package'),
        action: 'retry',
      };
    }
    if (blocker === 'unsupported_root_source') {
      return {
        title: translateKey('stateUnsupportedConfigTitle'),
        body: compatibility.rootSource.detail
          ? translateKey('stateConfigRoot', { source: compatibility.rootSource.detail })
          : translateKey('reason_unsupported_root_source'),
        action: 'retry',
      };
    }
    const key = reasonKey(blocker);
    return {
      title: translateKey('stateUnsupportedConfigTitle'),
      body: key ? translateKey(key) : reasonText(blocker),
      action: 'retry',
    };
  }
  return null;
}

export interface CompatibilityGateProps {
  compatibility: ProjectCompatibility;
  initBusy: boolean;
  initError: RequestFailure | null;
  onRetry: () => void;
  onInit: () => void;
}

export function CompatibilityGate({
  compatibility,
  initBusy,
  initError,
  onRetry,
  onInit,
}: CompatibilityGateProps) {
  const state = blockedState(compatibility);
  if (state === null) return null;
  return (
    <Stack gap="sm">
      <EmptyState
        icon={state.action === 'init' ? 'folder' : 'warning'}
        title={state.title}
        description={state.body}
      >
        {state.action === 'init' ? (
          <Button
            variant="solid"
            icon="terminal"
            disabled={initBusy}
            onPress={onInit}
          >
            {translateKey('stateInitAction')}
          </Button>
        ) : null}
        {state.action === 'retry' ? (
          <Button variant="outline" icon="refresh" onPress={onRetry}>
            {translateKey('stateRecheck')}
          </Button>
        ) : null}
      </EmptyState>
      {state.detail ? (
        <Text muted size="xs">
          {state.detail}
        </Text>
      ) : null}
      {initError ? (
        <Callout tone="danger">
          <FailureBody failure={initError} />
        </Callout>
      ) : null}
    </Stack>
  );
}

export function CompatibilityWarnings({
  compatibility,
}: {
  compatibility: ProjectCompatibility;
}) {
  const openspec = compatibility.openspec;
  const failures = [compatibility.validate, compatibility.apply].filter(
    (check) => !check.ok && check.reason !== undefined && compatibility.blocker === null,
  );
  if (openspec.status !== 'untested' && failures.length === 0) return null;
  return (
    <Stack gap="sm">
      {openspec.status === 'untested' ? (
        <Callout tone="warning" icon="warning">
          <Text size="sm">
            {translateKey('stateOpenspecTooNew', { version: openspec.version ?? '—' })}
          </Text>
        </Callout>
      ) : null}
      {failures.map((check, index) => (
        <Callout key={`${check.reason ?? 'check'}:${index}`} tone="danger" icon="warning">
          <FailureBody
            failure={{
              error: { code: 'action_failed', reason: check.reason ?? 'internal_error' },
              ...(check.detail ? { detail: check.detail } : {}),
            }}
          />
        </Callout>
      ))}
    </Stack>
  );
}
