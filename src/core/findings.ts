import type {
  DecisionRecord,
  DecisionsRecord,
  FindingRecord,
  FindingReport,
  RoundRecord,
  Severity,
} from './store.ts';

const SEVERITY_RANK: Record<Severity, number> = { nit: 1, major: 2, blocker: 3 };

const FINDING_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['severity', 'file', 'quote', 'problem', 'suggestion'],
  properties: {
    severity: { type: 'string', enum: ['blocker', 'major', 'nit'] },
    file: { type: 'string', minLength: 1 },
    quote: { type: 'string', minLength: 1 },
    problem: { type: 'string' },
    suggestion: { type: 'string' },
  },
} as const;

export const REVIEW_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings'],
  properties: {
    summary: { type: 'string' },
    findings: { type: 'array', items: FINDING_JSON_SCHEMA },
  },
} as const;

export const COMPREHENSION_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings', 'whatThisProposes', 'howTheSystemWorks'],
  properties: {
    summary: { type: 'string' },
    findings: { type: 'array', items: FINDING_JSON_SCHEMA },
    whatThisProposes: { type: 'string' },
    howTheSystemWorks: { type: 'string' },
  },
} as const;

export interface ReviewFindingResponse {
  severity: Severity;
  file: string;
  quote: string;
  problem: string;
  suggestion: string;
}

export interface ReviewResponse {
  summary: string;
  findings: ReviewFindingResponse[];
  whatThisProposes?: string;
  howTheSystemWorks?: string;
}

