import {
  api,
  type ApplyVersionConfigResult,
  type Asset,
  type Node,
  type NodeConfig,
  type NodeVersion,
  type SavedPrompt,
  type SelectVersionResult,
} from "@/api/client";
import { flushEntityWriter } from "@/api/useEntityWriter";
import type {
  ConfigApplicationReceipt,
  VersionApplyError,
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionSwitchResult,
} from "@/components/shared/workspaceContracts";
import {
  computeSavedPromptConfigPreview,
  computeVersionConfigPreview,
  createConfigPreviewChangedError,
  defaultConfigSelection,
  configPreviewBasis,
  formatCanvasReloadFailedMessage,
  isConfigPreviewConflict,
  sameConfigPreviewBasis,
  type ConfigOverwritePreview,
  type ConfigPreviewAsset,
  type ConfigPreviewBasis,
  type ConfigPreviewPlan,
} from "@/lib/configOverwrite";
import { translateLibraryError } from "@/lib/errorMessages";

export type { VersionApplyOutcome };

export interface ConfigPreviewRepository {
  listModels(nodeKind: string): Promise<Awaited<ReturnType<typeof api.generation.listModels>>>;
  resolveProviderModel: typeof api.generation.resolveProviderModel;
  getAssetMetadata: typeof api.assets.getAssetMetadata;
  getAsset: typeof api.assets.getAsset;
}

const liveConfigPreviewRepository: ConfigPreviewRepository = {
  listModels: api.generation.listModels,
  resolveProviderModel: api.generation.resolveProviderModel,
  getAssetMetadata: api.assets.getAssetMetadata,
  getAsset: api.assets.getAsset,
};

interface VersionPreviewRequest {
  nodeKind: string;
  config: NodeConfig;
  version: NodeVersion;
  repository?: ConfigPreviewRepository;
}

interface SavedPromptPreviewRequest {
  nodeKind: string;
  config: NodeConfig;
  prompt: SavedPrompt;
  repository?: ConfigPreviewRepository;
}

const wireSignatureByBasis = new WeakMap<ConfigPreviewBasis, string>();

function encodeConfigWireSignature(config: Pick<NodeConfig, "references">): string {
  return JSON.stringify(
    config.references
      .filter((slot) => slot.kind === "node_reference")
      .map((slot) => ({ source_node_id: slot.source_node_id, asset_id: slot.asset_id })),
  );
}

function capturePreviewBasis(config: NodeConfig): ConfigPreviewBasis {
  const basis = configPreviewBasis(config);
  wireSignatureByBasis.set(basis, encodeConfigWireSignature(config));
  return basis;
}

export async function prepareStableConfig(
  nodeID: string,
  flushConfig: (nodeID: string) => Promise<void>,
  load: (nodeID: string) => Promise<NodeConfig>,
): Promise<NodeConfig> {
  await flushConfig(nodeID);
  return load(nodeID);
}

async function loadVerifiedConfig(
  nodeID: string,
  basis: ConfigPreviewBasis,
  load: (nodeID: string) => Promise<NodeConfig>,
): Promise<NodeConfig> {
  const fresh = await load(nodeID);
  const expectedSignature = wireSignatureByBasis.get(basis);
  if (
    !sameConfigPreviewBasis(basis, configPreviewBasis(fresh)) ||
    (expectedSignature !== undefined && expectedSignature !== encodeConfigWireSignature(fresh))
  ) {
    throw createConfigPreviewChangedError();
  }
  return fresh;
}

export async function assertConfigPreviewCurrent(
  nodeID: string,
  basis: ConfigPreviewBasis,
  load: (nodeID: string) => Promise<NodeConfig>,
): Promise<void> {
  await loadVerifiedConfig(nodeID, basis, load);
}

