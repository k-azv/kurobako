import type { CanvasSerialQueue } from "@/lib/asyncQueue";
import type { Node } from "@/mygo";

export interface FlushableDraftController {
  flush(): Promise<void>;
  retry(): Promise<void>;
  discard(): Promise<void>;
  readonly snapshot: {
    readonly hasFailure: boolean;
    readonly failureError?: string;
  };
}

export interface CanvasSaveCoordinatorDependencies {
  queue: CanvasSerialQueue;
  saveTextBody: (nodeID: string, body: string) => Promise<Node>;
  flushPositions: () => Promise<void> | undefined;
  getDraftControllers: () => Iterable<FlushableDraftController>;
  isTaskLocked: (nodeID: string) => boolean;
  formatError: (cause: unknown) => string;
  onError: (message: string) => void;
  clearErrorIfCurrent: (message: string) => void;
  onTextSaved: (node: Node) => void;
  onTextRevisionChange: (nodeID: string) => void;
  debounceMs?: number;
}

interface TextFlushFailure {
  failed: boolean;
  cause?: unknown;
}

const defaultDebounceMs = 260;
const unsavedTextMessage = "文本内容仍有未保存的变更";

/**
 * 画布文本正文的日常保存，以及退出前文本、位置与草稿的保存顺序
 */
export class CanvasSaveCoordinator {
  private readonly dependencies: CanvasSaveCoordinatorDependencies;
  private readonly queue: CanvasSerialQueue;
  private readonly debounceMs: number;
  private readonly dirtyText = new Map<string, string>();
  private readonly textBodies = new Map<string, string>();
  private readonly textSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private textSaveError = "";

  constructor(dependencies: CanvasSaveCoordinatorDependencies) {
    this.dependencies = dependencies;
    this.queue = dependencies.queue;
    this.debounceMs = dependencies.debounceMs ?? defaultDebounceMs;
  }

  stageText(nodeID: string, body: string): void {
    if (this.dependencies.isTaskLocked(nodeID)) return;
    this.dirtyText.set(nodeID, body);
    this.textBodies.set(nodeID, body);
    this.dependencies.onTextRevisionChange(nodeID);
    this.clearTextTimer(nodeID);
    this.textSaveTimers.set(
      nodeID,
      setTimeout(() => {
        this.textSaveTimers.delete(nodeID);
        const latest = this.dirtyText.get(nodeID);
        if (latest === undefined) return;
        void this.queue.enqueue(() => this.saveText(nodeID, latest));
      }, this.debounceMs),
    );
  }

  flushTextAndWait(nodeID: string): Promise<void> {
    this.clearTextTimer(nodeID);
    const body = this.dirtyText.get(nodeID);
    if (body === undefined) return Promise.resolve();
    return this.queue.enqueue(() => this.saveText(nodeID, body), false);
  }

  flushText(nodeID: string): void {
    void this.flushTextAndWait(nodeID).catch((cause) => {
      this.reportTextSaveError(cause);
    });
  }

  setTextBodySnapshot(nodeID: string, body: string): void {
    this.textBodies.set(nodeID, body);
  }

  getTextBody(nodeID: string): string | undefined {
    return this.textBodies.get(nodeID);
  }

  invalidateCleanTextBody(nodeID: string): void {
    if (this.dirtyText.has(nodeID)) return;
    this.textBodies.delete(nodeID);
    this.dependencies.onTextRevisionChange(nodeID);
  }

  discardTextState(nodeID: string): void {
    this.clearTextTimer(nodeID);
    this.dirtyText.delete(nodeID);
    this.textBodies.delete(nodeID);
    this.dependencies.onTextRevisionChange(nodeID);
  }

  clearTimers(): void {
    for (const timer of this.textSaveTimers.values()) {
      clearTimeout(timer);
    }
    this.textSaveTimers.clear();
  }

