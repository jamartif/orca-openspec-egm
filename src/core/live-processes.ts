import { lstat, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { killIfSame } from './process.ts';

export interface LiveProcessStorage {
  get(): Promise<string | null> | string | null;
  set(value: string): Promise<void> | void;
}

export interface LiveRecordRef {
  kind: 'round' | 'comparison';
  repoRoot: string;
  /** Round id, or capability/change identifier for comparisons. */
  id: string;
  change?: string;
  capability?: string;
}

export interface LiveProcessEntry {
  pid: number;
  startedAt: string;
  snapshotDirs: string[];
  record: LiveRecordRef;
}

export type OrphanOutcome = 'interrupted' | 'failed';

export interface RecoverOptions {
  tempRoot?: string;
  onRecord?: (ref: LiveRecordRef, outcome: OrphanOutcome) => Promise<void> | void;
}

export interface RecoveredRecord {
  record: LiveRecordRef;
  outcome: OrphanOutcome;
}

export interface RecoverResult {
  entries: LiveProcessEntry[];
  killed: LiveProcessEntry[];
  removedDirs: string[];
  skippedDirs: string[];
  records: RecoveredRecord[];
}

const SNAPSHOT_PREFIX = 'orca-openspec-egm-';
const STORAGE_VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEntry(value: unknown): LiveProcessEntry | null {
  if (!isRecord(value)) return null;
  const pid = value.pid;
  const startedAt = value.startedAt;
  const snapshotDirs = value.snapshotDirs;
  const record = value.record;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof startedAt !== 'string' || startedAt.length === 0) return null;
  if (!Array.isArray(snapshotDirs) || !snapshotDirs.every((dir) => typeof dir === 'string')) {
    return null;
  }
  if (!isRecord(record)) return null;
  if (record.kind !== 'round' && record.kind !== 'comparison') return null;
  if (typeof record.repoRoot !== 'string' || typeof record.id !== 'string') return null;
  if (record.id.length === 0 || record.repoRoot.length === 0) return null;
  if (record.change !== undefined && typeof record.change !== 'string') return null;
  if (record.capability !== undefined && typeof record.capability !== 'string') return null;
  const ref: LiveRecordRef = {
    kind: record.kind,
    repoRoot: record.repoRoot,
    id: record.id,
  };
  if (typeof record.change === 'string') ref.change = record.change;
  if (typeof record.capability === 'string') ref.capability = record.capability;
  return {
    pid,
    startedAt,
    snapshotDirs: [...snapshotDirs] as string[],
    record: ref,
  };
}

