export type CommandError = {
  command: string;
  version?: string;
  field?: string;
  message: string;
};

export type CommandResult<T> =
  | { ok: true; value: T; warning?: string }
  | { ok: false; error: CommandError };

export type ContractMeta = {
  command?: string;
  version?: string;
};

export type ArtifactId = 'proposal' | 'specs' | 'design' | 'tasks';

export const ARTIFACT_IDS: readonly ArtifactId[] = [
  'proposal',
  'specs',
  'design',
  'tasks',
];

export type TemplateArtifact = { source: 'package'; path?: string };
export type TemplatesData = Record<ArtifactId, TemplateArtifact>;

export type ChangeSummary = {
  name: string;
  completedTasks: number;
  totalTasks: number;
};

export type ListData = {
  changes: ChangeSummary[];
  rootSource: 'nearest' | 'implicit';
};

export type StatusData = {
  schemaName: string;
  artifacts: Record<ArtifactId, { status: string }>;
};

export type ValidateItem = {
  valid: boolean;
  issues: unknown[];
};

export type ValidateData = {
  items: ValidateItem[];
};

export type InstructionsApplyData = {
  state: string;
  progress: { total: number; complete: number };
};

export type ArchiveTotals = Record<string, number>;

export type ArchiveData = {
  totals: ArchiveTotals | null;
  archivedWithoutBreakdown: boolean;
  messages: string[];
};

export type VersionInfo = {
  version: string;
  major: number;
  minor: number;
  patch: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function failure<T>(
  command: string,
  message: string,
  field?: string,
  version?: string,
): CommandResult<T> {
  const error: CommandError = { command, message };
  if (field !== undefined) error.field = field;
  if (version !== undefined) error.version = version;
  return { ok: false, error };
}

function missingOrInvalid(
  command: string,
  field: string,
  value: unknown,
  expected: string,
  version?: string,
): CommandResult<never> {
  if (value === undefined) {
    return failure(command, `Missing field '${field}'`, field, version);
  }
  return failure(command, `Invalid field '${field}': expected ${expected}`, field, version);
}

export function cliErrorMessages(payload: unknown): string[] {
  if (!isRecord(payload) || !Array.isArray(payload.status)) return [];
  const messages: string[] = [];
  for (const item of payload.status) {
    if (isRecord(item) && typeof item.message === 'string') {
      messages.push(item.message);
    }
  }
  return messages;
}

export function parseVersionOutput(
  raw: string,
  meta: ContractMeta = {},
): CommandResult<VersionInfo> {
  const command = meta.command ?? '--version';
  const trimmed = raw.trim();
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) {
    return failure(
      command,
      `Unexpected OpenSpec version output: '${trimmed}'`,
      'version',
      meta.version,
    );
  }
  const version = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
  const major = Number.parseInt(match[1] ?? '', 10);
  const minor = Number.parseInt(match[2] ?? '', 10);
  const patch = Number.parseInt(match[3] ?? '', 10);
  if (major < 2) {
    return failure(
      command,
      `OpenSpec ${version} is older than 2.0.0; update with: npm install -g @fission-ai/openspec@latest`,
      'version',
      version,
    );
  }
  const value: VersionInfo = { version, major, minor, patch };
  if (major >= 3) {
    return {
      ok: true,
      value,
      warning: `OpenSpec ${version} is untested; this plugin has not been tested with versions newer than 2.x`,
    };
  }
  return { ok: true, value };
}

export function parseTemplates(
  payload: unknown,
  meta: ContractMeta = {},
): CommandResult<TemplatesData> {
  const command = meta.command ?? 'templates';
  if (!isRecord(payload)) {
    return failure(command, 'Invalid templates response: expected an object', 'response', meta.version);
  }
  const templates = {} as TemplatesData;
  for (const id of ARTIFACT_IDS) {
    const item = payload[id];
    if (!isRecord(item)) {
      return missingOrInvalid(command, id, item, 'an object', meta.version);
    }
    if (item.source === undefined) {
      return failure(command, `Missing field '${id}.source'`, `${id}.source`, meta.version);
    }
    if (item.source !== 'package') {
      return failure(
        command,
        `Template '${id}' comes from '${String(item.source)}' instead of the package schema`,
        `${id}.source`,
        meta.version,
      );
    }
    const artifact: TemplateArtifact = { source: 'package' };
    if (typeof item.path === 'string') artifact.path = item.path;
    templates[id] = artifact;
  }
  return { ok: true, value: templates };
}

