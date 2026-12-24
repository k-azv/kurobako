import {
  api,
  type ApplyVersionConfigResult,
  type ConfigOverwriteBasis,
  type CreateCanvasNodeFromVersionResult,
  type Node,
  type NodeConfig,
  type NodeVersion,
  type NodeVersionPreview,
  type SelectVersionResult,
} from "@/api/client";
import { flushEntityWriter } from "@/api/useEntityWriter";
import {
  formatReceiptSkippedSummary,
  receiptSkippedFromApplyResult,
} from "@/components/shared/configReceipt";
import {
  createBranchVersionFeedback,
  formatVersionBranchError,
  formatVersionBranchFeedback,
  formatVersionBranchReloadFailed,
  shouldShowBranchCanvasNotice,
  type BranchVersionOptions,
  type VersionBranchOutcome,
} from "@/components/shared/versionBranchFeedback";
import type {
  CanvasNoticeOptions,
  CanvasNoticeTarget,
  ConfigApplicationReceipt,
  ConfigApplicationReceiptKind,
  VersionApplyError,
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionKind,
  VersionSwitchResult,
} from "@/components/shared/workspaceContracts";
import {
  createConfigPreviewChangedError,
  formatCanvasReloadFailedMessage,
  isConfigPreviewConflict,
  toConfigOverwriteDialogPreview,
  type ConfigOverwritePreview,
  type ConfigPreviewPlan,
} from "@/lib/configOverwrite";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { canvasStore } from "./canvasStore";
import type { FlowInstance } from "./projectAssetPlacement";
import {
  computeCenteredBranchDropPosition,
  computeRightSideBranchPosition,
  deriveVersionNodeSize,
  resolveCanvasObstacleBox,
} from "./versionBranchPlacement";

export type { VersionApplyOutcome };

export async function previewVersionConfig(
  nodeID: string,
  versionID: string,
): Promise<ConfigPreviewPlan> {
  await flushEntityWriter(nodeID);
  const result = await api.nodes.previewConfigOverwrite(nodeID, {
    kind: "version",
    version_id: versionID,
  });
  return {
    basis: result.basis,
    ...(result.version_number !== undefined ? { versionNumber: result.version_number } : {}),
    preview: result.needs_confirm ? toConfigOverwriteDialogPreview(result) : null,
  };
}

export async function previewSavedPromptConfig(
  nodeID: string,
  savedPromptID: string,
): Promise<ConfigPreviewPlan> {
  await flushEntityWriter(nodeID);
  const result = await api.nodes.previewConfigOverwrite(nodeID, {
    kind: "saved_prompt",
    saved_prompt_id: savedPromptID,
  });
  return {
    basis: result.basis,
    preview: result.needs_confirm ? toConfigOverwriteDialogPreview(result) : null,
  };
}

export interface CanvasVersionOperationsDeps {
  projectID: string;
  getFlow: () => FlowInstance | null;
  enqueue: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  isTaskLocked: (nodeID: string) => boolean;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  onCollapseVersionUI: (nodeID: string) => void;
  onNotice: (message: string, target?: CanvasNoticeTarget, options?: CanvasNoticeOptions) => void;
  onError: (message: string) => void;
  confirmConfigOverwrite: (preview: ConfigOverwritePreview) => Promise<boolean>;
  onConfigApplied: (receipt: ConfigApplicationReceipt) => void;
  onVersionApplyError?: (error: VersionApplyError) => void;
  onClearVersionApplyError?: (nodeID: string) => void;
  onVersionSwitched?: (nodeID: string, version: NodeVersion) => void;
  allocateCommitSeq?: () => number;
  formatError?: (cause: unknown) => string;
  flushConfig?: (nodeID: string) => Promise<void>;
  previewVersionConfig?: (nodeID: string, versionID: string) => Promise<ConfigPreviewPlan>;
  getNode?: (nodeID: string) => Promise<Node>;
  selectNodeVersion?: (nodeID: string, versionID: string) => Promise<Node>;
  selectNodeVersionWithConfig?: (
    nodeID: string,
    versionID: string,
    applyConfig: boolean,
    expectedConfigRevision: number,
    expectedWireSignature: string,
  ) => Promise<SelectVersionResult>;
  applyVersionConfig?: (
    nodeID: string,
    versionID: string,
    expectedRevision: number,
    expectedWireSignature: string,
    expectedSelectedVersionID: string,
  ) => Promise<ApplyVersionConfigResult>;
  getNodeConfig?: (nodeID: string) => Promise<NodeConfig>;
  listNodeVersions?: (nodeID: string) => Promise<NodeVersion[]>;
  deleteGenerationVersion?: (nodeID: string, versionID: string) => Promise<NodeVersion[]>;
  onSyncNodeVersions?: (
    nodeID: string,
    versionCount: number,
    versionPreviews: NodeVersionPreview[] | undefined,
  ) => void;
}