export interface ComprehensionReviewResponse extends ReviewResponse {
  whatThisProposes: string;
  howTheSystemWorks: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyTrimmed(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateReviewResponse(
  value: unknown,
  options: { comprehension?: boolean } = {},
): ValidationResult<ReviewResponse> {
  if (!isPlainObject(value)) return { ok: false, errors: ['response must be an object'] };

  const comprehension = options.comprehension === true;
  const errors: string[] = [];
  const allowedTop = new Set(['summary', 'findings']);
  if (comprehension) {
    allowedTop.add('whatThisProposes');
    allowedTop.add('howTheSystemWorks');
  }
  for (const key of Object.keys(value)) {
    if (!allowedTop.has(key)) errors.push(`unexpected field: ${key}`);
  }

  if (typeof value.summary !== 'string') errors.push('summary must be a string');

  if (!Array.isArray(value.findings)) {
    errors.push('findings must be an array');
  } else {
    value.findings.forEach((item, index) => {
      const label = `findings[${String(index)}]`;
      if (!isPlainObject(item)) {
        errors.push(`${label} must be an object`);
        return;
      }
      const allowedFinding = new Set(['severity', 'file', 'quote', 'problem', 'suggestion']);
      for (const key of Object.keys(item)) {
        if (!allowedFinding.has(key)) errors.push(`${label}: unexpected field: ${key}`);
      }
      if (item.severity !== 'blocker' && item.severity !== 'major' && item.severity !== 'nit') {
        errors.push(`${label}.severity must be blocker, major or nit`);
      }
      if (!nonEmptyTrimmed(item.file)) errors.push(`${label}.file must be a non-empty string`);
      if (!nonEmptyTrimmed(item.quote)) errors.push(`${label}.quote must be a non-empty string`);
      if (typeof item.problem !== 'string') errors.push(`${label}.problem must be a string`);
      if (typeof item.suggestion !== 'string') errors.push(`${label}.suggestion must be a string`);
    });
  }

  if (comprehension) {
    if (typeof value.whatThisProposes !== 'string') {
      errors.push('whatThisProposes must be a string');
    }
    if (typeof value.howTheSystemWorks !== 'string') {
      errors.push('howTheSystemWorks must be a string');
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: value as unknown as ReviewResponse };
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function verifyQuote(quote: string, planText: string): boolean {
  const normalizedQuote = normalizeWhitespace(quote);
  if (normalizedQuote === '') return false;
  return normalizeWhitespace(planText).includes(normalizedQuote);
}

export function reviewerFindingKey(file: string, quote: string): string {
  return `r:${JSON.stringify([normalizeWhitespace(file), normalizeWhitespace(quote)])}`;
}

export function checkFindingKey(code: string, object: string): string {
  return `c:${JSON.stringify([normalizeWhitespace(code), normalizeWhitespace(object)])}`;
}

export function isCheckFindingKey(key: string): boolean {
  return key.startsWith('c:');
}

export function findingKey(
  input: { source: 'reviewer'; file: string; quote: string } | { source: 'check'; code: string; object: string },
): string {
  return input.source === 'check'
    ? checkFindingKey(input.code, input.object)
    : reviewerFindingKey(input.file, input.quote);
}

export function reviewerId(stage: string, name: string): string {
  return `${stage}:${name}`;
}

export function severityRank(severity: Severity): number {
  return SEVERITY_RANK[severity];
}

function higherSeverity(left: Severity, right: Severity): Severity {
  return severityRank(left) >= severityRank(right) ? left : right;
}

export function dismissalRequiresReason(severity: Severity): boolean {
  return severity === 'blocker' || severity === 'major';
}

export function canDismissFinding(finding: Pick<FindingRecord, 'source' | 'severity'>): boolean {
  return !(finding.source === 'check' && finding.severity === 'blocker');
}

export interface ReviewerFindingInput {
  reviewer: string;
  severity: Severity;
  file: string;
  quote: string;
  problem: string;
  suggestion: string;
}

function cloneReport(report: FindingReport): FindingReport {
  return { reviewer: report.reviewer, problem: report.problem, suggestion: report.suggestion };
}

function cloneFinding(finding: FindingRecord): FindingRecord {
  return {
    key: finding.key,
    source: finding.source,
    severity: finding.severity,
    file: finding.file,
    quote: finding.quote,
    verified: finding.verified,
    reports: finding.reports.map(cloneReport),
  };
}

function mergeInto(target: FindingRecord, incoming: FindingRecord): void {
  target.severity = higherSeverity(target.severity, incoming.severity);
  target.reports.push(...incoming.reports.map(cloneReport));
}

export function groupFindings(
  findings: readonly ReviewerFindingInput[],
  planText: string,
  checks: readonly FindingRecord[] = [],
): FindingRecord[] {
  const grouped = new Map<string, FindingRecord>();

  for (const item of findings) {
    const key = reviewerFindingKey(item.file, item.quote);
    const report: FindingReport = {
      reviewer: item.reviewer,
      problem: item.problem,
      suggestion: item.suggestion,
    };
    const existing = grouped.get(key);
    if (existing) {
      existing.severity = higherSeverity(existing.severity, item.severity);
      existing.reports.push(report);
      existing.verified = verifyQuote(existing.quote, planText);
    } else {
      grouped.set(key, {
        key,
        source: 'reviewer',
        severity: item.severity,
        file: item.file,
        quote: item.quote,
        verified: verifyQuote(item.quote, planText),
        reports: [report],
      });
    }
  }

  for (const check of checks) {
    const incoming = cloneFinding(check);
    incoming.source = 'check';
    incoming.verified = true;
    const existing = grouped.get(incoming.key);
    if (existing) {
      mergeInto(existing, incoming);
      existing.verified = true;
    } else {
      grouped.set(incoming.key, incoming);
    }
  }

  return [...grouped.values()];
}

export interface CheckFindingInput {
  code: string;
  object: string;
  severity: Severity;
  file: string;
  problem: string;
  suggestion?: string;
  quote?: string;
}

export function makeCheckFinding(input: CheckFindingInput): FindingRecord {
  return {
    key: checkFindingKey(input.code, input.object),
    source: 'check',
    severity: input.severity,
    file: input.file,
    quote: input.quote ?? '',
    verified: true,
    reports: [
      {
        reviewer: input.code,
        problem: input.problem,
        suggestion: input.suggestion ?? '',
      },
    ],
  };
}

export type DecisionMap = Readonly<Record<string, DecisionRecord>>;

function decisionMapOf(decisions?: DecisionMap | DecisionsRecord | null): DecisionMap {
  if (!decisions) return {};
  const possible = decisions as { decisions?: unknown };
  if (isPlainObject(possible.decisions)) return possible.decisions as DecisionMap;
  return decisions as DecisionMap;
}

export function dismissalInherits(
  finding: Pick<FindingRecord, 'source' | 'severity' | 'reports'>,
  decision: DecisionRecord | null | undefined,
): boolean {
  if (!decision || decision.decision !== 'dismissed') return false;
  if (!canDismissFinding(finding)) return false;
  if (severityRank(finding.severity) > severityRank(decision.severity)) return false;
  const dismissedReviewers = new Set(decision.reviewers);
  return finding.reports.every((report) => dismissedReviewers.has(report.reviewer));
}

function roundTime(round: RoundRecord): number {
  const time = Date.parse(round.startedAt);
  return Number.isNaN(time) ? 0 : time;
}

function chronological(rounds: readonly RoundRecord[]): RoundRecord[] {
  return [...rounds].sort((left, right) => {
    const byTime = roundTime(left) - roundTime(right);
    if (byTime !== 0) return byTime;
    const byStarted = left.startedAt.localeCompare(right.startedAt);
    return byStarted !== 0 ? byStarted : left.id.localeCompare(right.id);
  });
}

function findAtDecision(key: string, decision: DecisionRecord, rounds: readonly RoundRecord[]): FindingRecord | null {
  const byId = rounds.find((round) => round.id === decision.roundId);
  const direct = byId?.findings.find((finding) => finding.key === key);
  if (direct) return direct;
  const sameHash = chronological(rounds.filter((round) => round.planHash === decision.planHash));
  for (let index = sameHash.length - 1; index >= 0; index -= 1) {
    const round = sameHash[index];
    if (!round) continue;
    const match = round.findings.find((finding) => finding.key === key);
    if (match) return match;
  }
  return null;
}

function droppedByCurrentRounds(
  key: string,
  originalReviewers: readonly string[],
  rounds: readonly RoundRecord[],
  currentPlanHash: string,
): boolean {
  const finishedCurrent = rounds.filter(
    (round) => round.planHash === currentPlanHash && round.status === 'finished',
  );
  if (finishedCurrent.length === 0 || originalReviewers.length === 0) return false;

  // Every reviewer that raised it must have looked again and stopped raising it.
  for (const reviewer of originalReviewers) {
    let latest: RoundRecord | null = null;
    for (const round of finishedCurrent) {
      if (round.reviewers.some((item) => reviewerId(item.stage, item.name) === reviewer)) {
        latest = round;
      }
    }
    if (!latest) return false;
    const repeated = latest.findings.some(
      (finding) =>
        finding.key === key &&
        finding.source !== 'check' &&
        finding.reports.some((report) => report.reviewer === reviewer),
    );
    if (repeated) return false;
  }
  return true;
}

function oldFindingFor(
  key: string,
  decision: DecisionRecord,
  rounds: readonly RoundRecord[],
  currentPlanHash: string,
): FindingRecord | null {
  const matches: FindingRecord[] = [];
  for (const round of chronological(rounds)) {
    if (round.planHash === currentPlanHash) continue;
    for (const finding of round.findings) {
      if (finding.key === key && finding.source !== 'check') matches.push(finding);
    }
  }

  const first = matches[0];
  if (first) {
    const merged = cloneFinding(first);
    for (const finding of matches.slice(1)) mergeInto(merged, finding);
    return merged;
  }

  if (key.startsWith('r:')) {
    try {
      const parsed: unknown = JSON.parse(key.slice(2));
      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        return {
          key,
          source: 'reviewer',
          severity: decision.severity,
          file: parsed[0],
          quote: parsed[1],
          verified: false,
          reports: decision.reviewers.map((reviewer) => ({ reviewer, problem: '', suggestion: '' })),
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function originalReviewersOf(decision: DecisionRecord, finding: FindingRecord): string[] {
  if (decision.reviewers.length > 0) return decision.reviewers;
  return [...new Set(finding.reports.map((report) => report.reviewer))];
}

function acceptedAppliesToCurrent(
  key: string,
  decision: DecisionRecord,
  finding: FindingRecord,
  rounds: readonly RoundRecord[],
  currentPlanHash: string,
  planText: string,
): boolean {
  if (decision.planHash === currentPlanHash) return true;
  if (finding.source === 'check') return true;
  const atDecision = findAtDecision(key, decision, rounds);
  const oldVerified = atDecision ? atDecision.verified : finding.verified;
  if (oldVerified && !verifyQuote(finding.quote, planText)) return false;
  const reviewers = originalReviewersOf(decision, finding);
  return !droppedByCurrentRounds(key, reviewers, rounds, currentPlanHash);
}

export type FindingStatus = 'pending' | 'accepted' | 'dismissed' | 'unverified';

export interface CurrentFinding {
  finding: FindingRecord;
  status: FindingStatus;
  decision: DecisionRecord | null;
  previousDecision: DecisionRecord | null;
  autoAccepted: boolean;
  inherited: boolean;
  carried: boolean;
}

export interface CurrentFindingsInput {
  planHash: string;
  planText: string;
  rounds: readonly RoundRecord[];
  decisions?: DecisionMap | DecisionsRecord | null;
  checks?: readonly FindingRecord[];
}

export interface CurrentFindingsResult {
  findings: CurrentFinding[];
  pending: number;
  accepted: number;
  autoBlockers: number;
  hasAutoBlockers: boolean;
}

export function currentFindings(input: CurrentFindingsInput): CurrentFindingsResult {
  const rounds = chronological(input.rounds);
  const decisions = decisionMapOf(input.decisions);
  const currentMap = new Map<string, FindingRecord>();

  for (const round of rounds) {
    if (round.planHash !== input.planHash) continue;
    for (const finding of round.findings) {
      if (finding.source === 'check') continue;
      const existing = currentMap.get(finding.key);
      if (existing) {
        mergeInto(existing, finding);
        existing.verified = verifyQuote(existing.quote, input.planText);
      } else {
        const copy = cloneFinding(finding);
        copy.source = 'reviewer';
        copy.verified = verifyQuote(copy.quote, input.planText);
        currentMap.set(copy.key, copy);
      }
    }
  }

  const result: CurrentFinding[] = [];
  let pending = 0;
  let accepted = 0;
  let autoBlockers = 0;

  const add = (view: CurrentFinding): void => {
    if (view.status === 'pending') pending += 1;
    if (view.status === 'accepted') accepted += 1;
    if (view.autoAccepted) autoBlockers += 1;
    result.push(view);
  };

  const statusWithoutDecision = (finding: FindingRecord): FindingStatus =>
    finding.verified ? 'pending' : 'unverified';

  const addWithDecision = (
    finding: FindingRecord,
    decision: DecisionRecord,
    contextual: { carried?: boolean } = {},
  ): void => {
    if (decision.decision === 'accepted') {
      const applies =
        contextual.carried === true ||
        acceptedAppliesToCurrent(
          finding.key,
          decision,
          finding,
          rounds,
          input.planHash,
          input.planText,
        );
      if (applies) {
        add({
          finding,
          status: 'accepted',
          decision,
          previousDecision: null,
          autoAccepted: false,
          inherited: false,
          carried: contextual.carried === true,
        });
      } else {
        add({
          finding,
          status: statusWithoutDecision(finding),
          decision: null,
          previousDecision: decision,
          autoAccepted: false,
          inherited: false,
          carried: false,
        });
      }
      return;
    }

    if (dismissalInherits(finding, decision)) {
      add({
        finding,
        status: 'dismissed',
        decision,
        previousDecision: null,
        autoAccepted: false,
        inherited: true,
        carried: false,
      });
    } else {
      add({
        finding,
        status: statusWithoutDecision(finding),
        decision: null,
        previousDecision: decision,
        autoAccepted: false,
        inherited: false,
        carried: false,
      });
    }
  };

  for (const finding of currentMap.values()) {
    const decision = decisions[finding.key] ?? null;
    if (decision) {
      addWithDecision(finding, decision);
    } else {
      add({
        finding,
        status: statusWithoutDecision(finding),
        decision: null,
        previousDecision: null,
        autoAccepted: false,
        inherited: false,
        carried: false,
      });
    }
  }

  for (const [key, decision] of Object.entries(decisions)) {
    if (decision.decision !== 'accepted') continue;
    if (currentMap.has(key)) continue;
    if (!key.startsWith('r:')) continue;
    if (decision.planHash === input.planHash) continue;
    const oldFinding = oldFindingFor(key, decision, rounds, input.planHash);
    if (!oldFinding) continue;
    const atDecision = findAtDecision(key, decision, rounds);
    const oldVerified = atDecision ? atDecision.verified : oldFinding.verified;
    if (oldVerified && !verifyQuote(oldFinding.quote, input.planText)) continue;
    const reviewers = originalReviewersOf(decision, oldFinding);
    if (droppedByCurrentRounds(key, reviewers, rounds, input.planHash)) continue;

    const carried = cloneFinding(oldFinding);
    carried.verified = verifyQuote(carried.quote, input.planText);
    addWithDecision(carried, decision, { carried: true });
  }

  const checksMap = new Map<string, FindingRecord>();
  for (const check of input.checks ?? []) {
    const incoming = cloneFinding(check);
    incoming.source = 'check';
    incoming.verified = true;
    const existing = checksMap.get(incoming.key);
    if (existing) {
      mergeInto(existing, incoming);
      existing.verified = true;
    } else {
      checksMap.set(incoming.key, incoming);
    }
  }

  for (const finding of checksMap.values()) {
    if (finding.severity === 'blocker') {
      add({
        finding,
        status: 'accepted',
        decision: null,
        previousDecision: null,
        autoAccepted: true,
        inherited: false,
        carried: false,
      });
      continue;
    }
    const decision = decisions[finding.key] ?? null;
    if (decision) {
      addWithDecision(finding, decision);
    } else {
      add({
        finding,
        status: statusWithoutDecision(finding),
        decision: null,
        previousDecision: null,
        autoAccepted: false,
        inherited: false,
        carried: false,
      });
    }
  }

  return {
    findings: result,
    pending,
    accepted,
    autoBlockers,
    hasAutoBlockers: autoBlockers > 0,
  };
}

export function isCleanRound(
  round: RoundRecord,
  decisions?: DecisionMap | DecisionsRecord | null,
): boolean {
  if (round.status !== 'finished') return false;
  if (!round.reviewers.every((reviewer) => reviewer.status === 'finished')) return false;
  const decisionMap = decisionMapOf(decisions);

  for (const finding of round.findings) {
    if (finding.severity !== 'blocker' && finding.severity !== 'major') continue;
    const verified = finding.source === 'check' ? true : finding.verified;
    if (!verified) continue;
    const decision = decisionMap[finding.key];
    if (decision && dismissalInherits(finding, decision)) continue;
    return false;
  }
  return true;
}

export interface ConvergenceResult {
  cleanRounds: number;
  roundsWithoutConvergence: number;
}

export function convergence(
  rounds: readonly RoundRecord[],
  decisions?: DecisionMap | DecisionsRecord | null,
): ConvergenceResult {
  const sequence = chronological(rounds).filter(
    (round) => round.mode === 'full' && round.status === 'finished',
  );
  const clean = sequence.map((round) => isCleanRound(round, decisions));

  let cleanRounds = 0;
  for (let index = clean.length - 1; index >= 0; index -= 1) {
    if (clean[index] === true) cleanRounds += 1;
    else break;
  }

  let lastConvergedIndex = -1;
  for (let index = 1; index < clean.length; index += 1) {
    if (clean[index - 1] === true && clean[index] === true) lastConvergedIndex = index;
  }

  return {
    cleanRounds,
    roundsWithoutConvergence:
      lastConvergedIndex === -1 ? sequence.length : sequence.length - 1 - lastConvergedIndex,
  };
}
