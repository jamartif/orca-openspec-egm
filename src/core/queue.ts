export const DEFAULT_MAX_CONCURRENT = 3;

export class LimiterAbortError extends Error {
  constructor(message = 'Aborted while waiting for a slot') {
    super(message);
    this.name = 'AbortError';
  }
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  settled: boolean;
}

/** Process-wide FIFO limiter for reviewer processes. */
export class Limiter {
  readonly limit: number;
  private activeCount = 0;
  private readonly queue: Waiter[] = [];

  constructor(limit: number = DEFAULT_MAX_CONCURRENT) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`Limiter limit must be a positive integer: ${String(limit)}`);
    }
    this.limit = limit;
  }

  get active(): number {
    return this.activeCount;
  }

  get waiting(): number {
    return this.queue.length;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new LimiterAbortError());
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        onAbort: undefined,
        settled: false,
      };
      if (signal) {
        const onAbort = (): void => {
          if (waiter.settled) return;
          waiter.settled = true;
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(new LimiterAbortError());
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (this.activeCount < this.limit) {
        this.start(waiter);
      } else {
        this.queue.push(waiter);
      }
    });
  }

  async run<T>(task: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await task();
    } finally {
      release();
    }
  }

  private start(waiter: Waiter): void {
    if (waiter.settled) return;
    waiter.settled = true;
    this.cleanup(waiter);
    this.activeCount += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.activeCount -= 1;
      this.drain();
    };
    waiter.resolve(release);
  }

  private cleanup(waiter: Waiter): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    waiter.onAbort = undefined;
  }

  private drain(): void {
    while (this.activeCount < this.limit && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next || next.settled) continue;
      this.start(next);
    }
  }
}

export function createLimiter(limit: number = DEFAULT_MAX_CONCURRENT): Limiter {
  return new Limiter(limit);
}

/** Shared by every review round and comparison in this process. */
export const sharedLimiter = new Limiter(DEFAULT_MAX_CONCURRENT);
