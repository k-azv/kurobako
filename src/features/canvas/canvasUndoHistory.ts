import type { CanvasSerialQueue } from "@/lib/asyncQueue";
import type { RestoreNodesResult } from "@/mygo";

export type CanvasUndoAction = () => Promise<void>;

export interface CanvasUndoHistoryDependencies {
  queue: CanvasSerialQueue;
  formatError: (cause: unknown) => string;
  onNotice: (message: string) => void;
}

const removedMaterialMessage = "素材已删除，无法撤销";

/**
 * 单一画布 LIFO 撤销历史
 * 撤销任务进入画布串行队列后才读取栈顶，普通失败保留条目，不可恢复素材失败消费条目
 */
export class CanvasUndoHistory {
  private stack: CanvasUndoAction[] = [];
  private readonly dependencies: CanvasUndoHistoryDependencies;

  constructor(dependencies: CanvasUndoHistoryDependencies) {
    this.dependencies = dependencies;
  }

  push(action: CanvasUndoAction): void {
    this.stack.push(action);
  }

  get size(): number {
    return this.stack.length;
  }

  undo(): Promise<void> {
    return this.dependencies.queue.enqueue(async () => {
      const entry = this.stack[this.stack.length - 1];
      if (!entry) return;
      try {
        await entry();
      } catch (cause) {
        const message = this.dependencies.formatError(cause);
        if (!message.includes(removedMaterialMessage)) {
          throw cause;
        }
        if (this.stack[this.stack.length - 1] === entry) {
          this.stack.pop();
        }
        this.dependencies.onNotice(removedMaterialMessage);
        return;
      }
      if (this.stack[this.stack.length - 1] === entry) {
        this.stack.pop();
      }
    });
  }
}

export function restoreSkipNotice(result: RestoreNodesResult): string {
  const skipped: string[] = [];
  if (result.skipped_node_count > 0) {
    skipped.push(`${result.skipped_node_count} 个节点`);
  }
  if (result.skipped_asset_count > 0) {
    skipped.push(`${result.skipped_asset_count} 个素材`);
  }
  if (result.skipped_version_count > 0) {
    skipped.push(`${result.skipped_version_count} 个版本`);
  }
  if (result.skipped_reference_count > 0) {
    skipped.push(`${result.skipped_reference_count} 条失效连线`);
  }
  return skipped.length ? `已恢复，跳过 ${skipped.join("、")}` : "";
}