export function formatVersionApplyNotice(result: ApplyVersionConfigResult): string {
  return formatReceiptSkippedSummary(receiptSkippedFromApplyResult(result));
}

function formatAppliedMessage(result?: ApplyVersionConfigResult): string {
  const detail = result ? formatVersionApplyNotice(result) : "";
  return detail
    ? activeMessages().canvasConfigAppliedWithDetail(detail)
    : activeMessages().canvasConfigApplied();
}

function buildVersionConfigReceipt(options: {
  kind: Extract<ConfigApplicationReceiptKind, "apply-config-only" | "switch-version-with-config">;
  nodeID: string;
  versionID?: string;
  versionNumber: number | undefined;
  commitSeq: number;
  source?: { undo_command_id?: string };
  applyResult?: ApplyVersionConfigResult;
}): ConfigApplicationReceipt {
  const { kind, nodeID, versionID, versionNumber, commitSeq, source, applyResult } = options;
  const undoCommandID = source?.undo_command_id || undefined;
  const skipped = receiptSkippedFromApplyResult(applyResult);
  return {
    kind,
    nodeID,
    ...(versionID ? { versionID } : {}),
    ...(versionNumber !== undefined ? { versionNumber } : {}),
    commitSeq,
    ...(skipped ? { skipped } : {}),
    ...(undoCommandID ? { undoCommandID } : {}),
  };
}

function buildNodeVersionPreviews(
  nodeType: string,
  remaining: readonly NodeVersion[],
): NodeVersionPreview[] | undefined {
  if ((nodeType !== "image" && nodeType !== "video") || remaining.length < 2) {
    return undefined;
  }
  return [...remaining]
    .sort((left, right) => {
      if (left.version_number !== right.version_number) {
        return left.version_number - right.version_number;
      }
      return left.created_at - right.created_at;
    })
    .slice(-3)
    .map((version) => ({
      id: version.id,
      version_number: version.version_number,
      ...(version.media ? { media: version.media } : {}),
    }));
}

function defaultFormatError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().canvasMediaOperationFailed());
}

export interface CanvasVersionOperations {
  previewVersionConfig: (nodeID: string, versionID: string) => Promise<ConfigPreviewPlan>;
  applyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  switchVersion: (nodeID: string, version: NodeVersion) => Promise<VersionSwitchResult>;
  switchVersionAndApplyConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: ConfigPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  retryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: ConfigPreviewPlan,
  ) => Promise<VersionApplyOutcome>;
  retryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
  branchVersionToNode: (
    sourceNodeID: string,
    version: NodeVersion,
    options: BranchVersionOptions,
  ) => Promise<VersionBranchOutcome>;
  deleteGenerationVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
}

