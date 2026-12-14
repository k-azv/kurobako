import type { AssetMetadata, ModelCapabilities, NodeConfig, SavedPrompt } from "@/api/client";
import { catalogModeLabel } from "@/lib/catalogLabels";
import { isRevisionConflict, rawErrorMessage } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import {
  archivedPromptTokensComparisonKey,
  archivedPromptTokensDisplayText,
  promptTokensComparisonKey,
  promptTokensDisplayText,
  promptTokensHaveContent,
} from "@/lib/promptTokens";

export const APPLY_FEEDBACK_SHORT_TTL_MS = 3200;

export function formatCanvasReloadFailedMessage(detail: string): string {
  return activeMessages().sharedConfigCanvasReloadFailed(detail);
}

export function createConfigPreviewChangedError(
  message = activeMessages().sharedConfigPreviewChanged(),
): Error {
  const error = new Error(message);
  error.name = "ConfigPreviewChangedError";
  return error;
}

export function isConfigPreviewConflict(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "ConfigPreviewChangedError") ||
    isRevisionConflict(rawErrorMessage(error))
  );
}

export interface ConfigSelectionDefaults {
  providerID: string;
  modelID: string;
  inputMode: string;
  params: Record<string, string>;
}

export interface ConfigPreviewAsset {
  id: string;
  blobID: string;
  name: string;
  kind: string;
}

type ConfigPreviewSkipReason = "removed" | "unwired_text";

export interface ConfigPreviewReference {
  key: string;
  assetID: string;
  blobID: string;
  name: string;
  kind: string;
  role: string;
  reason?: ConfigPreviewSkipReason;
}

interface ConfigPreviewModel {
  providerID: string;
  providerLabel: string;
  modelID: string;
  modelLabel: string;
  inputMode: string;
  inputModeLabel: string;
}

export interface ConfigOverwritePreview {
  sourceLabel: string;
  beforeModel: ConfigPreviewModel;
  afterModel: ConfigPreviewModel;
  modelChanged: boolean;
  promptBefore: string;
  promptAfter: string;
  promptChanged: boolean;
  changedParameterKeys: string[];
  preservedWireCount: number;
  replaced: ConfigPreviewReference[];
  added: ConfigPreviewReference[];
  skipped: ConfigPreviewReference[];
}

export interface ConfigPreviewBasis {
  revision: number;
  wires: string[];
}

export interface ConfigPreviewPlan {
  basis: ConfigPreviewBasis;
  preview: ConfigOverwritePreview | null;
  versionNumber?: number;
}

interface PreviewSource {
  sourceLabel: string;
  providerID: string;
  modelID: string;
  inputMode: string;
  prompt: string;
  promptKey: string;
  params: Record<string, string>;
}

interface VersionConfigPreviewInput {
  config: NodeConfig;
  defaults: ConfigSelectionDefaults | null;
  currentModel?: ModelCapabilities | null;
  incomingModel?: ModelCapabilities | null;
  versionNumber: number;
  metadata: AssetMetadata;
  assets: Record<string, ConfigPreviewAsset>;
}

interface SavedPromptConfigPreviewInput {
  config: NodeConfig;
  defaults: ConfigSelectionDefaults | null;
  currentModel?: ModelCapabilities | null;
  incomingModel?: ModelCapabilities | null;
  prompt: SavedPrompt;
  assets: Record<string, ConfigPreviewAsset>;
}

