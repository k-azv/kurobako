import type {
  BindingStatus,
  CreateProviderInput,
  ModelSource,
  PresetInfo,
  ProviderConfigFileTarget,
  ProviderModelInput,
  ProviderModelView,
  ProviderProtectionInfo,
  ProviderSummary,
  RegistryCatalog,
  TextCapabilitiesView,
  UpdateProviderInput,
} from "@/api/client";

export interface ProviderDraftModel {
  model_id: string;
  display_name: string;
  alias?: string;
  node_kind: string;
  source: ModelSource;
  enabled: boolean;
  binding: string;
  binding_status: BindingStatus;
  binding_display_name: string;
  stale: boolean;
  can_configure: boolean;
  can_delete: boolean;
  text_capabilities?: TextCapabilitiesView;
}

export interface ProviderDraft {
  key: string;
  id: string | null;
  name: string;
  presetID: string;
  siteID: string;
  baseURL: string;
  apiKey: string;
  clearSavedAPIKey: boolean;
  hasSavedAPIKey: boolean;
  apiKeyMasked: string;
  activeTaskCount: number;
  supportsDiscovery: boolean;
  models: ProviderDraftModel[];
  isNew: boolean;
}

let draftSequence = 0;

function nextDraftKey(): string {
  draftSequence += 1;
  return `provider-draft-${draftSequence}`;
}

function cloneTextCapabilities(
  capabilities: TextCapabilitiesView | undefined,
): TextCapabilitiesView | undefined {
  if (!capabilities) return undefined;
  return {
    vision: capabilities.vision,
    reasoning: capabilities.reasoning,
    max_output_tokens: capabilities.max_output_tokens,
    ...(capabilities.overrides
      ? {
          overrides: {
            ...(capabilities.overrides.vision !== undefined
              ? { vision: capabilities.overrides.vision }
              : {}),
            ...(capabilities.overrides.reasoning !== undefined
              ? { reasoning: capabilities.overrides.reasoning }
              : {}),
            ...(capabilities.overrides.max_output_tokens !== undefined
              ? { max_output_tokens: capabilities.overrides.max_output_tokens }
              : {}),
          },
        }
      : {}),
  };
}

function cloneDraftModel(model: ProviderDraftModel): ProviderDraftModel {
  return {
    ...model,
    ...(model.text_capabilities
      ? { text_capabilities: cloneTextCapabilities(model.text_capabilities) }
      : {}),
  };
}

function draftModelFromView(model: ProviderModelView): ProviderDraftModel {
  return cloneDraftModel({
    model_id: model.model_id,
    display_name: model.display_name,
    ...(model.alias ? { alias: model.alias } : {}),
    node_kind: model.node_kind,
    source: model.source,
    enabled: model.enabled,
    binding: model.binding,
    binding_status: model.binding_status,
    binding_display_name: model.binding_display_name,
    stale: model.stale,
    can_configure: model.can_configure,
    can_delete: model.can_delete,
    ...(model.text_capabilities ? { text_capabilities: model.text_capabilities } : {}),
  });
}

export function cloneDraft(draft: ProviderDraft): ProviderDraft {
  return {
    ...draft,
    models: draft.models.map(cloneDraftModel),
  };
}

export function draftFromProvider(summary: ProviderSummary): ProviderDraft {
  return {
    key: summary.id,
    id: summary.id,
    name: summary.name,
    presetID: summary.preset_id,
    siteID: summary.site_id,
    baseURL: summary.base_url,
    apiKey: "",
    clearSavedAPIKey: false,
    hasSavedAPIKey: summary.has_api_key,
    apiKeyMasked: summary.api_key_masked,
    activeTaskCount: summary.active_task_count,
    supportsDiscovery: summary.supports_discovery,
    models: summary.models.map(draftModelFromView),
    isNew: false,
  };
}

export function newPresetDraft(preset: PresetInfo): ProviderDraft {
  return {
    key: nextDraftKey(),
    id: null,
    name: preset.name,
    presetID: preset.id,
    siteID: preset.default_site_id || preset.sites[0]?.id || "",
    baseURL: "",
    apiKey: "",
    clearSavedAPIKey: false,
    hasSavedAPIKey: false,
    apiKeyMasked: "",
    activeTaskCount: 0,
    supportsDiscovery: preset.supports_discovery,
    models: preset.builtin_models.map((model) =>
      cloneDraftModel({
        model_id: model.model_id,
        display_name: model.display_name,
        node_kind: model.node_kind,
        source: "builtin",
        enabled: false,
        binding: model.binding,
        binding_status: "resolved",
        binding_display_name: model.binding_display_name,
        stale: false,
        can_configure: model.can_configure,
        can_delete: false,
        ...(model.text_capabilities ? { text_capabilities: model.text_capabilities } : {}),
      }),
    ),
    isNew: true,
  };
}

export function newCustomDraft(name: string): ProviderDraft {
  return {
    key: nextDraftKey(),
    id: null,
    name,
    presetID: "",
    siteID: "",
    baseURL: "",
    apiKey: "",
    clearSavedAPIKey: false,
    hasSavedAPIKey: false,
    apiKeyMasked: "",
    activeTaskCount: 0,
    supportsDiscovery: false,
    models: [],
    isNew: true,
  };
}

export function findPreset(
  catalog: RegistryCatalog | undefined,
  presetID: string,
): PresetInfo | undefined {
  return catalog?.presets.find((preset) => preset.id === presetID);
}

