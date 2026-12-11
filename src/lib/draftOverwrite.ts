import type { AssetMetadata, ModelCapabilities, NodeConfig, SavedPrompt } from "@/api/client";
import { isRevisionConflict, rawErrorMessage } from "@/lib/errorMessages";
import { archivedPromptTokensDisplayText, promptTokensDisplayText } from "@/lib/promptTokens";

export const APPLY_FEEDBACK_SHORT_TTL_MS = 3200;

export function formatCanvasReloadFailedMessage(detail: string): string {
  return `配置已写入，但画布重读失败：${detail}`;
}

export function createDraftPreviewChangedError(
  message = "当前配置已更新，请重新确认覆盖内容",
): Error {
  const error = new Error(message);
  error.name = "DraftPreviewChangedError";
  return error;
}

export function isDraftPreviewConflict(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "DraftPreviewChangedError") ||
    isRevisionConflict(rawErrorMessage(error))
  );
}

export interface DraftSelectionDefaults {
  providerID: string;
  modelID: string;
  inputMode: string;
  params: Record<string, string>;
}

export interface DraftPreviewAsset {
  id: string;
  blobID: string;
  name: string;
  kind: string;
}

type DraftPreviewSkipReason = "removed" | "unwired_text";

export interface DraftPreviewReference {
  key: string;
  assetID: string;
  blobID: string;
  name: string;
  kind: string;
  role: string;
  reason?: DraftPreviewSkipReason;
}

interface DraftPreviewModel {
  providerID: string;
  providerLabel: string;
  modelID: string;
  modelLabel: string;
  inputMode: string;
  inputModeLabel: string;
}

export interface DraftOverwritePreview {
  sourceLabel: string;
  beforeModel: DraftPreviewModel;
  afterModel: DraftPreviewModel;
  modelChanged: boolean;
  promptBefore: string;
  promptAfter: string;
  promptChanged: boolean;
  changedParameterKeys: string[];
  preservedWireCount: number;
  replaced: DraftPreviewReference[];
  added: DraftPreviewReference[];
  skipped: DraftPreviewReference[];
}

export interface DraftPreviewBasis {
  revision: number;
  wires: string[];
}

export interface DraftPreviewPlan {
  basis: DraftPreviewBasis;
  preview: DraftOverwritePreview | null;
  versionNumber?: number;
}

interface PreviewSource {
  sourceLabel: string;
  providerID: string;
  modelID: string;
  inputMode: string;
  prompt: string;
  params: Record<string, string>;
}

interface VersionDraftPreviewInput {
  draft: NodeConfig;
  defaults: DraftSelectionDefaults | null;
  currentModel?: ModelCapabilities | null;
  incomingModel?: ModelCapabilities | null;
  versionNumber: number;
  metadata: AssetMetadata;
  assets: Record<string, DraftPreviewAsset>;
}

interface SavedPromptDraftPreviewInput {
  draft: NodeConfig;
  defaults: DraftSelectionDefaults | null;
  currentModel?: ModelCapabilities | null;
  incomingModel?: ModelCapabilities | null;
  prompt: SavedPrompt;
  assets: Record<string, DraftPreviewAsset>;
}

export function defaultDraftSelection(
  models: readonly ModelCapabilities[],
): DraftSelectionDefaults | null {
  const model = models[0];
  if (!model) return null;
  const inputMode = model.modes[0]?.id ?? "";
  return {
    providerID: model.provider_id,
    modelID: model.id,
    inputMode,
    params: defaultParameterValues(model, inputMode),
  };
}

function defaultParameterValues(
  model: ModelCapabilities,
  inputModeID: string,
): Record<string, string> {
  const mode = model.modes.find((candidate) => candidate.id === inputModeID);
  const overrides = mode?.parameter_overrides ?? {};
  const params: Record<string, string> = {};
  for (const parameter of model.parameters) {
    const override = overrides[parameter.key];
    if (override?.disabled) continue;
    const value = override?.default || parameter.default;
    if (value !== "") params[parameter.key] = value;
  }
  return params;
}

export function isDraftNonEmpty(
  draft: NodeConfig,
  defaults: DraftSelectionDefaults | null,
): boolean {
  if (promptTokensDisplayText(draft.prompt).trim() !== "") return true;
  if (draft.references.some((slot) => slot.kind === "independent_asset")) return true;
  if (
    defaults &&
    (draft.provider_id !== defaults.providerID ||
      draft.model_id !== defaults.modelID ||
      draft.input_mode !== defaults.inputMode)
  ) {
    return true;
  }
  return !sameParams(draft.params, defaults?.params ?? {});
}

