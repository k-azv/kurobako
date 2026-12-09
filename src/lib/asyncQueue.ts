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
