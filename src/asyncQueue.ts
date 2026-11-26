/**
 * 节点内异步操作的串行 FIFO 队列：任务按入队顺序依次执行，
 * 前序失败由各自调用方消费，不阻断后续排队任务
 */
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

/**
 * 异步竞态屏障：在后台冲突刷新或服务端写入期间阻止重入或过早读取；
 * 调用 enter() 取得的一次性释放回调必须由持有方在 finally 中释放
 */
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
