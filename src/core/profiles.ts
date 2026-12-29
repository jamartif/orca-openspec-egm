export type Profile = {
  agent: string;
  model: string;
  effort: string;
};

export type StoredProfile = Profile & { custom?: boolean };

export const PHASES = ['draft', 'fix', 'review', 'implement', 'drift'] as const;
export type Phase = (typeof PHASES)[number];

export const PHASE_DEFAULTS: Readonly<Record<Phase, Profile>> = {
  draft: { agent: 'claude', model: '', effort: '' },
  fix: { agent: 'claude', model: '', effort: '' },
  review: { agent: 'claude', model: 'sonnet', effort: '' },
  implement: { agent: 'claude', model: '', effort: '' },
  drift: { agent: 'claude', model: 'sonnet', effort: '' },
};

export const PHASE_INHERITS: Readonly<Partial<Record<Phase, Phase>>> = {
  fix: 'draft',
  drift: 'review',
};

export const REVIEWER_AGENTS = ['claude', 'codex'] as const;
export const CLAUDE_MODEL_ALIASES = ['opus', 'sonnet', 'haiku', 'fable'] as const;

export type SavedProfiles = Readonly<
  Partial<Record<Phase, StoredProfile | Partial<StoredProfile> | null | undefined>>
>;

function copyProfile(input: Partial<StoredProfile>): StoredProfile {
  const profile: StoredProfile = {
    agent: typeof input.agent === 'string' ? input.agent : '',
    model: typeof input.model === 'string' ? input.model : '',
    effort: typeof input.effort === 'string' ? input.effort : '',
  };
  if (input.custom === true) profile.custom = true;
  return profile;
}

function isUsable(
  input: Partial<StoredProfile> | null | undefined,
): input is Partial<StoredProfile> {
  return (
    input !== null &&
    typeof input === 'object' &&
    typeof input.agent === 'string' &&
    input.agent.length > 0
  );
}

export function resolveProfile(
  phase: Phase,
  saved: SavedProfiles = {},
  request?: Partial<StoredProfile> | null,
): StoredProfile {
  if (isUsable(request)) return copyProfile(request);
  const own = saved[phase];
  if (isUsable(own)) return copyProfile(own);
  const parent = PHASE_INHERITS[phase];
  if (parent) {
    const inherited = saved[parent];
    if (isUsable(inherited)) return copyProfile(inherited);
    return copyProfile(PHASE_DEFAULTS[parent]);
  }
  return copyProfile(PHASE_DEFAULTS[phase]);
}

export interface InstalledAgent {
  id: string;
  name: string;
  default: boolean;
}

export type InstalledAgentsResult =
  | { status: 'available'; agents: InstalledAgent[] }
  | { status: 'unavailable' };

export interface ModelInfo {
  id: string;
  label: string;
  isDefault: boolean;
  efforts: string[];
  effortsKnown: boolean;
}

export type AgentModelsResult =
  | { status: 'available'; agent: string; models: ModelInfo[] }
  | { status: 'unavailable' };