export function draftPreviewBasis(draft: NodeConfig): DraftPreviewBasis {
  return {
    revision: draft.revision,
    wires: draft.references
      .filter((slot) => slot.kind === "node_reference")
      .map((slot) => [slot.source_node_id, slot.asset_id, slot.role].join("\u0000"))
      .sort(),
  };
}

export function sameDraftPreviewBasis(left: DraftPreviewBasis, right: DraftPreviewBasis): boolean {
  return (
    left.revision === right.revision &&
    left.wires.length === right.wires.length &&
    left.wires.every((wire, index) => wire === right.wires[index])
  );
}

export function computeVersionDraftPreview(
  input: VersionDraftPreviewInput,
): DraftOverwritePreview | null {
  if (!isDraftNonEmpty(input.draft, input.defaults)) return null;
  const source: PreviewSource = {
    sourceLabel: `版本 V${input.versionNumber}`,
    providerID: input.metadata.provider_id,
    modelID: input.metadata.model_id,
    inputMode: input.metadata.input_mode,
    prompt: archivedPromptTokensDisplayText(input.metadata.prompt, input.metadata.inputs),
    params: parseParamsJSON(input.metadata.params_json),
  };
  const references = versionReferences(input.draft, input.metadata, input.assets);
  return buildPreview(input.draft, input.currentModel, input.incomingModel, source, references);
}

export function computeSavedPromptDraftPreview(
  input: SavedPromptDraftPreviewInput,
): DraftOverwritePreview | null {
  if (!isDraftNonEmpty(input.draft, input.defaults)) return null;
  const source: PreviewSource = {
    sourceLabel: `提示词「${input.prompt.name}」`,
    providerID: input.prompt.provider_id,
    modelID: input.prompt.model_id,
    inputMode: input.prompt.input_mode,
    prompt: archivedPromptTokensDisplayText(input.prompt.prompt, input.prompt.attachments),
    params: parseParamsJSON(input.prompt.params_json),
  };
  const references = savedPromptReferences(input.draft, input.prompt, input.assets);
  return buildPreview(input.draft, input.currentModel, input.incomingModel, source, references);
}

function buildPreview(
  draft: NodeConfig,
  currentModel: ModelCapabilities | null | undefined,
  incomingModel: ModelCapabilities | null | undefined,
  source: PreviewSource,
  references: {
    preservedWireCount: number;
    replaced: DraftPreviewReference[];
    added: DraftPreviewReference[];
    skipped: DraftPreviewReference[];
  },
): DraftOverwritePreview {
  const beforeModel = previewModel(
    currentModel,
    draft.provider_id,
    draft.model_id,
    draft.input_mode,
  );
  const afterModel = previewModel(
    incomingModel,
    source.providerID,
    source.modelID,
    source.inputMode,
  );
  return {
    sourceLabel: source.sourceLabel,
    beforeModel,
    afterModel,
    modelChanged:
      beforeModel.providerID !== afterModel.providerID ||
      beforeModel.modelID !== afterModel.modelID ||
      beforeModel.inputMode !== afterModel.inputMode,
    promptBefore: promptTokensDisplayText(draft.prompt),
    promptAfter: source.prompt,
    promptChanged: promptTokensDisplayText(draft.prompt) !== source.prompt,
    changedParameterKeys: changedParamKeys(draft.params, source.params),
    preservedWireCount: references.preservedWireCount,
    replaced: references.replaced,
    added: references.added,
    skipped: references.skipped,
  };
}

function previewModel(
  model: ModelCapabilities | null | undefined,
  providerID: string,
  modelID: string,
  inputMode: string,
): DraftPreviewModel {
  const mode = model?.modes.find((candidate) => candidate.id === inputMode);
  return {
    providerID,
    providerLabel: model?.provider_name || providerID || "未记录",
    modelID,
    modelLabel: model?.label || modelID || "未记录",
    inputMode,
    inputModeLabel: mode?.label || inputMode || "未记录",
  };
}

