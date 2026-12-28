import type { CanvasNode, NodeVersion } from "@/api/client";
import {
  discardFailedEntityWrite,
  retryFailedEntityWrites,
  type FailedEntityWrite,
} from "@/api/useEntityWriter";
import {
  buildSaveDesignSheetSource,
  collectDesignSheetItemsFromNodes,
} from "@/components/shared/designSheetDraft";
import type {
  CanvasOverlaySlotProps,
  ConfigApplicationReceipt,
  SaveDesignSheetSource,
  VersionApplyError,
  ViewerMedia,
  ViewerReceiptActionResult,
} from "@/components/shared/workspaceContracts";
import {
  configurationTaskActionFeedback,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
  type TaskActionNotice,
  type TaskUnit,
} from "@/lib/taskState";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export interface ViewerApplyFeedbackSource {
  readonly activeReceipt: ConfigApplicationReceipt | null;
  readonly undoingReceipt: boolean;
  readonly undoActiveReceipt: () => Promise<ViewerReceiptActionResult>;
  readonly versionApplyError: VersionApplyError | null;
  readonly reloadingVersionApplyError: boolean;
  readonly undoingVersionApplyError: boolean;
  readonly retryVersionApplyReload: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => Promise<ViewerReceiptActionResult>;
  readonly undoVersionApplyError: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => Promise<ViewerReceiptActionResult>;
}

export function projectViewerApplyFeedback(
  viewerNodeID: string | undefined,
  source: ViewerApplyFeedbackSource,
): CanvasOverlaySlotProps["versionApplyFeedback"] {
  return {
    activeReceipt:
      viewerNodeID && source.activeReceipt?.nodeID === viewerNodeID ? source.activeReceipt : null,
    undoingReceipt: source.undoingReceipt,
    onUndoReceipt: source.undoActiveReceipt,
    versionApplyError:
      viewerNodeID && source.versionApplyError?.nodeID === viewerNodeID
        ? source.versionApplyError
        : null,
    reloadingError: source.reloadingVersionApplyError,
    undoingError: source.undoingVersionApplyError,
    onRetryReload: source.retryVersionApplyReload,
    onUndoError: source.undoVersionApplyError,
  };
}

export function projectViewerMedia(
  viewer: ViewerMedia | null,
  nodes: readonly CanvasFlowNode[],
): ViewerMedia | null {
  if (!viewer?.nodeID) return viewer;
  const node = nodes.find((candidate) => candidate.id === viewer.nodeID);
  if (!node) return viewer;
  const selectedVersionID = node.data.selectedVersionID;
  const taskLocked = Boolean(node.data.taskLocked);
  if (viewer.selectedVersionID === selectedVersionID && Boolean(viewer.taskLocked) === taskLocked) {
    return viewer;
  }
  return { ...viewer, selectedVersionID, taskLocked };
}

export function projectViewerVersions(
  viewer: ViewerMedia | null,
  nodeID: string,
  versions: readonly NodeVersion[],
): ViewerMedia | null {
  if (!viewer || viewer.nodeID !== nodeID || viewer.versions === undefined) return viewer;
  if (
    viewer.versions.length === versions.length &&
    viewer.versions.every((version, index) => {
      const other = versions[index];
      return (
        version.id === other?.id &&
        version.task_id === other.task_id &&
        version.batch_id === other.batch_id &&
        version.batch_index === other.batch_index &&
        version.version_number === other.version_number &&
        version.output_asset_id === other.output_asset_id &&
        version.media?.media_url === other.media?.media_url
      );
    })
  ) {
    return viewer;
  }
  return { ...viewer, versions: [...versions] };
}

const EMPTY_LIBRARY_NODES: CanvasOverlaySlotProps["libraryCanvasNodes"] = [];

export function projectSelectedLibraryNode(
  libraryOpen: boolean,
  nodes: readonly CanvasFlowNode[],
): CanvasOverlaySlotProps["selectedLibraryNode"] {
  if (!libraryOpen) return undefined;
  const selected = nodes.filter((node) => node.selected);
  if (selected.length !== 1) return undefined;
  const match = selected[0]!;
  return {
    nodeID: match.id,
    type: match.type ?? "image",
    taskLocked: Boolean(match.data.taskLocked),
  };
}

