import type {
  ApplyVersionConfigResult,
  Node,
  NodeDraft,
  NodeVersion,
  SelectVersionResult,
} from "@/api/client";
import {
  isDraftPreviewConflict,
  type DraftOverwritePreview,
  type DraftPreviewBasis,
  type DraftPreviewPlan,
} from "@/features/configuration/draftOverwrite";
import type { DraftApplicationReceipt } from "@/features/configuration/DraftOverwriteDialog";
import { assertDraftPreviewCurrent } from "./draftOverwritePreview";

export interface CanvasVersionCoordinatorDependencies {
  isTaskLocked: (nodeID: string) => boolean;
  getNode: (nodeID: string) => Promise<Node>;
  selectNodeVersion: (nodeID: string, versionID: string) => Promise<Node>;
  selectNodeVersionWithConfig?: (
    nodeID: string,
    versionID: string,
    applyConfig: boolean,
  ) => Promise<SelectVersionResult>;
  applyVersionConfigToDraft: (
    nodeID: string,
    versionID: string,
    expectedRevision: number,
  ) => Promise<ApplyVersionConfigResult>;
  flushDraft?: (nodeID: string) => Promise<void>;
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
}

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

function formatAppliedMessage(result?: ApplyVersionConfigResult): string {
  const detail = result ? formatVersionApplyNotice(result) : "";
  return detail ? `已应用到草稿；${detail}` : "已应用到草稿";
}

export class CanvasVersionCoordinator {
  private readonly dependencies: CanvasVersionCoordinatorDependencies;

  constructor(dependencies: CanvasVersionCoordinatorDependencies) {
    this.dependencies = dependencies;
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
      const application = await this.applyConfiguration(nodeID, versionID, plan.basis);
      if (application.previewChanged) {
        continue;
      }
      if (application.outcome.status === "write-failed") return application.outcome;
      this.dependencies.onDraftApplied({ nodeID, label: "已应用生成版本配置" });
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
    const canSwitch = await this.canSwitchVersion(nodeID, version);
    if (!canSwitch) {
      return { apply: null };
    }
    try {
      await this.dependencies.selectNodeVersion(nodeID, version.id);
    } catch (cause) {
      throw new Error(this.dependencies.formatError(cause));
    }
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
    const canSwitch = await this.canSwitchVersion(nodeID, version);
    if (!canSwitch) {
      return { apply: null };
    }
    if (this.dependencies.flushDraft) {
      await this.dependencies.flushDraft(nodeID);
    }
    if (previewPlan) {
      await this.assertPreviewCurrent(nodeID, previewPlan.basis);
    }
    let outcome: VersionApplyOutcome;
    if (this.dependencies.selectNodeVersionWithConfig) {
      let switched: SelectVersionResult;
      try {
        switched = await this.dependencies.selectNodeVersionWithConfig(nodeID, version.id, true);
      } catch (cause) {
        if (isDraftPreviewConflict(cause)) {
          return {
            apply: {
              status: "preview-changed",
              message: "草稿已更新，请重新确认覆盖内容",
            },
          };
        }
        throw new Error(this.dependencies.formatError(cause));
      }
      outcome = {
        status: "applied",
        message: formatAppliedMessage(switched.apply_result),
      };
      this.dependencies.onDraftApplied({
        nodeID,
        label: `已应用 V${version.version_number} 配置到草稿`,
      });
    } else {
      try {
        await this.dependencies.selectNodeVersion(nodeID, version.id);
      } catch (cause) {
        throw new Error(this.dependencies.formatError(cause));
      }
      const application = await this.applyConfiguration(nodeID, version.id, previewPlan?.basis);
      outcome = application.outcome;
      if (outcome.status === "applied") {
        this.dependencies.onDraftApplied({
          nodeID,
          label: `已应用 V${version.version_number} 配置到草稿`,
        });
      }
    }
    try {
      await this.dependencies.reloadCanvas(nodeID);
    } catch (cause) {
      if (outcome.status === "applied") {
        outcome = {
          status: "reload-failed",
          message: `配置已写入草稿，但画布重读失败：${this.dependencies.formatError(cause)}`,
        };
      } else {
        this.dependencies.onError(this.dependencies.formatError(cause));
      }
    }
    return { apply: outcome };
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
    if (this.dependencies.flushDraft) {
      await this.dependencies.flushDraft(nodeID);
    }
    if (previewPlan) {
      await this.assertPreviewCurrent(nodeID, previewPlan.basis);
    }
    const application = await this.applyConfiguration(nodeID, version.id, previewPlan?.basis);
    if (application.outcome.status !== "applied") {
      return application.outcome;
    }
    this.dependencies.onDraftApplied({
      nodeID,
      label: `已重新应用 V${version.version_number} 配置到草稿`,
    });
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

  private async canSwitchVersion(nodeID: string, version: NodeVersion): Promise<boolean> {
    if (this.dependencies.isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    const before = await this.dependencies.getNode(nodeID);
    return before.selected_version_id !== version.id;
  }

  private async applyConfiguration(
    nodeID: string,
    versionID: string,
    basis?: DraftPreviewBasis,
  ): Promise<ConfigurationApplication> {
    try {
      if (this.dependencies.flushDraft) {
        await this.dependencies.flushDraft(nodeID);
      }
      if (basis) {
        await this.assertPreviewCurrent(nodeID, basis);
      }
      const expectedRevision =
        basis?.revision ?? (await this.dependencies.getNodeDraft(nodeID)).revision;
      const result = await this.dependencies.applyVersionConfigToDraft(
        nodeID,
        versionID,
        expectedRevision,
      );
      return {
        previewChanged: false,
        outcome: {
          status: "applied",
          message: formatAppliedMessage(result),
        },
      };
    } catch (cause) {
      if (isDraftPreviewConflict(cause)) {
        return {
          previewChanged: true,
          outcome: {
            status: "preview-changed",
            message: "草稿已更新，请重新确认覆盖内容",
          },
        };
      }
      return {
        previewChanged: false,
        outcome: {
          status: "write-failed",
          message: this.dependencies.formatError(cause),
        },
      };
    }
  }

  private async assertPreviewCurrent(nodeID: string, basis: DraftPreviewBasis): Promise<void> {
    await assertDraftPreviewCurrent(nodeID, basis, this.dependencies.getNodeDraft);
  }
}
