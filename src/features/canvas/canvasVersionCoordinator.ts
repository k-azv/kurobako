import type { CanvasUndoHistory } from "./canvasUndoHistory";
import type { ApplyVersionConfigResult, Node, NodeDraft, NodeVersion } from "@/mygo";

export interface VersionDraftController {
  readonly snapshot: {
    readonly failedUndoError?: string;
  };
  applyVersionConfig(
    execute: (expectedRevision: number) => Promise<{ draft: NodeDraft; notice: string }>,
    options?: { coupledToken?: string },
  ): Promise<{
    draft: NodeDraft;
    appliedRevision: number;
    notice: string;
    coupledTracked: boolean;
  }>;
  tryUndoCoupledApply(coupledToken: string): Promise<{
    reverted: boolean;
    skippedDueToIndependentEdit: boolean;
    error?: string;
  }>;
}

export interface CanvasVersionCoordinatorDependencies {
  undoHistory: CanvasUndoHistory;
  getDraftController: (nodeID: string) => VersionDraftController;
  isTaskLocked: (nodeID: string) => boolean;
  getNode: (nodeID: string) => Promise<Node>;
  selectNodeVersion: (nodeID: string, versionID: string) => Promise<Node>;
  setNodeContent: (nodeID: string, assetID: string) => Promise<Node>;
  applyVersionConfigToDraft: (
    nodeID: string,
    versionID: string,
    expectedRevision: number,
  ) => Promise<ApplyVersionConfigResult>;
  deleteGenerationVersion: (nodeID: string, versionID: string) => Promise<NodeVersion[]>;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  onCollapseVersionUI: (nodeID: string) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
  formatError: (cause: unknown) => string;
  now?: () => number;
}

interface SwitchUndoContext {
  nodeID: string;
  before: Node;
  version: NodeVersion;
  controller: VersionDraftController;
  // 由本次切换生成并只交给对应草稿控制器，撤销时复用同一 token 才能精确回退耦合应用
  coupledToken: string;
  coupled: boolean;
}

type PendingVersionSwitch = Omit<SwitchUndoContext, "coupled">;

interface ConfigurationApplication {
  coupled: boolean;
  error: string;
}

const taskLockedContentMessage = "节点存在未结束的生成任务，暂时无法修改内容";

export function formatVersionApplyNotice(result: ApplyVersionConfigResult): string {
  const skipped: string[] = [];
  if (result.skipped_removed_count > 0) {
    skipped.push(
      `${result.skipped_removed_count} 项已删除参考${versionSkipNames(
        result.skipped_removed_names,
      )}`,
    );
  }
  if (result.skipped_unwired_text_count > 0) {
    skipped.push(
      `${result.skipped_unwired_text_count} 项未连线文本输入${versionSkipNames(
        result.skipped_unwired_text_names,
      )}`,
    );
  }
  return skipped.length ? `已跳过 ${skipped.join("、")}` : "";
}

function versionSkipNames(names: string[]): string {
  return names.length ? `（${names.join("、")}）` : "";
}

/**
 * 生成版本操作协调器
 * 版本操作直接异步执行，配置应用仍由目标节点草稿控制器串行化；
 * 纯切换在 selectNodeVersion 完成后同步登记撤销项，排队中的 undo 只能先撤销本次切换
 */
export class CanvasVersionCoordinator {
  private readonly dependencies: CanvasVersionCoordinatorDependencies;
  private readonly now: () => number;

  constructor(dependencies: CanvasVersionCoordinatorDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? Date.now;
  }

