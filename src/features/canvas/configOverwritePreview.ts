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
import { activeLocale, activeMessages } from "@/lib/i18n";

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
  if (!metadata) throw new Error(activeMessages().canvasVersionMissingMetadata());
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

export function formatVersionApplyNotice(result: ApplyVersionConfigResult): string {
  const messages = activeMessages();
  const skipped: string[] = [];
  if (result.skipped_removed_count > 0) {
    skipped.push(
      canvasSkippedEntry(
        messages.canvasVersionApplySkippedRemoved(result.skipped_removed_count),
        result.skipped_removed_names,
      ),
    );
  }
  if (result.skipped_unwired_text_count > 0) {
    skipped.push(
      canvasSkippedEntry(
        messages.canvasVersionApplySkippedUnwiredText(result.skipped_unwired_text_count),
        result.skipped_unwired_text_names,
      ),
    );
  }
  if (!skipped.length) return "";
  const localeTag = activeLocale();
  const details = new Intl.ListFormat(localeTag, {
    type: "conjunction",
    style: localeTag.toLowerCase().startsWith("zh") ? "narrow" : "long",
  }).format(skipped);
  return messages.canvasVersionApplySkipped(details);
}

function canvasSkippedEntry(summary: string, names: string[]): string {
  if (!names.length) return summary;
  const separator = activeLocale().toLowerCase().startsWith("zh") ? "、" : ", ";
  return activeMessages().canvasVersionApplySkippedWithNames(summary, names.join(separator));
}

function formatAppliedMessage(result?: ApplyVersionConfigResult): string {
  const detail = result ? formatVersionApplyNotice(result) : "";
  return detail
    ? activeMessages().canvasConfigAppliedWithDetail(detail)
    : activeMessages().canvasConfigApplied();
}

function toUndoScope(value?: string): ConfigApplicationReceipt["undoScope"] {
  return value === "canvas" || value === "config" ? value : undefined;
}

function formatVersionReceiptBaseLabel(
  versionNumber: number | undefined,
  hasUndo: boolean,
): string {
  const messages = activeMessages();
  if (hasUndo) {
    return versionNumber !== undefined
      ? messages.canvasReceiptAppliedVersion(versionNumber)
      : messages.canvasReceiptAppliedVersionFallback();
  }
  return versionNumber !== undefined
    ? messages.canvasReceiptMatchedVersion(versionNumber)
    : messages.canvasReceiptMatchedVersionFallback();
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
  const label = skippedSummary
    ? activeMessages().canvasReceiptWithSkipped(baseLabel, skippedSummary)
    : baseLabel;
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
  return translateLibraryError(cause, activeMessages().canvasMediaOperationFailed());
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
  if (!version) throw new Error(activeMessages().canvasVersionNotFoundRetry());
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
      throw new Error(activeMessages().canvasTaskLockedModify());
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