export async function loadVersionConfigPreviewPlan({
  nodeKind,
  config,
  version,
  repository = liveConfigPreviewRepository,
}: VersionPreviewRequest): Promise<ConfigPreviewPlan> {
  const [models, metadata] = await Promise.all([
    repository.listModels(nodeKind),
    repository.getAssetMetadata(version.output_asset_id),
  ]);
  if (!metadata) throw new Error("生成版本缺少素材元数据");
  const currentModel = findModel(models, config.provider_id, config.model_id);
  const incomingModel = await resolveIncomingModel(
    repository,
    metadata.provider_id,
    metadata.model_id,
    nodeKind,
  );
  const requiredAssetIDs = config.references.map((slot) => slot.asset_id).filter(Boolean);
  const optionalAssetIDs = metadata.inputs
    .filter((input) => !input.removed && input.kind !== "text")
    .map((input) => input.input_asset_id)
    .filter(Boolean);
  const assets = await loadAssets(repository, requiredAssetIDs, optionalAssetIDs);
  return {
    basis: capturePreviewBasis(config),
    versionNumber: version.version_number,
    preview: computeVersionConfigPreview({
      config,
      defaults: defaultConfigSelection(models),
      currentModel,
      incomingModel,
      versionNumber: version.version_number,
      metadata,
      assets,
    }),
  };
}

export async function loadSavedPromptConfigPreviewPlan({
  nodeKind,
  config,
  prompt,
  repository = liveConfigPreviewRepository,
}: SavedPromptPreviewRequest): Promise<ConfigPreviewPlan> {
  const models = await repository.listModels(nodeKind);
  const currentModel = findModel(models, config.provider_id, config.model_id);
  const incomingModel = await resolveIncomingModel(
    repository,
    prompt.provider_id,
    prompt.model_id,
    nodeKind,
  );
  const requiredAssetIDs = config.references.map((slot) => slot.asset_id).filter(Boolean);
  const assets = await loadAssets(repository, requiredAssetIDs, []);
  return {
    basis: capturePreviewBasis(config),
    preview: computeSavedPromptConfigPreview({
      config,
      defaults: defaultConfigSelection(models),
      currentModel,
      incomingModel,
      prompt,
      assets,
    }),
  };
}

function findModel(
  models: Awaited<ReturnType<ConfigPreviewRepository["listModels"]>>,
  providerID: string,
  modelID: string,
) {
  return models.find((model) => model.provider_id === providerID && model.id === modelID);
}

async function resolveIncomingModel(
  repository: ConfigPreviewRepository,
  providerID: string,
  modelID: string,
  nodeKind: string,
) {
  if (!providerID || !modelID) return undefined;
  try {
    return await repository.resolveProviderModel(providerID, modelID, nodeKind);
  } catch {
    return undefined;
  }
}

async function loadAssets(
  repository: ConfigPreviewRepository,
  requiredIDs: string[],
  optionalIDs: string[],
): Promise<Record<string, ConfigPreviewAsset>> {
  const uniqueRequired = [...new Set(requiredIDs)];
  const uniqueOptional = [...new Set(optionalIDs)].filter((id) => !uniqueRequired.includes(id));
  const [required, optional] = await Promise.all([
    Promise.all(uniqueRequired.map((id) => repository.getAsset(id))),
    Promise.all(
      uniqueOptional.map(async (id) => {
        try {
          return await repository.getAsset(id);
        } catch (cause) {
          if (!isMissingAssetError(cause)) throw cause;
          return null;
        }
      }),
    ),
  ]);
  const assets: Record<string, ConfigPreviewAsset> = {};
  for (const asset of [...required, ...optional]) {
    if (asset) assets[asset.id] = previewAsset(asset);
  }
  return assets;
}

function isMissingAssetError(cause: unknown): boolean {
  return cause instanceof Error && /^asset:\s*not found\b/i.test(cause.message.trim());
}

function previewAsset(asset: Asset): ConfigPreviewAsset {
  return {
    id: asset.id,
    blobID: asset.blob_id,
    name: asset.name,
    kind: asset.kind,
  };
}

export interface CanvasVersionOperationsDeps {
  isTaskLocked: (nodeID: string) => boolean;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  onCollapseVersionUI: (nodeID: string) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
  confirmConfigOverwrite: (preview: ConfigOverwritePreview) => Promise<boolean>;
  onConfigApplied: (receipt: ConfigApplicationReceipt) => void;
  onVersionApplyError?: (error: VersionApplyError) => void;
  onClearVersionApplyError?: (nodeID: string) => void;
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
    expectedSelectedVersionID: string,
  ) => Promise<ApplyVersionConfigResult>;
  getNodeConfig?: (nodeID: string) => Promise<NodeConfig>;
  listNodeVersions?: (nodeID: string) => Promise<NodeVersion[]>;
  deleteGenerationVersion?: (nodeID: string, versionID: string) => Promise<NodeVersion[]>;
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
  return detail ? `已应用配置；${detail}` : "已应用配置";
}

