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
