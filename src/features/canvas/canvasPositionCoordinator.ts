import type { CanvasSerialQueue } from "@/lib/asyncQueue";
import type { CanvasNode, Position } from "@/mygo";
import type { CanvasUndoHistory } from "./canvasUndoHistory";

interface PendingPosition {
  readonly position: Position;
  error?: string;
}

export interface CanvasPositionCoordinatorDependencies {
  queue: CanvasSerialQueue;
  undoHistory: CanvasUndoHistory;
  getRecords: () => readonly CanvasNode[];
  savePositions: (positions: Position[]) => Promise<void>;
  applySavedPositions: (positions: readonly Position[]) => void;
  formatError: (cause: unknown) => string;
  onError: (message: string) => void;
}

export class CanvasPositionCoordinator {
  // 每条待存记录的对象身份即该节点的修订。旧写入只能结算自身修订
  private readonly pending = new Map<string, PendingPosition>();

  constructor(private readonly dependencies: CanvasPositionCoordinatorDependencies) {}

  getPendingPosition(nodeID: string): Position | undefined {
    return this.pending.get(nodeID)?.position;
  }

  discardPosition(nodeID: string): void {
    if (this.pending.delete(nodeID)) this.publishError();
  }

  enqueueMove(positions: Position[]): Promise<void> {
    const entries = positions.map((position) => ({ position }));
    for (const entry of entries) this.pending.set(entry.position.id, entry);
    this.publishError();
    return this.dependencies.queue.enqueue(() => this.saveMove(entries), false);
  }

  retryFailedPositions(): Promise<void> {
    // 在队列内取最新失败修订，让先入队的撤销和移动先结算
    return this.dependencies.queue.enqueue(
      () => this.saveMove([...this.pending.values()].filter((entry) => entry.error)),
      false,
    );
  }

  flushPositions(): Promise<void> | undefined {
    if (this.firstFailure()) return this.retryFailedPositions();
    return undefined;
  }

  private async saveMove(entries: PendingPosition[]): Promise<void> {
    if (!entries.length) return;
    const positions = entries.map((entry) => entry.position);
    const ids = new Set(positions.map((position) => position.id));
    const before = this.dependencies
      .getRecords()
      .filter((record) => ids.has(record.node.id))
      .map((record) => ({ id: record.node.id, x: record.x, y: record.y, z_index: record.z_index }));
    try {
      await this.dependencies.savePositions(positions);
    } catch (cause) {
      const error = this.dependencies.formatError(cause);
      for (const entry of entries) {
        if (this.pending.get(entry.position.id) === entry) entry.error = error;
      }
      this.publishError();
      throw cause;
    }
    this.commitPositions(positions, entries);
    if (before.length) {
      this.dependencies.undoHistory.push(() => this.undoMove(before));
    }
  }

  private async undoMove(positions: Position[]): Promise<void> {
    // 撤销在同一队列内执行。已排在撤销之后的移动尚未失败，应保留其新修订
    const superseded = positions.flatMap(({ id }) => {
      const entry = this.pending.get(id);
      return entry?.error ? [entry] : [];
    });
    await this.dependencies.savePositions(positions);
    this.commitPositions(positions, superseded);
  }

  private commitPositions(positions: Position[], entries: PendingPosition[]): void {
    for (const entry of entries) {
      const id = entry.position.id;
      if (this.pending.get(id) === entry) this.pending.delete(id);
    }
    this.dependencies.applySavedPositions(positions);
    this.publishError();
  }

  private publishError(): void {
    this.dependencies.onError(this.firstFailure()?.error ?? "");
  }

  private firstFailure(): PendingPosition | undefined {
    return [...this.pending.values()].find((entry) => entry.error);
  }
}
