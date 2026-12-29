import { plugin } from 'orca';
import type {
  PluginRequestInput,
  PluginRequestOutput,
  PluginRequests,
} from 'orca';
import type { RequestErrorCode, RequestFailure, Response } from '../protocol.ts';
import { isRequestFailure } from '../protocol.ts';
import { markNotImplemented } from './actions.tsx';

const REQUEST = { timeoutMs: 120_000 };

export function toFailure(error: unknown): RequestFailure {
  if (isRequestFailure(error)) return error;
  const record =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown; message?: unknown })
      : null;
  const codeRaw = record && typeof record.code === 'string' ? record.code : 'action_failed';
  const code: RequestErrorCode =
    codeRaw === 'invalid_params' ||
    codeRaw === 'conflict' ||
    codeRaw === 'unavailable' ||
    codeRaw === 'action_failed'
      ? codeRaw
      : 'action_failed';
  const reason = codeRaw === 'action_failed' ? 'internal_error' : codeRaw;
  const detailMessage =
    record && typeof record.message === 'string' && record.message !== ''
      ? record.message
      : undefined;
  return {
    error: { code, reason },
    ...(detailMessage ? { detail: detailMessage } : {}),
  };
}

export async function callRequest<K extends keyof PluginRequests>(
  name: K,
  input: PluginRequestInput<K>,
): Promise<Response<PluginRequestOutput<K>>> {
  try {
    const result = await plugin.request(name, input, REQUEST);
    if (isRequestFailure(result)) {
      if (result.error.reason === 'not_implemented') markNotImplemented(name);
      return result;
    }
    return result;
  } catch (error) {
    return toFailure(error);
  }
}

export function withWorkspace(
  workspaceId: string | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...(workspaceId ? { workspaceId } : {}),
    ...extra,
  };
}