export function projectLibraryCanvasNodes(
  libraryOpen: boolean,
  nodes: readonly CanvasFlowNode[],
): CanvasOverlaySlotProps["libraryCanvasNodes"] {
  if (!libraryOpen) return EMPTY_LIBRARY_NODES;
  return nodes.map((candidate) => ({
    id: candidate.id,
    type: candidate.type ?? "image",
    hasContent: Boolean(candidate.data.currentAssetID || candidate.data.media),
    taskLocked: Boolean(candidate.data.taskLocked),
  }));
}

export function withDismissedLengthTask(
  current: ReadonlySet<string>,
  latest: TaskUnit | undefined,
): ReadonlySet<string> {
  if (latest?.status !== "succeeded" || latest.finish_reason !== "length") return current;
  if (current.has(latest.id)) return current;
  const next = new Set(current);
  next.add(latest.id);
  return next;
}

export function projectEffectiveLatestTasks(
  latestUnitByNode: Map<string, TaskUnit>,
  dismissedLengthTaskIDs: ReadonlySet<string>,
): Map<string, TaskUnit> {
  if (dismissedLengthTaskIDs.size === 0) return latestUnitByNode;
  const next = new Map(latestUnitByNode);
  for (const [nodeID, unit] of next) {
    if (dismissedLengthTaskIDs.has(unit.id)) {
      next.set(nodeID, { ...unit, finish_reason: "" });
    }
  }
  return next;
}

export interface ProjectConfigurationTaskStateInput {
  readonly configurationNode: string | null;
  readonly taskView: ProjectTaskView;
  readonly effectiveLatestTaskByNode: ReadonlyMap<string, TaskUnit>;
  readonly pendingUnitActions: Readonly<Record<string, TaskAction>>;
  readonly unitActionErrors: Readonly<Record<string, TaskActionFailure>>;
  readonly unitActionNotices: Readonly<Record<string, TaskActionNotice>>;
}

export interface ProjectConfigurationTaskState {
  readonly activeTask: TaskUnit | undefined;
  readonly latestTask: TaskUnit | undefined;
  readonly failureTask: TaskUnit | null;
  readonly feedback: ReturnType<typeof configurationTaskActionFeedback>;
  readonly notice: TaskActionNotice | undefined;
}

export function projectConfigurationTaskState(
  input: ProjectConfigurationTaskStateInput,
): ProjectConfigurationTaskState {
  const { configurationNode, taskView, effectiveLatestTaskByNode } = input;
  const activeTask = configurationNode
    ? taskView.activeUnitByNode.get(configurationNode)
    : undefined;
  const latestTask = configurationNode
    ? effectiveLatestTaskByNode.get(configurationNode)
    : undefined;
  const displayTask = configurationNode
    ? taskView.nodeDisplayUnitByNode.get(configurationNode)
    : undefined;
  const failureTask = displayTask?.status === "failed" ? displayTask : null;
  const feedback = configurationTaskActionFeedback(
    configurationNode,
    taskView,
    input.pendingUnitActions,
    input.unitActionErrors,
  );
  const notice = feedback.unit ? input.unitActionNotices[feedback.unit.key] : undefined;
  return { activeTask, latestTask, failureTask, feedback, notice };
}

export function projectDetachedPromptFailures(
  configurationNode: string | null,
  failedEntityWrites: Readonly<Record<string, FailedEntityWrite>>,
  storeRecords: readonly CanvasNode[],
): FailedEntityWrite[] {
  const entries = Object.values(failedEntityWrites);
  if (entries.length === 0) return [];
  const liveIDs = new Set(storeRecords.map((record) => record.node.id));
  return entries.filter(
    (entry) => entry.entityID !== configurationNode && liveIDs.has(entry.entityID),
  );
}

export function retryDetachedPromptWrites(failures: readonly FailedEntityWrite[]): Promise<void> {
  return failures.length === 0
    ? Promise.resolve()
    : retryFailedEntityWrites(failures.map((entry) => entry.entityID));
}

export function discardDetachedPromptWrites(failures: readonly FailedEntityWrite[]): void {
  for (const entry of failures) discardFailedEntityWrite(entry.entityID);
}

export function projectSelectionDesignSheetSource(
  nodeIDs: readonly string[],
  nodes: readonly CanvasFlowNode[],
  nonce: number,
): SaveDesignSheetSource | null {
  const idSet = new Set(nodeIDs);
  const items = collectDesignSheetItemsFromNodes(nodes.filter((node) => idSet.has(node.id)));
  return buildSaveDesignSheetSource(`selection:${nonce}`, items);
}
