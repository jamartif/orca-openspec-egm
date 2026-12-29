import * as fs from 'node:fs';
import * as path from 'node:path';

export interface WatchBatch {
  /** Paths relative to `openspec/` (posix separators), or `''` when unknown. */
  paths: string[];
  openspecCreated: boolean;
}

export interface OpenSpecWatcherOptions {
  root: string;
  onBatch: (batch: WatchBatch) => void;
  debounceMs?: number;
  onError?: (error: unknown) => void;
}

export const WATCH_DEBOUNCE_MS = 300;

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function normalizeName(name: string | Buffer | null): string {
  if (name === null) return '';
  const text = Buffer.isBuffer(name) ? name.toString('utf8') : name;
  const normalized = text.replace(/\\/g, '/').replace(/^\.\//, '');
  return normalized === '.' ? '' : normalized;
}

export class OpenSpecWatcher {
  readonly root: string;
  readonly openspecDir: string;
  private readonly onBatch: (batch: WatchBatch) => void;
  private readonly debounceMs: number;
  private readonly onError: (error: unknown) => void;
  private rootWatcher: fs.FSWatcher | null = null;
  private openspecWatcher: fs.FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private pending = new Set<string>();
  private pendingCreated = false;
  private started = false;

  constructor(options: OpenSpecWatcherOptions) {
    this.root = path.resolve(options.root);
    this.openspecDir = path.join(this.root, 'openspec');
    this.onBatch = options.onBatch;
    this.debounceMs = options.debounceMs ?? WATCH_DEBOUNCE_MS;
    this.onError = options.onError ?? (() => undefined);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (isDirectory(this.openspecDir)) this.watchOpenSpec();
    else this.watchRoot();
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
    this.pendingCreated = false;
    this.closeWatchers();
  }

  private closeWatchers(): void {
    if (this.rootWatcher) {
      try {
        this.rootWatcher.close();
      } catch {
        // Already closed.
      }
      this.rootWatcher = null;
    }
    if (this.openspecWatcher) {
      try {
        this.openspecWatcher.close();
      } catch {
        // Already closed.
      }
      this.openspecWatcher = null;
    }
  }

  private watchRoot(): void {
    try {
      const watcher = fs.watch(this.root, { persistent: false }, (_event, filename) => {
        const name = normalizeName(filename);
        if (name !== '' && name !== 'openspec') return;
        if (isDirectory(this.openspecDir)) {
          this.watchOpenSpec();
          this.pendingCreated = true;
          this.schedule();
        }
      });
      watcher.on('error', (error) => this.onError(error));
      this.rootWatcher = watcher;
    } catch (error) {
      this.onError(error);
    }
  }

  private watchOpenSpec(): void {
    const previousRoot = this.rootWatcher;
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(this.openspecDir, { recursive: true, persistent: false }, (_event, filename) => {
        this.pending.add(normalizeName(filename));
        this.schedule();
      });
    } catch (error) {
      this.onError(error);
      return;
    }
    watcher.on('error', (error) => this.onError(error));
    this.openspecWatcher = watcher;
    if (previousRoot) {
      try {
        previousRoot.close();
      } catch {
        // Already closed.
      }
      this.rootWatcher = null;
    }
  }

  private schedule(): void {
    if (!this.started || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.started) return;
      const paths = [...this.pending];
      this.pending.clear();
      const created = this.pendingCreated;
      this.pendingCreated = false;
      if (paths.length === 0 && !created) return;
      this.onBatch({ paths, openspecCreated: created });
    }, this.debounceMs);
    this.timer.unref?.();
  }
}