function versionReferences(
  draft: NodeConfig,
  metadata: AssetMetadata,
  assets: Record<string, DraftPreviewAsset>,
) {
  const replaced = independentReferences(draft, assets);
  const wires = draft.references.filter((slot) => slot.kind === "node_reference");
  const availableWires = wires
    .filter((slot) => Boolean(slot.asset_id))
    .map((slot) => ({
      assetID: slot.asset_id,
      blobID: assets[slot.asset_id]?.blobID ?? "",
      role: slot.role || "reference",
      used: false,
    }));

  const added: DraftPreviewReference[] = [];
  const skipped: DraftPreviewReference[] = [];
  const inputs = [...metadata.inputs].sort((left, right) => left.slot_index - right.slot_index);
  const mediaInputs: Array<{
    input: AssetMetadata["inputs"][number];
    role: string;
    asset: DraftPreviewAsset;
    matched: boolean;
  }> = [];
  for (const input of inputs) {
    const inputRole = input.role || "reference";
    if (input.kind === "text") {
      if (input.removed) {
        skipped.push(metadataSkippedReference(input, "removed"));
        continue;
      }
      const matchedWire = input.input_asset_id
        ? availableWires.find((wire) => !wire.used && wire.assetID === input.input_asset_id)
        : undefined;
      if (matchedWire) {
        matchedWire.used = true;
      } else {
        skipped.push(metadataSkippedReference(input, "unwired_text"));
      }
      continue;
    }
    if (input.removed || !input.input_asset_id) {
      skipped.push(metadataSkippedReference(input, "removed"));
      continue;
    }
    const asset = assets[input.input_asset_id];
    if (!asset) {
      skipped.push(metadataSkippedReference(input, "removed"));
      continue;
    }
    mediaInputs.push({ input, role: inputRole, asset, matched: false });
  }
  for (const item of mediaInputs) {
    const matchedWire = availableWires.find(
      (wire) => !wire.used && wire.role === item.role && wire.assetID === item.asset.id,
    );
    if (matchedWire) {
      matchedWire.used = true;
      item.matched = true;
    }
  }
  for (const item of mediaInputs) {
    if (item.matched || !item.asset.blobID) continue;
    const matchedWire = availableWires.find(
      (wire) => !wire.used && wire.role === item.role && wire.blobID === item.asset.blobID,
    );
    if (matchedWire) {
      matchedWire.used = true;
      item.matched = true;
    }
  }
  for (const item of mediaInputs) {
    if (item.matched) continue;
    added.push({
      key: `metadata:${item.input.slot_index}`,
      assetID: item.asset.id,
      blobID: item.asset.blobID || item.input.input_blob_id,
      name: item.input.name || item.asset.name,
      kind: item.input.kind,
      role: item.input.role,
    });
  }
  return { preservedWireCount: wires.length, replaced, added, skipped };
}

function metadataSkippedReference(
  input: AssetMetadata["inputs"][number],
  reason: DraftPreviewSkipReason,
): DraftPreviewReference {
  return {
    key: `metadata:${input.slot_index}`,
    assetID: input.input_asset_id,
    blobID: input.input_blob_id,
    name: input.name || "未命名输入",
    kind: input.kind,
    role: input.role,
    reason,
  };
}

function savedPromptReferences(
  draft: NodeConfig,
  prompt: SavedPrompt,
  assets: Record<string, DraftPreviewAsset>,
) {
  const replaced = independentReferences(draft, assets);
  const wires = draft.references.filter((slot) => slot.kind === "node_reference");
  const wireCounts = new Map<string, number>();
  for (const slot of wires) {
    if (!slot.asset_id) continue;
    const blobID = assets[slot.asset_id]?.blobID;
    if (!blobID) continue;
    const key = promptInputKey(blobID, slot.role);
    wireCounts.set(key, (wireCounts.get(key) ?? 0) + 1);
  }

  const added: DraftPreviewReference[] = [];
  const attachments = [...prompt.attachments].sort(
    (left, right) => left.slot_index - right.slot_index,
  );
  for (const attachment of attachments) {
    const key = promptInputKey(attachment.blob_id, attachment.role);
    const count = wireCounts.get(key) ?? 0;
    if (count > 0) {
      wireCounts.set(key, count - 1);
      continue;
    }
    added.push({
      key: `attachment:${attachment.id}`,
      assetID: "",
      blobID: attachment.blob_id,
      name: attachment.name || "未命名附件",
      kind: attachment.kind,
      role: attachment.role,
    });
  }
  return { preservedWireCount: wires.length, replaced, added, skipped: [] };
}

function independentReferences(
  draft: NodeConfig,
  assets: Record<string, DraftPreviewAsset>,
): DraftPreviewReference[] {
  return draft.references
    .filter((slot) => slot.kind === "independent_asset")
    .map((slot, index) => {
      const asset = assets[slot.asset_id];
      return {
        key: `independent:${index}:${slot.asset_id}`,
        assetID: slot.asset_id,
        blobID: asset?.blobID ?? "",
        name: asset?.name || slot.media?.name || "未命名素材",
        kind: asset?.kind ?? "",
        role: slot.role,
      };
    });
}

function promptInputKey(blobID: string, role: string): string {
  return `${blobID}\n${role}`;
}

function parseParamsJSON(value: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).map(([key, item]) => [key, String(item ?? "")]),
    );
  } catch {
    return {};
  }
}

function changedParamKeys(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => (before[key] ?? "") !== (after[key] ?? ""))
    .sort();
}

function sameParams(left: Record<string, string>, right: Record<string, string>): boolean {
  return changedParamKeys(left, right).length === 0;
}