export function presetSiteBaseURL(preset: PresetInfo | undefined, siteID: string): string {
  if (!preset) return "";
  const site = preset.sites.find((entry) => entry.id === siteID);
  if (site) return site.base_url;
  if (preset.default_base_url) return preset.default_base_url;
  const defaultSite = preset.sites.find((entry) => entry.id === preset.default_site_id);
  if (defaultSite) return defaultSite.base_url;
  return preset.sites[0]?.base_url ?? "";
}

export function effectiveDraftBaseURL(
  draft: ProviderDraft,
  catalog: RegistryCatalog | undefined,
): string {
  const override = draft.baseURL.trim();
  if (override) return override;
  if (!draft.presetID) return "";
  return presetSiteBaseURL(findPreset(catalog, draft.presetID), draft.siteID);
}

export function safeHostLabel(rawURL: string): string {
  const trimmed = rawURL.trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).host;
  } catch {
    return "";
  }
}

function draftModelComparable(model: ProviderDraftModel): unknown {
  return {
    model_id: model.model_id,
    node_kind: model.node_kind,
    source: model.source,
    enabled: model.enabled,
    alias: model.alias ?? "",
    binding: model.binding,
    text_capabilities: model.text_capabilities ?? null,
  };
}

export function isDraftDirty(baseline: ProviderDraft, draft: ProviderDraft): boolean {
  if (draft.isNew) return true;
  if (
    baseline.name !== draft.name ||
    baseline.presetID !== draft.presetID ||
    baseline.siteID !== draft.siteID ||
    baseline.baseURL !== draft.baseURL ||
    draft.clearSavedAPIKey ||
    draft.apiKey.trim() !== ""
  ) {
    return true;
  }
  if (baseline.models.length !== draft.models.length) return true;
  return baseline.models.some((model, index) => {
    const other = draft.models[index];
    return (
      !other ||
      JSON.stringify(draftModelComparable(model)) !== JSON.stringify(draftModelComparable(other))
    );
  });
}

export function toggleDraftModel(
  draft: ProviderDraft,
  modelID: string,
  enabled: boolean,
): ProviderDraft {
  return {
    ...draft,
    models: draft.models.map((model) =>
      model.model_id === modelID ? { ...model, enabled } : model,
    ),
  };
}

function providerModelInputs(draft: ProviderDraft): ProviderModelInput[] {
  return draft.models.map((model) => {
    const overrides = model.text_capabilities?.overrides;
    return {
      model_id: model.model_id,
      node_kind: model.node_kind,
      source: model.source,
      enabled: model.enabled,
      ...(model.alias ? { alias: model.alias } : {}),
      ...(model.binding ? { binding: model.binding } : {}),
      ...(overrides ? { text_overrides: { ...overrides } } : {}),
    };
  });
}

export function buildCreateProviderInput(draft: ProviderDraft): CreateProviderInput {
  return {
    name: draft.name.trim(),
    preset_id: draft.presetID,
    site_id: draft.presetID ? draft.siteID : "",
    base_url: draft.presetID ? draft.baseURL.trim() : draft.baseURL.trim(),
    api_key: draft.apiKey.trim(),
    models: providerModelInputs(draft),
  };
}

export function buildUpdateProviderInput(draft: ProviderDraft): UpdateProviderInput {
  if (!draft.id) {
    throw new Error("update input requires saved provider id");
  }
  const apiKey = draft.apiKey.trim();
  let apiKeyMode: UpdateProviderInput["api_key_mode"] = "keep";
  if (draft.clearSavedAPIKey) apiKeyMode = "clear";
  else if (apiKey !== "") apiKeyMode = "replace";
  return {
    id: draft.id,
    name: draft.name.trim(),
    site_id: draft.presetID ? draft.siteID : "",
    base_url: draft.presetID ? draft.baseURL.trim() : draft.baseURL.trim(),
    api_key_mode: apiKeyMode,
    ...(apiKeyMode === "replace" ? { api_key: apiKey } : {}),
    models: providerModelInputs(draft),
  };
}

export function providerOpenConfigTarget(
  protection: ProviderProtectionInfo,
): ProviderConfigFileTarget {
  const primary = protection.files.find((file) => file.target === "primary" && file.exists);
  if (primary) return { kind: "primary" };
  const backup = protection.files.find((file) => file.target === "backup" && file.exists);
  if (backup) return { kind: "backup" };
  const corrupt = protection.files.find((file) => file.target === "corrupt" && file.exists);
  if (corrupt) return { kind: "corrupt", file_id: corrupt.file_id };
  return { kind: "primary" };
}

export function futureCorruptBackupPaths(protection: ProviderProtectionInfo): string[] {
  return protection.files
    .filter((file) => file.exists && (file.target === "primary" || file.target === "backup"))
    .map((file) => `${file.path}.corrupt.<timestamp>`);
}

export function buildProtectionAgentPrompt(protection: ProviderProtectionInfo): string {
  const lines = [
    "请帮我检查并修复 Kurobako 损坏的供应商配置文件：",
    `主文件：${protection.config_path}`,
    `备份文件：${protection.backup_path}`,
    "解析错误：",
  ];
  for (const file of protection.files) {
    lines.push(`- ${file.target}: ${file.path}${file.parse_error ? ` (${file.parse_error})` : ""}`);
  }
  lines.push(
    "要求：先保留原文件副本，尽量恢复既有 api_key 与 models，修复为合法 JSON（schema_version: 1）并保持 0600 权限。",
  );
  return lines.join("\n");
}
