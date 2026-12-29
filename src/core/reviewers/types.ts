export type ReviewerErrorKind =
  | 'no_session'
  | 'quota'
  | 'model_unavailable'
  | 'timeout'
  | 'invalid_response'
  | 'aborted'
  | 'other';

export type ReviewerUsage = {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  model?: string;
};

export type DeniedToolCall = {
  tool: string;
  input: unknown;
};

export type ReviewerCommandRun = {
  command: string;
  exitCode: number | null;
  denied: boolean;
};

export type ReviewerTrace = {
  availableTools: string[];
  deniedToolCalls: DeniedToolCall[];
  /** Shell commands the CLI ran, for CLIs that read through a shell. */
  commands?: ReviewerCommandRun[];
};

export type ReviewerSpawnInfo = {
  pid: number;
  startedAt: string;
};

export type ReviewerInput = {
  cwd: string;
  prompt: string;
  schema: Record<string, unknown>;
  model: string;
  effort: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onSpawn?: (info: ReviewerSpawnInfo) => void;
  trace?: boolean;
  cliPath?: string;
};

export type ReviewerError = {
  kind: ReviewerErrorKind;
  message: string;
};

export type ReviewerResult =
  | {
      ok: true;
      data: unknown;
      usage: ReviewerUsage;
      trace?: ReviewerTrace;
    }
  | {
      ok: false;
      error: ReviewerError;
      usage?: ReviewerUsage;
      trace?: ReviewerTrace;
    };

export interface ReviewerAdapter {
  readonly cli: string;
  review(input: ReviewerInput): Promise<ReviewerResult>;
}