export function createCanvasVersionOperations(
  deps: CanvasVersionOperationsDeps,
): CanvasVersionOperations {
  const formatError = deps.formatError ?? defaultFormatError;
  const flushConfig = deps.flushConfig ?? flushEntityWriter;
  const previewConfig = deps.previewVersionConfig ?? previewVersionConfig;
  const getNode = deps.getNode ?? ((id: string) => api.nodes.getNode(id));
  const selectNodeVersion =
    deps.selectNodeVersion ??
    ((id: string, versionID: string) => api.nodes.selectNodeVersion(id, versionID));
  const selectNodeVersionWithConfig =
    deps.selectNodeVersionWithConfig ??
    ((
      id: string,
      versionID: string,
      applyConfig: boolean,
      expectedConfigRevision: number,
      expectedWireSignature: string,
    ) =>
      api.nodes.selectNodeVersionWithConfig(
        id,
        versionID,
        applyConfig,
        expectedConfigRevision,
        expectedWireSignature,
      ));
  const applyVersionConfig =
    deps.applyVersionConfig ??
    ((
      id: string,
      versionID: string,
      expectedRevision: number,
      expectedWireSignature: string,
      expectedSelectedVersionID: string,
    ) =>
      api.nodes.applyVersionConfig(
        id,
        versionID,
        expectedRevision,
        expectedWireSignature,
        expectedSelectedVersionID,
      ));
  const listNodeVersions =
    deps.listNodeVersions ?? ((id: string) => api.nodes.listNodeVersions(id));
  const deleteVersion =
    deps.deleteGenerationVersion ??
    ((id: string, versionID: string) => api.nodes.deleteGenerationVersion(id, versionID));
  const syncNodeVersions =
    deps.onSyncNodeVersions ??
    ((id: string, versionCount: number, versionPreviews: NodeVersionPreview[] | undefined) =>
      canvasStore.getState().syncNodeVersionSummary(id, versionCount, versionPreviews));

  const pendingReloadReceipts = new Map<string, ConfigApplicationReceipt>();
  const inFlightApplyNodes = new Set<string>();
  const latestCommitSeqByNode = new Map<string, number>();
  let localCommitSeq = 0;
  let highestCommitSeq = 0;

  const allocateSeq = (nodeID: string): number => {
    const seq = deps.allocateCommitSeq?.() ?? ++localCommitSeq;
    highestCommitSeq = Math.max(highestCommitSeq, seq);
    latestCommitSeqByNode.set(nodeID, seq);
    return seq;
  };

  const isLatestNodeCommit = (nodeID: string, commitSeq: number): boolean =>
    latestCommitSeqByNode.get(nodeID) === commitSeq;

  const isCurrentGlobalCommit = (commitSeq: number): boolean => commitSeq >= highestCommitSeq;

  const settleReloadSuccess = (
    nodeID: string,
    receipt: ConfigApplicationReceipt,
    commitSeq: number,
  ) => {
    if (isLatestNodeCommit(nodeID, commitSeq)) {
      pendingReloadReceipts.delete(nodeID);
      deps.onClearVersionApplyError?.(nodeID);
    }
    if (isCurrentGlobalCommit(commitSeq)) {
      deps.onConfigApplied(receipt);
    }
  };

  const canSwitchVersion = async (nodeID: string, version: NodeVersion): Promise<boolean> => {
    if (deps.isTaskLocked(nodeID)) {
      throw new Error(activeMessages().canvasTaskLockedModify());
    }
    const before = await getNode(nodeID);
    return before.selected_version_id !== version.id;
  };

  const resolveBasis = async (
    nodeID: string,
    versionID: string,
    basis?: ConfigOverwriteBasis,
  ): Promise<ConfigOverwriteBasis> => {
    if (basis) return basis;
    return (await previewConfig(nodeID, versionID)).basis;
  };

  const applyConfiguration = async (
    nodeID: string,
    versionID: string,
    basis?: ConfigOverwriteBasis,
    expectedSelectedVersionID = "",
  ): Promise<{
    outcome: VersionApplyOutcome;
    previewChanged: boolean;
    result?: ApplyVersionConfigResult;
  }> => {
    try {
      const activeBasis = await resolveBasis(nodeID, versionID, basis);
      await flushConfig(nodeID);
      const result = await applyVersionConfig(
        nodeID,
        versionID,
        activeBasis.revision,
        activeBasis.wire_signature,
        expectedSelectedVersionID,
      );
      return {
        previewChanged: false,
        result,
        outcome: {
          status: "applied",
          message: formatAppliedMessage(result),
        },
      };
    } catch (cause) {
      if (isConfigPreviewConflict(cause)) {
        return {
          previewChanged: true,
          outcome: {
            status: "preview-changed",
            message: activeMessages().sharedConfigPreviewChanged(),
          },
        };
      }
      return {
        previewChanged: false,
        outcome: {
          status: "write-failed",
          message: formatError(cause),
        },
      };
    }
  };

  return {
    previewVersionConfig: previewConfig,

    async applyVersionConfig(nodeID, versionID): Promise<VersionApplyOutcome> {
      if (deps.isTaskLocked(nodeID)) {
        throw new Error(activeMessages().canvasTaskLockedModify());
      }
      if (inFlightApplyNodes.has(nodeID)) {
        return { status: "cancelled", message: "" };
      }
      inFlightApplyNodes.add(nodeID);
      try {
        while (true) {
          let plan: ConfigPreviewPlan;
          try {
            plan = await previewConfig(nodeID, versionID);
          } catch (cause) {
            const message = activeMessages().canvasConfigPreviewFailed(formatError(cause));
            deps.onVersionApplyError?.({ kind: "write-failed", nodeID, versionID, message });
            return {
              status: "write-failed",
              message,
            };
          }
          const versionNumber = plan.versionNumber;
          if (plan.preview) {
            const confirmed = await deps.confirmConfigOverwrite(plan.preview);
            if (!confirmed) {
              return {
                status: "cancelled",
                message: activeMessages().canvasConfigApplyCancelled(),
              };
            }
          }
          const application = await applyConfiguration(nodeID, versionID, plan.basis);
          if (application.previewChanged) continue;
          if (application.outcome.status === "write-failed") {
            deps.onVersionApplyError?.({
              kind: "write-failed",
              nodeID,
              versionID,
              ...(versionNumber !== undefined ? { versionNumber } : {}),
              message: application.outcome.message,
            });
            return application.outcome;
          }
          // 写入成功后立即锁定提交序号，避免慢重读的旧回执或迟到错误覆盖后续新提交
          const commitSeq = allocateSeq(nodeID);
          const receipt = buildVersionConfigReceipt({
            kind: "apply-config-only",
            nodeID,
            versionID,
            versionNumber,
            commitSeq,
            source: application.result,
            applyResult: application.result,
          });
          try {
            await deps.reloadCanvas(nodeID);
          } catch (cause) {
            const message = formatCanvasReloadFailedMessage(formatError(cause));
            if (isLatestNodeCommit(nodeID, commitSeq)) {
              pendingReloadReceipts.set(nodeID, receipt);
              deps.onVersionApplyError?.({
                kind: "reload-failed",
                nodeID,
                versionID,
                ...(versionNumber !== undefined ? { versionNumber } : {}),
                message,
                pendingReceipt: receipt,
              });
            }
            return {
              status: "reload-failed",
              message,
            };
          }
          settleReloadSuccess(nodeID, receipt, commitSeq);
          return application.outcome;
        }
      } finally {
        inFlightApplyNodes.delete(nodeID);
      }
    },

    async switchVersion(nodeID, version): Promise<VersionSwitchResult> {
      if (!(await canSwitchVersion(nodeID, version))) {
        return { apply: null };
      }
      try {
        await selectNodeVersion(nodeID, version.id);
      } catch (cause) {
        throw new Error(formatError(cause));
      }
      deps.onVersionSwitched?.(nodeID, version);
      try {
        await deps.reloadCanvas(nodeID);
      } catch (cause) {
        return {
          apply: {
            status: "reload-failed",
            message: activeMessages().canvasVersionSelectedReloadFailed(formatError(cause)),
          },
        };
      }
      return { apply: null };
    },

    async switchVersionAndApplyConfig(nodeID, version, previewPlan): Promise<VersionSwitchResult> {
      if (!(await canSwitchVersion(nodeID, version))) {
        return { apply: null };
      }
      const basis = await resolveBasis(nodeID, version.id, previewPlan?.basis);
      await flushConfig(nodeID);
      let switched: SelectVersionResult;
      try {
        switched = await selectNodeVersionWithConfig(
          nodeID,
          version.id,
          true,
          basis.revision,
          basis.wire_signature,
        );
      } catch (cause) {
        if (isConfigPreviewConflict(cause)) {
          throw createConfigPreviewChangedError();
        }
        throw new Error(formatError(cause));
      }
      deps.onVersionSwitched?.(nodeID, version);
      let outcome: VersionApplyOutcome = {
        status: "applied",
        message: formatAppliedMessage(switched.apply_result),
      };
      const commitSeq = allocateSeq(nodeID);
      const receipt = buildVersionConfigReceipt({
        kind: "switch-version-with-config",
        nodeID,
        versionID: version.id,
        versionNumber: version.version_number,
        commitSeq,
        source: switched,
        applyResult: switched.apply_result,
      });
      try {
        await deps.reloadCanvas(nodeID);
        settleReloadSuccess(nodeID, receipt, commitSeq);
      } catch (cause) {
        if (isLatestNodeCommit(nodeID, commitSeq)) {
          pendingReloadReceipts.set(nodeID, receipt);
        }
        outcome = {
          status: "reload-failed",
          message: formatCanvasReloadFailedMessage(formatError(cause)),
        };
      }
      return { apply: outcome };
    },

    async retryVersionConfig(nodeID, version, previewPlan): Promise<VersionApplyOutcome> {
      if (deps.isTaskLocked(nodeID)) {
        return { status: "write-failed", message: activeMessages().canvasTaskLockedModify() };
      }
      let current: Node;
      try {
        current = await getNode(nodeID);
      } catch (cause) {
        return { status: "write-failed", message: formatError(cause) };
      }
      if (current.selected_version_id !== version.id) {
        return {
          status: "write-failed",
          message: activeMessages().canvasSelectedVersionChanged(),
        };
      }
      const application = await applyConfiguration(
        nodeID,
        version.id,
        previewPlan?.basis,
        version.id,
      );
      if (application.outcome.status !== "applied") {
        return application.outcome;
      }
      const commitSeq = allocateSeq(nodeID);
      const receipt = buildVersionConfigReceipt({
        kind: "apply-config-only",
        nodeID,
        versionID: version.id,
        versionNumber: version.version_number,
        commitSeq,
        source: application.result,
        applyResult: application.result,
      });
      try {
        await deps.reloadCanvas(nodeID);
      } catch (cause) {
        if (isLatestNodeCommit(nodeID, commitSeq)) {
          pendingReloadReceipts.set(nodeID, receipt);
        }
        return {
          status: "reload-failed",
          message: formatCanvasReloadFailedMessage(formatError(cause)),
        };
      }
      settleReloadSuccess(nodeID, receipt, commitSeq);
      return application.outcome;
    },

    async retryVersionCanvasReload(nodeID): Promise<VersionApplyOutcome> {
      try {
        await deps.reloadCanvas(nodeID);
        const pending = pendingReloadReceipts.get(nodeID);
        pendingReloadReceipts.delete(nodeID);
        deps.onClearVersionApplyError?.(nodeID);
        if (
          pending &&
          (pending.commitSeq === undefined || isCurrentGlobalCommit(pending.commitSeq))
        ) {
          deps.onConfigApplied(pending);
        }
        return { status: "applied", message: activeMessages().canvasReloadedNotice() };
      } catch (cause) {
        return {
          status: "reload-failed",
          message: activeMessages().canvasReloadFailed(formatError(cause)),
        };
      }
    },

    branchVersionToNode(sourceNodeID, version, options): Promise<VersionBranchOutcome> {
      const failCreate = (message: string): VersionBranchOutcome => {
        if (options.source !== "viewer") deps.onError(message);
        return { status: "failed", message };
      };
      const execute = async (): Promise<VersionBranchOutcome> => {
        const state = canvasStore.getState();
        const sourceRecord = state.records.find((record) => record.node.id === sourceNodeID);
        if (!sourceRecord) {
          return failCreate(activeMessages().errNodeNotFound());
        }
        const flowInstance = deps.getFlow();
        const sourceNode = state.nodes.find((node) => node.id === sourceNodeID);
        const sourceKind = (sourceNode?.type ?? sourceRecord.node.type) as VersionKind;
        const targetSize = deriveVersionNodeSize(sourceKind, version.media ?? null);
        let position: { x: number; y: number };
        if (options.flowPoint) {
          position = computeCenteredBranchDropPosition(options.flowPoint, targetSize);
        } else {
          const sourceBox = resolveCanvasObstacleBox(flowInstance, sourceNode, sourceRecord);
          if (!sourceBox) {
            return failCreate(activeMessages().errNodeNotFound());
          }
          const nodesByID = new Map(state.nodes.map((node) => [node.id, node]));
          const existingBoxes = state.records
            .map((record) =>
              resolveCanvasObstacleBox(flowInstance, nodesByID.get(record.node.id), record),
            )
            .filter((box): box is NonNullable<typeof box> => box !== null);
          position = computeRightSideBranchPosition(sourceBox, targetSize, existingBoxes);
        }

        let created: CreateCanvasNodeFromVersionResult;
        try {
          created = await api.projects.createCanvasNodeFromVersion(
            deps.projectID,
            sourceNodeID,
            version.id,
            position.x,
            position.y,
          );
        } catch (cause) {
          return failCreate(formatVersionBranchError(cause));
        }

        const target: CanvasNoticeTarget = { nodeID: created.node.node.id, opensConfig: false };
        try {
          await deps.reloadCanvas(created.node.node.id);
        } catch (cause) {
          const renderReason = () => formatError(cause);
          const reloadFeedback = createBranchVersionFeedback(created, version.version_number);
          const message = formatVersionBranchReloadFailed(reloadFeedback, renderReason());
          if (options.source !== "viewer") {
            deps.onNotice(message, target, {
              renderMessage: () => formatVersionBranchReloadFailed(reloadFeedback, renderReason()),
            });
          }
          return {
            status: "failed",
            message,
            reloadTarget: { feedback: reloadFeedback, renderReason },
          };
        }

        const feedback = createBranchVersionFeedback(created, version.version_number);
        if (options.source !== "viewer" && shouldShowBranchCanvasNotice(feedback, options.source)) {
          deps.onNotice(formatVersionBranchFeedback(feedback), target, {
            renderMessage: () => formatVersionBranchFeedback(feedback),
          });
        }
        return { status: "branched", feedback };
      };
      return deps.enqueue(execute, false);
    },

    async deleteGenerationVersion(nodeID, versionID): Promise<VersionDeleteResult> {
      if (deps.isTaskLocked(nodeID)) {
        throw new Error(activeMessages().canvasTaskLockedModify());
      }
      let node: Node;
      try {
        node = await getNode(nodeID);
      } catch (cause) {
        throw new Error(formatError(cause));
      }
      if (node.selected_version_id === versionID) {
        throw new Error(activeMessages().canvasCannotDeleteSelectedVersion());
      }
      let versions: NodeVersion[];
      try {
        versions = await listNodeVersions(nodeID);
      } catch (cause) {
        throw new Error(formatError(cause));
      }
      if (!versions.some((version) => version.id === versionID)) {
        throw new Error(activeMessages().canvasVersionNotFoundRetry());
      }
      let remaining: NodeVersion[];
      try {
        remaining = await deleteVersion(nodeID, versionID);
      } catch (cause) {
        throw new Error(formatError(cause));
      }
      const collapsed = remaining.length < 2;
      syncNodeVersions(nodeID, remaining.length, buildNodeVersionPreviews(node.type, remaining));
      if (collapsed) {
        deps.onCollapseVersionUI(nodeID);
      }
      try {
        await deps.reloadCanvas(nodeID);
      } catch (cause) {
        deps.onError(formatError(cause));
      }
      return { remaining, collapsed };
    },
  };
}
