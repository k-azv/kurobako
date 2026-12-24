export interface Deferred<Value> {
  readonly promise: Promise<Value>;
  readonly resolve: undefined extends Value
    ? (value?: Value | PromiseLike<Value>) => void
    : (value: Value | PromiseLike<Value>) => void;
  readonly reject: (reason?: unknown) => void;
}

export function createDeferred<Value>(): Deferred<Value> {
  let resolve!: (value?: Value | PromiseLike<Value>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Value>((res, rej) => {
    resolve = res as (value?: Value | PromiseLike<Value>) => void;
    reject = rej;
  });
  return {
    promise,
    resolve: resolve as Deferred<Value>["resolve"],
    reject,
  };
}

export class KeyedBarrier {
  private readonly entries = new Map<string, Set<Promise<unknown>>>();

  has(key: string): boolean {
    const set = this.entries.get(key);
    return set !== undefined && set.size > 0;
  }

  track(key: string, promise: Promise<unknown>): void {
    let set = this.entries.get(key);
    if (!set) {
      set = new Set();
      this.entries.set(key, set);
    }
    set.add(promise);
    const cleanup = () => {
      set.delete(promise);
      if (set.size === 0 && this.entries.get(key) === set) {
        this.entries.delete(key);
      }
    };
    void promise.then(cleanup, cleanup);
  }

  async wait(key: string): Promise<void> {
    while (true) {
      const set = this.entries.get(key);
      if (!set || set.size === 0) return;
      await Promise.allSettled(Array.from(set));
    }
  }
}

export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly onError?: (error: unknown) => void) {}

  enqueue<Value>(task: () => Promise<Value>, reportError = true): Promise<Value> {
    const result = this.tail.then(task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    if (reportError) {
      void result.catch((cause) => this.onError?.(cause));
    }
    return result;
  }

  waitTail(): Promise<void> {
    return this.tail;
  }
}
