export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue<Value>(task: () => Promise<Value>): Promise<Value> {
    const result = this.tail.catch(() => {}).then(task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export class CanvasSerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly onError?: (error: unknown) => void) {}

  enqueue<Value>(work: () => Promise<Value>, reportError = true): Promise<Value> {
    const next = this.tail.then(work);
    this.tail = next.catch(() => {});
    if (reportError) {
      void next.catch((cause) => this.onError?.(cause));
    }
    return next;
  }

  waitTail(): Promise<unknown> {
    return this.tail;
  }
}

/** enter() 返回的一次性释放回调必须由持有方在 finally 中调用 */
export class AsyncBarrier {
  private activePromise: Promise<void> | null = null;
  private activeCount = 0;
  private releaseCurrent: (() => void) | null = null;

  get isActive(): boolean {
    return this.activeCount > 0;
  }

  get current(): Promise<void> | null {
    return this.activePromise;
  }

  enter(): () => void {
    this.activeCount += 1;
    if (!this.activePromise) {
      this.activePromise = new Promise<void>((resolve) => {
        this.releaseCurrent = resolve;
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (this.activeCount === 0) {
        const release = this.releaseCurrent;
        this.activePromise = null;
        this.releaseCurrent = null;
        release?.();
      }
    };
  }
}