function toUndoScope(value?: string): ConfigApplicationReceipt["undoScope"] {
  return value === "canvas" || value === "config" ? value : undefined;
}

function formatVersionReceiptBaseLabel(
  versionNumber: number | undefined,
  hasUndo: boolean,
): string {
  if (hasUndo) {
    return versionNumber !== undefined ? `已应用 V${versionNumber} 配置` : "已应用生成版本配置";
  }
  return versionNumber !== undefined ? `当前配置已与 V${versionNumber} 一致` : "当前配置已一致";
}

function buildVersionConfigReceipt(options: {
  nodeID: string;
  versionID?: string;
  versionNumber: number | undefined;
  commitSeq: number;
  source?: { undo_command_id?: string; undo_scope?: string };
  fallbackScope?: ConfigApplicationReceipt["undoScope"];
  applyResult?: ApplyVersionConfigResult;
}): ConfigApplicationReceipt {
  const { nodeID, versionID, versionNumber, commitSeq, source, fallbackScope, applyResult } =
    options;
  const undoScope = toUndoScope(source?.undo_scope) ?? fallbackScope;
  const undoCommandID = source?.undo_command_id || undefined;
  const skippedSummary = applyResult ? formatVersionApplyNotice(applyResult) : "";
  const baseLabel = formatVersionReceiptBaseLabel(versionNumber, Boolean(undoCommandID));
  const label = skippedSummary ? `${baseLabel}（${skippedSummary}）` : baseLabel;
  return {
    nodeID,
    ...(versionID ? { versionID } : {}),
    commitSeq,
    label,
    ...(skippedSummary ? { skippedSummary } : {}),
    ...(undoScope ? { undoScope } : {}),
    ...(undoCommandID ? { undoCommandID } : {}),
  };
}

function defaultFormatError(cause: unknown): string {
  return translateLibraryError(cause, "媒体操作失败，请重试");
}

async function previewNodeVersionConfig(
  nodeID: string,
  versionID: string,
): Promise<ConfigPreviewPlan> {
  const [node, versions] = await Promise.all([
    api.nodes.getNode(nodeID),
    api.nodes.listNodeVersions(nodeID),
  ]);
  const version = versions.find((candidate) => candidate.id === versionID);
  if (!version) throw new Error("该生成版本已不存在，请刷新后重试");
  const config = await prepareStableConfig(nodeID, flushEntityWriter, api.nodes.getNodeConfig);
  return loadVersionConfigPreviewPlan({
    nodeKind: node.type,
    config,
    version,
  });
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
  deleteGenerationVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
}