export function parseList(
  payload: unknown,
  meta: ContractMeta = {},
): CommandResult<ListData> {
  const command = meta.command ?? 'list';
  if (!isRecord(payload)) {
    return failure(command, 'Invalid list response: expected an object', 'response', meta.version);
  }
  if (!Array.isArray(payload.changes)) {
    return missingOrInvalid(command, 'changes', payload.changes, 'an array', meta.version);
  }
  const changes: ChangeSummary[] = [];
  for (let i = 0; i < payload.changes.length; i += 1) {
    const item: unknown = payload.changes[i];
    if (!isRecord(item)) {
      return missingOrInvalid(command, `changes[${i}]`, item, 'an object', meta.version);
    }
    if (typeof item.name !== 'string') {
      return missingOrInvalid(command, `changes[${i}].name`, item.name, 'a string', meta.version);
    }
    if (!isFiniteNumber(item.completedTasks)) {
      return missingOrInvalid(
        command,
        `changes[${i}].completedTasks`,
        item.completedTasks,
        'a number',
        meta.version,
      );
    }
    if (!isFiniteNumber(item.totalTasks)) {
      return missingOrInvalid(
        command,
        `changes[${i}].totalTasks`,
        item.totalTasks,
        'a number',
        meta.version,
      );
    }
    changes.push({
      name: item.name,
      completedTasks: item.completedTasks,
      totalTasks: item.totalTasks,
    });
  }
  if (!isRecord(payload.root)) {
    return missingOrInvalid(command, 'root', payload.root, 'an object', meta.version);
  }
  const source = payload.root.source;
  if (typeof source !== 'string') {
    return missingOrInvalid(command, 'root.source', source, 'a string', meta.version);
  }
  if (source !== 'nearest' && source !== 'implicit') {
    return failure(
      command,
      `Unsupported OpenSpec root source '${source}'; only nearest and implicit are supported`,
      'root.source',
      meta.version,
    );
  }
  return { ok: true, value: { changes, rootSource: source } };
}

export function parseStatus(
  payload: unknown,
  meta: ContractMeta = {},
): CommandResult<StatusData> {
  const command = meta.command ?? 'status';
  if (!isRecord(payload)) {
    return failure(command, 'Invalid status response: expected an object', 'response', meta.version);
  }
  if (typeof payload.schemaName !== 'string') {
    return missingOrInvalid(command, 'schemaName', payload.schemaName, 'a string', meta.version);
  }
  if (!Array.isArray(payload.artifacts)) {
    return missingOrInvalid(command, 'artifacts', payload.artifacts, 'an array', meta.version);
  }
  const artifacts: Partial<Record<ArtifactId, { status: string }>> = {};
  for (let i = 0; i < payload.artifacts.length; i += 1) {
    const item: unknown = payload.artifacts[i];
    if (!isRecord(item)) {
      return missingOrInvalid(command, `artifacts[${i}]`, item, 'an object', meta.version);
    }
    if (typeof item.id !== 'string') {
      return missingOrInvalid(command, `artifacts[${i}].id`, item.id, 'a string', meta.version);
    }
    if (typeof item.status !== 'string') {
      return missingOrInvalid(
        command,
        `artifacts[${i}].status`,
        item.status,
        'a string',
        meta.version,
      );
    }
    if ((ARTIFACT_IDS as readonly string[]).includes(item.id)) {
      artifacts[item.id as ArtifactId] = { status: item.status };
    }
  }
  for (const id of ARTIFACT_IDS) {
    if (artifacts[id] === undefined) {
      return failure(
        command,
        `Missing status for OpenSpec artifact '${id}'`,
        `artifacts.${id}`,
        meta.version,
      );
    }
  }
  return {
    ok: true,
    value: {
      schemaName: payload.schemaName,
      artifacts: {
        proposal: artifacts.proposal as { status: string },
        specs: artifacts.specs as { status: string },
        design: artifacts.design as { status: string },
        tasks: artifacts.tasks as { status: string },
      },
    },
  };
}