export function defaultConfigSelection(
  models: readonly ModelCapabilities[],
): ConfigSelectionDefaults | null {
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

export function isConfigNonEmpty(
  config: NodeConfig,
  defaults: ConfigSelectionDefaults | null,
): boolean {
  if (promptTokensHaveContent(config.prompt)) return true;
  if (config.references.some((slot) => slot.kind === "independent_asset")) return true;
  if (
    defaults &&
    (config.provider_id !== defaults.providerID ||
      config.model_id !== defaults.modelID ||
      config.input_mode !== defaults.inputMode)
  ) {
    return true;
  }
  return !sameParams(config.params, defaults?.params ?? {});
}

export function configPreviewBasis(config: NodeConfig): ConfigPreviewBasis {
  return {
    revision: config.revision,
    wires: config.references
      .filter((slot) => slot.kind === "node_reference")
      .map((slot) => [slot.source_node_id, slot.asset_id, slot.role].join("\u0000"))
      .sort(),
  };
}

export function sameConfigPreviewBasis(
  left: ConfigPreviewBasis,
  right: ConfigPreviewBasis,
): boolean {
  return (
    left.revision === right.revision &&
    left.wires.length === right.wires.length &&
    left.wires.every((wire, index) => wire === right.wires[index])
  );
}

export function computeVersionConfigPreview(
  input: VersionConfigPreviewInput,
): ConfigOverwritePreview | null {
  if (!isConfigNonEmpty(input.config, input.defaults)) return null;
  const source: PreviewSource = {
    sourceLabel: activeMessages().sharedConfigSourceVersion(input.versionNumber),
    providerID: input.metadata.provider_id,
    modelID: input.metadata.model_id,
    inputMode: input.metadata.input_mode,
    prompt: archivedPromptTokensDisplayText(input.metadata.prompt, input.metadata.inputs),
    promptKey: archivedPromptTokensComparisonKey(input.metadata.prompt, input.metadata.inputs),
    params: parseParamsJSON(input.metadata.params_json),
  };
  const references = versionReferences(input.config, input.metadata, input.assets);
  return buildPreview(input.config, input.currentModel, input.incomingModel, source, references);
}

export function computeSavedPromptConfigPreview(
  input: SavedPromptConfigPreviewInput,
): ConfigOverwritePreview | null {
  if (!isConfigNonEmpty(input.config, input.defaults)) return null;
  const source: PreviewSource = {
    sourceLabel: activeMessages().sharedConfigSourceSavedPrompt(input.prompt.name),
    providerID: input.prompt.provider_id,
    modelID: input.prompt.model_id,
    inputMode: input.prompt.input_mode,
    prompt: archivedPromptTokensDisplayText(input.prompt.prompt, input.prompt.attachments),
    promptKey: archivedPromptTokensComparisonKey(input.prompt.prompt, input.prompt.attachments),
    params: parseParamsJSON(input.prompt.params_json),
  };
  const references = savedPromptReferences(input.config, input.prompt, input.assets);
  return buildPreview(input.config, input.currentModel, input.incomingModel, source, references);
}

function buildPreview(
  config: NodeConfig,
  currentModel: ModelCapabilities | null | undefined,
  incomingModel: ModelCapabilities | null | undefined,
  source: PreviewSource,
  references: {
    preservedWireCount: number;
    replaced: ConfigPreviewReference[];
    added: ConfigPreviewReference[];
    skipped: ConfigPreviewReference[];
  },
): ConfigOverwritePreview {
  const beforeModel = previewModel(
    currentModel,
    config.provider_id,
    config.model_id,
    config.input_mode,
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
    promptBefore: promptTokensDisplayText(config.prompt),
    promptAfter: source.prompt,
    promptChanged: promptTokensComparisonKey(config.prompt) !== source.promptKey,
    changedParameterKeys: changedParamKeys(config.params, source.params),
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
): ConfigPreviewModel {
  const unrecorded = activeMessages().sharedConfigUnrecorded();
  return {
    providerID,
    providerLabel: model?.provider_name || providerID || unrecorded,
    modelID,
    modelLabel: model?.label || modelID || unrecorded,
    inputMode,
    inputModeLabel: inputMode ? catalogModeLabel(inputMode) : unrecorded,
  };
}

function versionReferences(
  config: NodeConfig,
  metadata: AssetMetadata,
  assets: Record<string, ConfigPreviewAsset>,
) {
  const replaced = independentReferences(config, assets);
  const wires = config.references.filter((slot) => slot.kind === "node_reference");
  const availableWires = wires
    .filter((slot) => Boolean(slot.asset_id))
    .map((slot) => ({
      assetID: slot.asset_id,
      blobID: assets[slot.asset_id]?.blobID ?? "",
      role: slot.role || "reference",
      used: false,
    }));

  const added: ConfigPreviewReference[] = [];
  const skipped: ConfigPreviewReference[] = [];
  const inputs = [...metadata.inputs].sort((left, right) => left.slot_index - right.slot_index);
  const mediaInputs: Array<{
    input: AssetMetadata["inputs"][number];
    role: string;
    asset: ConfigPreviewAsset;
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
  reason: ConfigPreviewSkipReason,
): ConfigPreviewReference {
  return {
    key: `metadata:${input.slot_index}`,
    assetID: input.input_asset_id,
    blobID: input.input_blob_id,
    name: input.name || activeMessages().sharedConfigUnnamedInput(),
    kind: input.kind,
    role: input.role,
    reason,
  };
}

function savedPromptReferences(
  config: NodeConfig,
  prompt: SavedPrompt,
  assets: Record<string, ConfigPreviewAsset>,
) {
  const replaced = independentReferences(config, assets);
  const wires = config.references.filter((slot) => slot.kind === "node_reference");
  const wireCounts = new Map<string, number>();
  for (const slot of wires) {
    if (!slot.asset_id) continue;
    const blobID = assets[slot.asset_id]?.blobID;
    if (!blobID) continue;
    const key = promptInputKey(blobID, slot.role);
    wireCounts.set(key, (wireCounts.get(key) ?? 0) + 1);
  }

  const added: ConfigPreviewReference[] = [];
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
      name: attachment.name || activeMessages().sharedConfigUnnamedAttachment(),
      kind: attachment.kind,
      role: attachment.role,
    });
  }
  return { preservedWireCount: wires.length, replaced, added, skipped: [] };
}

function independentReferences(
  config: NodeConfig,
  assets: Record<string, ConfigPreviewAsset>,
): ConfigPreviewReference[] {
  return config.references
    .filter((slot) => slot.kind === "independent_asset")
    .map((slot, index) => {
      const asset = assets[slot.asset_id];
      return {
        key: `independent:${index}:${slot.asset_id}`,
        assetID: slot.asset_id,
        blobID: asset?.blobID ?? "",
        name: asset?.name || slot.media?.name || activeMessages().sharedConfigUnnamedAsset(),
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