  async applyVersionConfig(nodeID: string, versionID: string): Promise<string> {
    if (this.dependencies.isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    try {
      const applied = await this.applyVersionDraft(nodeID, versionID);
      await this.dependencies.reloadCanvas(nodeID);
      const notice = applied.notice ? `已应用到草稿；${applied.notice}` : "已应用到草稿";
      this.dependencies.onNotice(notice);
      return notice;
    } catch (cause) {
      throw new Error(this.dependencies.formatError(cause));
    }
  }

  async switchVersion(nodeID: string, version: NodeVersion): Promise<void> {
    const context = await this.beginVersionSwitch(nodeID, version);
    if (!context) return;
    try {
      await this.dependencies.selectNodeVersion(nodeID, version.id);
    } catch (cause) {
      throw new Error(this.dependencies.formatError(cause));
    }
    this.registerSwitchUndo(context, false);
    await this.dependencies.reloadCanvas(nodeID);
  }

  async switchVersionAndApplyConfig(nodeID: string, version: NodeVersion): Promise<void> {
    const context = await this.beginVersionSwitch(nodeID, version);
    if (!context) return;
    try {
      await this.dependencies.selectNodeVersion(nodeID, version.id);
    } catch (cause) {
      throw new Error(this.dependencies.formatError(cause));
    }
    const application = await this.applyConfiguration(nodeID, version.id, context.coupledToken);
    this.registerSwitchUndo(context, application.coupled);
    await this.dependencies.reloadCanvas(nodeID);
    if (application.error) {
      this.dependencies.onError(application.error);
    }
  }

  async deleteGenerationVersion(nodeID: string, versionID: string): Promise<void> {
    if (this.dependencies.isTaskLocked(nodeID)) {
      this.dependencies.onError(taskLockedContentMessage);
      return;
    }
    try {
      const remaining = await this.dependencies.deleteGenerationVersion(nodeID, versionID);
      if (remaining.length < 2) {
        this.dependencies.onCollapseVersionUI(nodeID);
      }
      await this.dependencies.reloadCanvas(nodeID);
    } catch (cause) {
      this.dependencies.onError(this.dependencies.formatError(cause));
    }
  }

  private applyVersionDraft(
    nodeID: string,
    versionID: string,
    options: { coupledToken?: string } = {},
  ) {
    return this.dependencies
      .getDraftController(nodeID)
      .applyVersionConfig(async (expectedRevision) => {
        const result = await this.dependencies.applyVersionConfigToDraft(
          nodeID,
          versionID,
          expectedRevision,
        );
        return {
          draft: result.draft,
          notice: formatVersionApplyNotice(result),
        };
      }, options);
  }

  private async beginVersionSwitch(
    nodeID: string,
    version: NodeVersion,
  ): Promise<PendingVersionSwitch | null> {
    if (this.dependencies.isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    const before = await this.dependencies.getNode(nodeID);
    if (before.selected_version_id === version.id) return null;
    return {
      nodeID,
      before,
      version,
      controller: this.dependencies.getDraftController(nodeID),
      coupledToken: `${nodeID}:switch:${version.id}:${this.now()}`,
    };
  }

  private registerSwitchUndo(context: PendingVersionSwitch, coupled: boolean): void {
    this.dependencies.undoHistory.push(this.switchUndoAction({ ...context, coupled }));
  }

  private async applyConfiguration(
    nodeID: string,
    versionID: string,
    coupledToken: string,
  ): Promise<ConfigurationApplication> {
    try {
      const applied = await this.applyVersionDraft(nodeID, versionID, { coupledToken });
      if (applied.notice) {
        this.dependencies.onNotice(applied.notice);
      }
      return { coupled: applied.coupledTracked, error: "" };
    } catch (cause) {
      return { coupled: false, error: this.dependencies.formatError(cause) };
    }
  }

  private switchUndoAction(context: SwitchUndoContext) {
    return async () => {
      const current = await this.dependencies.getNode(context.nodeID);
      // 仅当本次切换的版本仍是当前选用版本才回滚，避免覆盖之后的手动切换
      if (current.selected_version_id !== context.version.id) return;
      await this.restoreSelectedVersion(context.nodeID, context.before);
      await this.restoreCoupledDraft(context.controller, context.coupledToken, context.coupled);
      await this.dependencies.reloadCanvas(context.nodeID);
    };
  }

  private async restoreSelectedVersion(nodeID: string, before: Node): Promise<void> {
    if (before.selected_version_id) {
      try {
        await this.dependencies.selectNodeVersion(nodeID, before.selected_version_id);
      } catch (cause) {
        // 原版本不可恢复时按切换前的 current_asset_id 回退内容
        if (!before.current_asset_id) throw cause;
        await this.dependencies.setNodeContent(nodeID, before.current_asset_id);
      }
      return;
    }
    if (before.current_asset_id) {
      await this.dependencies.setNodeContent(nodeID, before.current_asset_id);
    }
  }

  private async restoreCoupledDraft(
    controller: VersionDraftController,
    coupledToken: string,
    coupled: boolean,
  ): Promise<void> {
    if (!coupled) return;
    const result = await controller.tryUndoCoupledApply(coupledToken);
    if (result.skippedDueToIndependentEdit) {
      this.dependencies.onNotice("已恢复选用版本，保留后续草稿修改");
    }
    if (result.error && controller.snapshot.failedUndoError !== result.error) {
      this.dependencies.onError(result.error);
    }
  }
}