function parseList(raw: string | null): LiveProcessEntry[] {
  if (raw === null || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (Array.isArray(parsed)) {
    return parsed.map(parseEntry).filter((entry): entry is LiveProcessEntry => entry !== null);
  }
  if (!isRecord(parsed) || parsed.version !== STORAGE_VERSION || !Array.isArray(parsed.processes)) {
    return [];
  }
  return parsed.processes
    .map(parseEntry)
    .filter((entry): entry is LiveProcessEntry => entry !== null);
}

function entryKey(entry: { pid: number; startedAt: string }): string {
  return `${String(entry.pid)}\0${entry.startedAt}`;
}

function recordKey(ref: LiveRecordRef): string {
  return [ref.kind, ref.repoRoot, ref.id, ref.change ?? '', ref.capability ?? ''].join('\0');
}

async function isSafeSnapshotDir(dir: string, tempRoot: string): Promise<boolean> {
  if (typeof dir !== 'string' || dir.length === 0) return false;
  const resolved = path.resolve(dir);
  const base = path.basename(resolved);
  if (!base.startsWith(SNAPSHOT_PREFIX)) return false;

  const rootResolved = path.resolve(tempRoot);
  let rootReal: string;
  try {
    rootReal = await realpath(rootResolved);
  } catch {
    rootReal = rootResolved;
  }

  const parentResolved = path.dirname(resolved);
  if (parentResolved !== rootResolved) {
    let parentReal: string | null = null;
    try {
      parentReal = await realpath(parentResolved);
    } catch {
      parentReal = null;
    }
    if (parentReal === null || parentReal !== rootReal) return false;
  }

  try {
    const info = await lstat(resolved);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
  } catch {
    return false;
  }
  return true;
}

export class LiveProcessRegistry {
  private readonly storage: LiveProcessStorage;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(storage: LiveProcessStorage) {
    this.storage = storage;
  }

  list(): Promise<LiveProcessEntry[]> {
    return this.enqueue(async () => {
      const raw = await this.storage.get();
      return parseList(raw);
    });
  }

  add(entry: LiveProcessEntry): Promise<void> {
    return this.enqueue(async () => {
      const entries = parseList(await this.storage.get());
      const key = entryKey(entry);
      const next = entries.filter((item) => entryKey(item) !== key);
      next.push({
        pid: entry.pid,
        startedAt: entry.startedAt,
        snapshotDirs: [...entry.snapshotDirs],
        record: { ...entry.record },
      });
      await this.storage.set(JSON.stringify({ version: STORAGE_VERSION, processes: next }));
    });
  }

  remove(pid: number, startedAt: string): Promise<void> {
    return this.enqueue(async () => {
      const entries = parseList(await this.storage.get());
      const key = entryKey({ pid, startedAt });
      const next = entries.filter((item) => entryKey(item) !== key);
      if (next.length === entries.length) return;
      await this.storage.set(JSON.stringify({ version: STORAGE_VERSION, processes: next }));
    });
  }

  recover(options: RecoverOptions = {}): Promise<RecoverResult> {
    return this.enqueue(async () => {
      const entries = parseList(await this.storage.get());
      const tempRoot = options.tempRoot ?? os.tmpdir();
      const killed: LiveProcessEntry[] = [];
      const removedDirs: string[] = [];
      const skippedDirs: string[] = [];
      const records: RecoveredRecord[] = [];
      const seenRecords = new Map<string, OrphanOutcome>();
      const failedRecords = new Set<string>();
      let firstError: unknown = null;

      for (const entry of entries) {
        let alive = false;
        try {
          alive = await killIfSame(entry.pid, entry.startedAt);
        } catch {
          alive = false;
        }
        if (alive) killed.push(entry);

        for (const dir of entry.snapshotDirs) {
          if (await isSafeSnapshotDir(dir, tempRoot)) {
            try {
              await rm(path.resolve(dir), { recursive: true, force: true });
              removedDirs.push(dir);
            } catch {
              skippedDirs.push(dir);
            }
          } else {
            skippedDirs.push(dir);
          }
        }

        const key = recordKey(entry.record);
        const known = seenRecords.get(key);
        if (known === undefined && !failedRecords.has(key)) {
          const outcome: OrphanOutcome = entry.record.kind === 'round' ? 'interrupted' : 'failed';
          try {
            if (options.onRecord) await options.onRecord(entry.record, outcome);
            seenRecords.set(key, outcome);
            records.push({ record: { ...entry.record }, outcome });
          } catch (error) {
            failedRecords.add(key);
            if (firstError === null) firstError = error;
          }
        } else if (known !== undefined) {
          // The record was already reported by an earlier entry of the same round.
        } else if (failedRecords.has(key)) {
          if (firstError === null) firstError = new Error('Failed to mark orphan record');
        }
      }

      const remaining = failedRecords.size === 0
        ? []
        : entries.filter((entry) => failedRecords.has(recordKey(entry.record)));
      await this.storage.set(
        JSON.stringify({ version: STORAGE_VERSION, processes: remaining }),
      );

      if (firstError !== null) throw firstError;
      return {
        entries,
        killed,
        removedDirs,
        skippedDirs,
        records,
      };
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.chain.then(operation, operation);
    this.chain = next.catch(() => undefined);
    return next;
  }
}