  async flushPending(): Promise<void> {
    // 阶段顺序固定：文本与位置必须先于草稿控制器收尾，任一步失败都会阻断退出
    this.clearTimers();
    while (true) {
      await this.queue.waitTail();
      const pending = [...this.dirtyText.entries()];
      if (!pending.length) break;
      const failure = await this.flushTextBatch(pending);
      if (!failure.failed) continue;
      const cause = failure.cause ?? new Error(unsavedTextMessage);
      this.reportTextSaveError(cause);
      throw cause;
    }
    if (this.textSaveError) {
      this.dependencies.clearErrorIfCurrent(this.textSaveError);
      this.textSaveError = "";
    }
    await this.queue.waitTail();
    const positionFlush = this.dependencies.flushPositions();
    if (positionFlush) await positionFlush;
    const results = await Promise.allSettled(
      this.draftControllers().map((controller) => controller.flush()),
    );
    this.throwIfDraftFlushFailed(results);
  }

  isTrackedDraftFailure(text: string): boolean {
    return this.draftControllers().some(
      (controller) => controller.snapshot.hasFailure && controller.snapshot.failureError === text,
    );
  }

  async retryFailedDrafts(): Promise<void> {
    const failed = this.draftControllers().filter((controller) => controller.snapshot.hasFailure);
    const results = await Promise.allSettled(failed.map((controller) => controller.retry()));
    const failure = firstRejection(results);
    if (!failure) {
      this.dependencies.onError("");
      return;
    }
    const text = this.dependencies.formatError(failure.reason);
    this.dependencies.onError(this.isTrackedDraftFailure(text) ? "" : text);
  }

  async discardFailedDrafts(): Promise<void> {
    const failed = this.draftControllers().filter((controller) => controller.snapshot.hasFailure);
    await Promise.allSettled(failed.map((controller) => controller.discard()));
    this.dependencies.onError("");
  }

  private reportTextSaveError(cause: unknown): void {
    this.textSaveError = this.dependencies.formatError(cause);
    this.dependencies.onError(this.textSaveError);
  }

  private async saveText(nodeID: string, body: string): Promise<void> {
    const node = await this.dependencies.saveTextBody(nodeID, body);
    this.dependencies.onTextSaved(node);
    if (this.dirtyText.get(nodeID) === body) {
      this.dirtyText.delete(nodeID);
    }
  }

  private flushTextBatch(pending: Array<[string, string]>): Promise<TextFlushFailure> {
    return this.queue.enqueue(async () => {
      let failed = false;
      let cause: unknown;
      for (const [nodeID, body] of pending) {
        try {
          await this.saveText(nodeID, body);
        } catch (error) {
          failed = true;
          cause ??= error;
        }
      }
      return { failed, cause };
    }, false);
  }

  private throwIfDraftFlushFailed(results: PromiseSettledResult<void>[]): void {
    // allSettled 保持控制器枚举顺序，rejected 与 snapshot.hasFailure 分两轮判定
    const failure = firstRejection(results);
    if (failure) {
      const text = this.dependencies.formatError(failure.reason);
      this.dependencies.onError(this.isTrackedDraftFailure(text) ? "" : text);
      throw failure.reason;
    }
    const failedDraft = this.draftControllers().find(
      (controller) => controller.snapshot.hasFailure,
    );
    if (!failedDraft) return;
    const cause = new Error(failedDraft.snapshot.failureError ?? "");
    this.dependencies.onError(this.isTrackedDraftFailure(cause.message) ? "" : cause.message);
    throw cause;
  }

  private draftControllers(): FlushableDraftController[] {
    return [...this.dependencies.getDraftControllers()];
  }

  private clearTextTimer(nodeID: string): void {
    const timer = this.textSaveTimers.get(nodeID);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.textSaveTimers.delete(nodeID);
  }
}

function firstRejection<Value>(
  results: PromiseSettledResult<Value>[],
): PromiseRejectedResult | undefined {
  return results.find((result): result is PromiseRejectedResult => result.status === "rejected");
}