export function createCanvasVersionOperations(
  deps: CanvasVersionOperationsDeps,
): CanvasVersionOperations {
  const formatError = deps.formatError ?? defaultFormatError;
  const flushConfig = deps.flushConfig ?? flushEntityWriter;
  const previewConfig = deps.previewVersionConfig ?? previewNodeVersionConfig;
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
        applyConfig ? expectedConfigRevision : 0,
        applyConfig ? expectedWireSignature : "",
      ));
  const applyVersionConfig =
    deps.applyVersionConfig ??
    ((id: string, versionID: string, expectedRevision: number, expectedSelectedVersionID: string) =>
      api.nodes.applyVersionConfig(id, versionID, expectedRevision, expectedSelectedVersionID));
  const getNodeConfig = deps.getNodeConfig ?? ((id: string) => api.nodes.getNodeConfig(id));
  const listNodeVersions =
    deps.listNodeVersions ?? ((id: string) => api.nodes.listNodeVersions(id));
  const deleteVersion =
    deps.deleteGenerationVersion ??
    ((id: string, versionID: string) => api.nodes.deleteGenerationVersion(id, versionID));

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
      throw new Error(taskLockedContentMessage);
    }
    const before = await getNode(nodeID);
    return before.selected_version_id !== version.id;
  };

  const applyConfiguration = async (
    nodeID: string,
    versionID: string,
    basis?: ConfigPreviewBasis,
    expectedSelectedVersionID = "",
  ): Promise<{
    outcome: VersionApplyOutcome;
    previewChanged: boolean;
    result?: ApplyVersionConfigResult;
  }> => {
    try {
      await flushConfig(nodeID);
      const freshConfig = basis
        ? await loadVerifiedConfig(nodeID, basis, getNodeConfig)
        : undefined;
      const expectedRevision =
        basis?.revision ?? freshConfig?.revision ?? (await getNodeConfig(nodeID)).revision;
      const result = await applyVersionConfig(
        nodeID,
        versionID,
        expectedRevision,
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
            message: "当前配置已更新，请重新确认覆盖内容",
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
        throw new Error(taskLockedContentMessage);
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
            const message = `无法生成配置差异预览：${formatError(cause)}`;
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
              return { status: "cancelled", message: "已取消应用配置" };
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
      try {
        await deps.reloadCanvas(nodeID);
      } catch (cause) {
        return {
          apply: {
            status: "reload-failed",
            message: `版本已选用，但画布重读失败：${formatError(cause)}`,
          },
        };
      }
      return { apply: null };
    },

    async switchVersionAndApplyConfig(nodeID, version, previewPlan): Promise<VersionSwitchResult> {
      if (!(await canSwitchVersion(nodeID, version))) {
        return { apply: null };
      }
      await flushConfig(nodeID);
      let expectedConfigRevision: number;
      let expectedWireSignature: string;
      if (previewPlan) {
        const freshConfig = await loadVerifiedConfig(nodeID, previewPlan.basis, getNodeConfig);
        expectedConfigRevision = previewPlan.basis.revision;
        expectedWireSignature =
          wireSignatureByBasis.get(previewPlan.basis) ?? encodeConfigWireSignature(freshConfig);
      } else {
        const freshConfig = await getNodeConfig(nodeID);
        expectedConfigRevision = freshConfig.revision;
        expectedWireSignature = encodeConfigWireSignature(freshConfig);
      }
      let switched: SelectVersionResult;
      try {
        switched = await selectNodeVersionWithConfig(
          nodeID,
          version.id,
          true,
          expectedConfigRevision,
          expectedWireSignature,
        );
      } catch (cause) {
        if (isConfigPreviewConflict(cause)) {
          throw createConfigPreviewChangedError();
        }
        throw new Error(formatError(cause));
      }
      let outcome: VersionApplyOutcome = {
        status: "applied",
        message: formatAppliedMessage(switched.apply_result),
      };
      const commitSeq = allocateSeq(nodeID);
      const receipt = buildVersionConfigReceipt({
        nodeID,
        versionID: version.id,
        versionNumber: version.version_number,
        commitSeq,
        source: switched,
        fallbackScope: "canvas",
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
        return { status: "write-failed", message: taskLockedContentMessage };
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
          message: "当前选用版本已变化，无法继续应用该版本配置",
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
        return { status: "applied", message: "已重新读取画布" };
      } catch (cause) {
        return {
          status: "reload-failed",
          message: `画布重读失败：${formatError(cause)}`,
        };
      }
    },

    async deleteGenerationVersion(nodeID, versionID): Promise<VersionDeleteResult> {
      if (deps.isTaskLocked(nodeID)) {
        throw new Error(taskLockedContentMessage);
      }
      let node: Node;
      try {
        node = await getNode(nodeID);
      } catch (cause) {
        throw new Error(formatError(cause));
      }
      if (node.selected_version_id === versionID) {
        throw new Error("当前选用的生成版本不能删除");
      }
      let versions: NodeVersion[];
      try {
        versions = await listNodeVersions(nodeID);
      } catch (cause) {
        throw new Error(formatError(cause));
      }
      if (!versions.some((version) => version.id === versionID)) {
        throw new Error("该生成版本已不存在，请刷新后重试");
      }
      let remaining: NodeVersion[];
      try {
        remaining = await deleteVersion(nodeID, versionID);
      } catch (cause) {
        throw new Error(formatError(cause));
      }
      const collapsed = remaining.length < 2;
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