export interface Catalogue {
  installed: readonly string[] | null;
  models: Readonly<Record<string, AgentModelsResult | undefined>>;
  admittedReviewers?: readonly string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function unwrapEnvelope(payload: unknown): unknown {
  const root = asRecord(payload);
  if (!root) return undefined;
  if (root.ok === false) return undefined;
  if ('result' in root) return root.result;
  return payload;
}

export function parseInstalledAgents(payload: unknown): InstalledAgentsResult {
  const body = asRecord(unwrapEnvelope(payload));
  if (!body || !Array.isArray(body.agents)) return { status: 'unavailable' };
  const agents: InstalledAgent[] = [];
  for (const item of body.agents) {
    const record = asRecord(item);
    if (!record || typeof record.id !== 'string' || record.id.length === 0) {
      continue;
    }
    agents.push({
      id: record.id,
      name: typeof record.name === 'string' ? record.name : record.id,
      default: record.default === true,
    });
  }
  return { status: 'available', agents };
}

export function parseAgentModels(payload: unknown): AgentModelsResult {
  const body = asRecord(unwrapEnvelope(payload));
  if (!body || !Array.isArray(body.models)) return { status: 'unavailable' };
  const models: ModelInfo[] = [];
  for (const item of body.models) {
    const record = asRecord(item);
    if (!record || typeof record.id !== 'string' || record.id.length === 0) {
      continue;
    }
    const efforts: string[] = [];
    if (Array.isArray(record.efforts)) {
      for (const effort of record.efforts) {
        const entry = asRecord(effort);
        if (entry && typeof entry.value === 'string' && entry.value.length > 0) {
          efforts.push(entry.value);
        }
      }
    }
    const effortsKnown =
      record.effortsKnown === false
        ? false
        : record.effortsKnown === true || efforts.length > 0;
    models.push({
      id: record.id,
      label: typeof record.label === 'string' ? record.label : record.id,
      isDefault: record.isDefault === true,
      efforts,
      effortsKnown,
    });
  }
  if (models.length === 0) return { status: 'unavailable' };
  return {
    status: 'available',
    agent: typeof body.agent === 'string' ? body.agent : '',
    models,
  };
}

export function supportsEfforts(model: ModelInfo): boolean {
  return model.effortsKnown && model.efforts.length > 0;
}

export function isClaudeAlias(model: string): boolean {
  return (CLAUDE_MODEL_ALIASES as readonly string[]).includes(model);
}

export function isAgentAllowed(
  phase: Phase,
  agent: string,
  admittedReviewers: readonly string[] = REVIEWER_AGENTS,
): boolean {
  if (phase === 'review' || phase === 'drift') {
    return (
      (REVIEWER_AGENTS as readonly string[]).includes(agent) &&
      admittedReviewers.includes(agent)
    );
  }
  return true;
}

export function allowedAgentsForPhase(
  phase: Phase,
  installed: readonly string[] | null,
  admittedReviewers: readonly string[] = REVIEWER_AGENTS,
): string[] {
  if (installed === null) {
    if (phase === 'review' || phase === 'drift') {
      return (REVIEWER_AGENTS as readonly string[]).filter((agent) =>
        admittedReviewers.includes(agent),
      );
    }
    return [];
  }
  return installed.filter((agent) =>
    isAgentAllowed(phase, agent, admittedReviewers),
  );
}

export type ProfileErrorReason =
  | 'agent_not_allowed'
  | 'agent_not_installed'
  | 'model_unavailable'
  | 'effort_unavailable';

export type ProfileValidation =
  | { ok: true }
  | { ok: false; reason: ProfileErrorReason };

export function validateProfile(
  phase: Phase,
  profile: StoredProfile,
  catalogue: Catalogue,
): ProfileValidation {
  const admitted = catalogue.admittedReviewers ?? REVIEWER_AGENTS;
  if (!isAgentAllowed(phase, profile.agent, admitted)) {
    return { ok: false, reason: 'agent_not_allowed' };
  }
  if (catalogue.installed !== null) {
    if (!catalogue.installed.includes(profile.agent)) {
      return { ok: false, reason: 'agent_not_installed' };
    }
  }
  if (profile.model === '') return { ok: true };
  if (profile.agent === 'claude' && isClaudeAlias(profile.model)) {
    return { ok: true };
  }
  const agentModels = catalogue.models[profile.agent];
  if (!agentModels || agentModels.status !== 'available') {
    return { ok: true };
  }
  if (profile.custom === true) return { ok: true };
  const model = agentModels.models.find((entry) => entry.id === profile.model);
  if (!model) return { ok: false, reason: 'model_unavailable' };
  if (
    profile.effort !== '' &&
    supportsEfforts(model) &&
    !model.efforts.includes(profile.effort)
  ) {
    return { ok: false, reason: 'effort_unavailable' };
  }
  return { ok: true };
}
