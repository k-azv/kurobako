import type {
  ConfigOverwriteBasis,
  ConfigOverwritePreviewResult,
  ConfigOverwriteReferenceItem,
} from "@/api/client";
import { catalogModeLabel } from "@/lib/catalogLabels";
import { isRevisionConflict } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { promptTokensDisplayText } from "@/lib/promptTokens";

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
    isRevisionConflict(error)
  );
}

type ConfigPreviewSkipReason = "removed" | "unwired_text" | "missing_design_sheet";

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
  modelStatus?: string;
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

export interface ConfigPreviewPlan {
  basis: ConfigOverwriteBasis;
  preview: ConfigOverwritePreview | null;
  versionNumber?: number;
}

function previewModel(summary: ConfigOverwritePreviewResult["before_model"]): ConfigPreviewModel {
  const messages = activeMessages();
  return {
    providerID: summary.provider_id,
    providerLabel:
      summary.provider_name || summary.provider_id || messages.sharedConfigUnrecorded(),
    modelID: summary.model_id,
    modelLabel: summary.model_display_name || summary.model_id || messages.sharedConfigUnrecorded(),
    inputMode: summary.input_mode,
    inputModeLabel: summary.input_mode
      ? catalogModeLabel(summary.input_mode)
      : messages.sharedConfigUnrecorded(),
    ...(summary.model_status ? { modelStatus: summary.model_status } : {}),
  };
}

function referenceFallbackName(key: string): string {
  const messages = activeMessages();
  if (key.startsWith("design_sheet:")) return messages.sharedConfigUnnamedDesignSheet();
  if (key.startsWith("metadata:")) return messages.sharedConfigUnnamedInput();
  if (key.startsWith("attachment:")) return messages.sharedConfigUnnamedAttachment();
  return messages.sharedConfigUnnamedAsset();
}

function previewReference(item: ConfigOverwriteReferenceItem): ConfigPreviewReference {
  const hasKnownReason =
    item.reason === "removed" ||
    item.reason === "unwired_text" ||
    item.reason === "missing_design_sheet";
  return {
    key: item.key,
    assetID: item.asset_id,
    blobID: item.blob_id,
    name: item.name || referenceFallbackName(item.key),
    kind: item.kind,
    role: item.role,
    ...(hasKnownReason ? { reason: item.reason as ConfigPreviewSkipReason } : {}),
  };
}

export function toConfigOverwriteDialogPreview(
  result: ConfigOverwritePreviewResult,
): ConfigOverwritePreview {
  const messages = activeMessages();
  const sourceLabel =
    result.source_kind === "version"
      ? messages.sharedConfigSourceVersion(result.version_number ?? 0)
      : messages.sharedConfigSourceSavedPrompt(result.source_name ?? "");
  return {
    sourceLabel,
    beforeModel: previewModel(result.before_model),
    afterModel: previewModel(result.after_model),
    modelChanged: result.model_changed,
    promptBefore: promptTokensDisplayText(result.prompt_before),
    promptAfter: promptTokensDisplayText(result.prompt_after),
    promptChanged: result.prompt_changed,
    changedParameterKeys: result.changed_parameter_keys,
    preservedWireCount: result.preserved_wire_count,
    replaced: result.replaced.map(previewReference),
    added: result.added.map(previewReference),
    skipped: result.skipped.map(previewReference),
  };
}
