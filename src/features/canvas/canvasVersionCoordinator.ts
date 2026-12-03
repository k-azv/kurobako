import type { CanvasUndoHistory } from "./canvasUndoHistory";
import type { ApplyVersionConfigResult, Node, NodeDraft, NodeVersion } from "@/mygo";
import type {
  DraftPreviewBasis,
  DraftPreviewPlan,
  DraftOverwritePreview,
} from "@/features/configuration/draftOverwrite";
import type { DraftApplicationReceipt } from "@/features/configuration/DraftApplyNotice";
import { isDraftPreviewConflict } from "@/features/configuration/draftControllerTypes";
import { assertDraftPreviewCurrent } from "./draftOverwritePreview";

export interface VersionDraftController {
  readonly snapshot: {
    readonly failedUndoError?: string;
  };
  applyVersionConfig(
    execute: (expectedRevision: number) => Promise<{ draft: NodeDraft; notice: string }>,
    options?: { coupledToken?: string; expectedRevision?: number },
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
  listNodeVersions: (nodeID: string) => Promise<NodeVersion[]>;
  deleteGenerationVersion: (nodeID: string, versionID: string) => Promise<NodeVersion[]>;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  onCollapseVersionUI: (nodeID: string) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
  formatError: (cause: unknown) => string;
  previewVersionConfig: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  getNodeDraft: (nodeID: string) => Promise<NodeDraft>;
  confirmDraftOverwrite: (preview: DraftOverwritePreview) => Promise<boolean>;
  onDraftApplied: (receipt: DraftApplicationReceipt) => void;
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

export type VersionApplyOutcome =
  | { status: "applied"; message: string }
  | { status: "write-failed"; message: string }
  | { status: "reload-failed"; message: string }
  | { status: "preview-changed"; message: string }
  | { status: "cancelled"; message: string };

export interface VersionSwitchResult {
  apply: VersionApplyOutcome | null;
}

export interface VersionDeleteResult {
  remaining: NodeVersion[];
  collapsed: boolean;
}

interface ConfigurationApplication {
  outcome: VersionApplyOutcome;
  coupledTracked: boolean;
  previewChanged: boolean;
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
 * 预览、实时草稿、覆盖确认与撤销回执是配置应用的生产依赖，切换与删除路径不触发草稿写入
 */
export class CanvasVersionCoordinator {
  private readonly dependencies: CanvasVersionCoordinatorDependencies;
  private readonly now: () => number;
  private applicationSequence = 0;

  constructor(dependencies: CanvasVersionCoordinatorDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? Date.now;
  }

  async applyVersionConfig(nodeID: string, versionID: string): Promise<VersionApplyOutcome> {
    if (this.dependencies.isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    while (true) {
      let plan: DraftPreviewPlan;
      try {
        plan = await this.dependencies.previewVersionConfig(nodeID, versionID);
      } catch (cause) {
        return {
          status: "write-failed",
          message: `无法生成草稿差异预览：${this.dependencies.formatError(cause)}`,
        };
      }
      if (plan.preview) {
        const confirmed = await this.dependencies.confirmDraftOverwrite(plan.preview);
        if (!confirmed) {
          return { status: "cancelled", message: "已取消应用配置" };
        }
      }
      // 每次重新确认都生成新 token；重试保留分步结果，不能复用已失效的应用记录
      const token = this.applicationToken(nodeID, "version");
      const application = await this.applyConfiguration(nodeID, versionID, token, plan.basis);
      if (application.previewChanged) {
        continue;
      }
      if (application.outcome.status === "write-failed") return application.outcome;
      this.reportDraftApplied(nodeID, token, application.coupledTracked, "已应用生成版本配置");
      try {
        await this.dependencies.reloadCanvas(nodeID);
      } catch (cause) {
        return {
          status: "reload-failed",
          message: `配置已写入草稿，但画布重读失败：${this.dependencies.formatError(cause)}`,
        };
      }
      this.dependencies.onNotice(application.outcome.message);
      return application.outcome;
    }
  }

  async switchVersion(nodeID: string, version: NodeVersion): Promise<VersionSwitchResult> {
    const context = await this.beginVersionSwitch(nodeID, version);
    if (!context) {
      return { apply: null };
    }
    try {
      await this.dependencies.selectNodeVersion(nodeID, version.id);
    } catch (cause) {
      throw new Error(this.dependencies.formatError(cause));
    }
    this.registerSwitchUndo(context, false);
    try {
      await this.dependencies.reloadCanvas(nodeID);
    } catch (cause) {
      return {
        apply: {
          status: "reload-failed",
          message: `版本已选用，但画布重读失败：${this.dependencies.formatError(cause)}`,
        },
      };
    }
    return { apply: null };
  }

  async switchVersionAndApplyConfig(
    nodeID: string,
    version: NodeVersion,
    previewPlan?: DraftPreviewPlan,
  ): Promise<VersionSwitchResult> {
    const context = await this.beginVersionSwitch(nodeID, version);
    if (!context) {
      return { apply: null };
    }
    if (previewPlan) {
      await this.assertPreviewCurrent(nodeID, previewPlan.basis);
    }
    try {
      await this.dependencies.selectNodeVersion(nodeID, version.id);
    } catch (cause) {
      throw new Error(this.dependencies.formatError(cause));
    }
    let application = await this.applyConfiguration(
      nodeID,
      version.id,
      context.coupledToken,
      previewPlan?.basis,
    );
    this.registerSwitchUndo(context, application.coupledTracked);
    this.reportDraftApplied(
      nodeID,
      context.coupledToken,
      application.coupledTracked,
      `已应用 V${version.version_number} 配置到草稿`,
    );
    try {
      await this.dependencies.reloadCanvas(nodeID);
    } catch (cause) {
      if (application.outcome.status === "applied") {
        application = {
          ...application,
          outcome: {
            status: "reload-failed",
            message: `配置已写入草稿，但画布重读失败：${this.dependencies.formatError(cause)}`,
          },
        };
      } else {
        this.dependencies.onError(this.dependencies.formatError(cause));
      }
    }
    return { apply: application.outcome };
  }

  async retryVersionConfig(
    nodeID: string,
    version: NodeVersion,
    previewPlan?: DraftPreviewPlan,
  ): Promise<VersionApplyOutcome> {
    if (this.dependencies.isTaskLocked(nodeID)) {
      return { status: "write-failed", message: taskLockedContentMessage };
    }
    let current: Node;
    try {
      current = await this.dependencies.getNode(nodeID);
    } catch (cause) {
      return { status: "write-failed", message: this.dependencies.formatError(cause) };
    }
    if (current.selected_version_id !== version.id) {
      return {
        status: "write-failed",
        message: "当前选用版本已变化，无法继续应用该版本配置",
      };
    }
    if (previewPlan) {
      await this.assertPreviewCurrent(nodeID, previewPlan.basis);
    }
    const controller = this.dependencies.getDraftController(nodeID);
    const coupledToken = `${nodeID}:retry:${version.id}:${this.now()}`;
    let applied: Awaited<ReturnType<CanvasVersionCoordinator["applyVersionDraft"]>>;
    try {
      applied = await this.applyVersionDraft(nodeID, version.id, {
        coupledToken,
        expectedRevision: previewPlan?.basis.revision,
        basis: previewPlan?.basis,
      });
    } catch (cause) {
      if (isDraftPreviewConflict(cause)) {
        return {
          status: "preview-changed",
          message: "草稿已更新，请重新确认覆盖内容",
        };
      }
      return { status: "write-failed", message: this.dependencies.formatError(cause) };
    }
    if (applied.coupledTracked) {
      this.registerDraftApplicationUndo(nodeID, controller, coupledToken);
      this.reportDraftApplied(
        nodeID,
        coupledToken,
        true,
        `已重新应用 V${version.version_number} 配置到草稿`,
      );
    }
    try {
      await this.dependencies.reloadCanvas(nodeID);
    } catch (cause) {
      return {
        status: "reload-failed",
        message: `配置已写入草稿，但画布重读失败：${this.dependencies.formatError(cause)}`,
      };
    }
    const outcome: VersionApplyOutcome = {
      status: "applied",
      message: applied.notice ? `已应用到草稿；${applied.notice}` : "已应用到草稿",
    };
    this.dependencies.onNotice(outcome.message);
    return outcome;
  }

  async retryVersionCanvasReload(nodeID: string): Promise<VersionApplyOutcome> {
    try {
      await this.dependencies.reloadCanvas(nodeID);
      return { status: "applied", message: "已重新读取画布" };
    } catch (cause) {
      return {
        status: "reload-failed",
        message: `画布重读失败：${this.dependencies.formatError(cause)}`,
      };
    }
  }

  async deleteGenerationVersion(nodeID: string, versionID: string): Promise<VersionDeleteResult> {
    if (this.dependencies.isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    let node: Node;
    try {
      node = await this.dependencies.getNode(nodeID);
    } catch (cause) {
      throw new Error(this.dependencies.formatError(cause));
    }
    if (node.selected_version_id === versionID) {
      throw new Error("当前选用的生成版本不能删除");
    }
    let versions: NodeVersion[];
    try {
      versions = await this.dependencies.listNodeVersions(nodeID);
    } catch (cause) {
      throw new Error(this.dependencies.formatError(cause));
    }
    if (!versions.some((version) => version.id === versionID)) {
      throw new Error("该生成版本已不存在，请刷新后重试");
    }
    let remaining: NodeVersion[];
    try {
      remaining = await this.dependencies.deleteGenerationVersion(nodeID, versionID);
    } catch (cause) {
      throw new Error(this.dependencies.formatError(cause));
    }
    const collapsed = remaining.length < 2;
    if (collapsed) {
      this.dependencies.onCollapseVersionUI(nodeID);
    }
    try {
      await this.dependencies.reloadCanvas(nodeID);
    } catch (cause) {
      this.dependencies.onError(this.dependencies.formatError(cause));
    }
    return { remaining, collapsed };
  }

  private applyVersionDraft(
    nodeID: string,
    versionID: string,
    options: {
      coupledToken?: string;
      expectedRevision?: number;
      basis?: DraftPreviewBasis;
    } = {},
  ) {
    return this.dependencies
      .getDraftController(nodeID)
      .applyVersionConfig(async (expectedRevision) => {
        if (options.basis) {
          await assertDraftPreviewCurrent(nodeID, options.basis, this.dependencies.getNodeDraft);
        }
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
    coupledToken?: string,
    basis?: DraftPreviewBasis,
  ): Promise<ConfigurationApplication> {
    try {
      const applied = await this.applyVersionDraft(nodeID, versionID, {
        coupledToken,
        expectedRevision: basis?.revision,
        basis,
      });
      return {
        coupledTracked: applied.coupledTracked,
        previewChanged: false,
        outcome: {
          status: "applied",
          message: applied.notice ? `已应用到草稿；${applied.notice}` : "已应用到草稿",
        },
      };
    } catch (cause) {
      if (isDraftPreviewConflict(cause)) {
        return {
          coupledTracked: false,
          previewChanged: true,
          outcome: {
            status: "preview-changed",
            message: "草稿已更新，请重新确认覆盖内容",
          },
        };
      }
      return {
        coupledTracked: false,
        previewChanged: false,
        outcome: {
          status: "write-failed",
          message: this.dependencies.formatError(cause),
        },
      };
    }
  }

  private registerDraftApplicationUndo(
    nodeID: string,
    controller: VersionDraftController,
    coupledToken: string,
  ): void {
    this.dependencies.undoHistory.push(async () => {
      const result = await controller.tryUndoCoupledApply(coupledToken);
      if (result.skippedDueToIndependentEdit) {
        this.dependencies.onNotice("草稿已有后续修改，未撤销本次应用");
      }
      if (result.error && controller.snapshot.failedUndoError !== result.error) {
        this.dependencies.onError(result.error);
      }
      await this.dependencies.reloadCanvas(nodeID);
    });
  }

  private applicationToken(nodeID: string, source: string): string {
    return `${nodeID}:application:${source}:${this.now()}:${++this.applicationSequence}`;
  }

  private reportDraftApplied(
    nodeID: string,
    token: string | undefined,
    coupledTracked: boolean,
    label: string,
  ): void {
    // 只有本次服务端应用仍可撤销时才显示回执，避免后续编辑后误撤
    if (!token || !coupledTracked) return;
    this.dependencies.onDraftApplied({ nodeID, token, label });
  }

  private async assertPreviewCurrent(nodeID: string, basis: DraftPreviewBasis): Promise<void> {
    await assertDraftPreviewCurrent(nodeID, basis, this.dependencies.getNodeDraft);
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