export function parseValidate(
  payload: unknown,
  meta: ContractMeta = {},
): CommandResult<ValidateData> {
  const command = meta.command ?? 'validate';
  if (!isRecord(payload)) {
    return failure(command, 'Invalid validate response: expected an object', 'response', meta.version);
  }
  if (!Array.isArray(payload.items)) {
    return missingOrInvalid(command, 'items', payload.items, 'an array', meta.version);
  }
  const items: ValidateItem[] = [];
  for (let i = 0; i < payload.items.length; i += 1) {
    const item: unknown = payload.items[i];
    if (!isRecord(item)) {
      return missingOrInvalid(command, `items[${i}]`, item, 'an object', meta.version);
    }
    if (typeof item.valid !== 'boolean') {
      return missingOrInvalid(command, `items[${i}].valid`, item.valid, 'a boolean', meta.version);
    }
    if (!Array.isArray(item.issues)) {
      return missingOrInvalid(command, `items[${i}].issues`, item.issues, 'an array', meta.version);
    }
    items.push({ valid: item.valid, issues: [...item.issues] });
  }
  return { ok: true, value: { items } };
}

export function parseInstructionsApply(
  payload: unknown,
  meta: ContractMeta = {},
): CommandResult<InstructionsApplyData> {
  const command = meta.command ?? 'instructions apply';
  if (!isRecord(payload)) {
    return failure(
      command,
      'Invalid instructions apply response: expected an object',
      'response',
      meta.version,
    );
  }
  if (typeof payload.state !== 'string') {
    return missingOrInvalid(command, 'state', payload.state, 'a string', meta.version);
  }
  if (!isRecord(payload.progress)) {
    return missingOrInvalid(command, 'progress', payload.progress, 'an object', meta.version);
  }
  if (!isFiniteNumber(payload.progress.total)) {
    return missingOrInvalid(
      command,
      'progress.total',
      payload.progress.total,
      'a number',
      meta.version,
    );
  }
  if (!isFiniteNumber(payload.progress.complete)) {
    return missingOrInvalid(
      command,
      'progress.complete',
      payload.progress.complete,
      'a number',
      meta.version,
    );
  }
  return {
    ok: true,
    value: {
      state: payload.state,
      progress: { total: payload.progress.total, complete: payload.progress.complete },
    },
  };
}

export function parseArchive(
  payload: unknown,
  exitCode: number | null,
  meta: ContractMeta = {},
): CommandResult<ArchiveData> {
  const command = meta.command ?? 'archive';
  if (exitCode !== 0) {
    const messages = cliErrorMessages(payload);
    if (messages.length > 0) {
      return failure(command, messages.join('; '), undefined, meta.version);
    }
    return failure(
      command,
      `OpenSpec archive failed with exit code ${exitCode ?? 'unknown'}`,
      undefined,
      meta.version,
    );
  }
  if (!isRecord(payload) || !isRecord(payload.archive) || !isRecord(payload.archive.totals)) {
    return {
      ok: true,
      value: { totals: null, archivedWithoutBreakdown: true, messages: [] },
    };
  }
  const totals: ArchiveTotals = {};
  for (const [key, value] of Object.entries(payload.archive.totals)) {
    if (!isFiniteNumber(value)) {
      return {
        ok: true,
        value: { totals: null, archivedWithoutBreakdown: true, messages: [] },
      };
    }
    totals[key] = value;
  }
  return {
    ok: true,
    value: { totals, archivedWithoutBreakdown: false, messages: [] },
  };
}
