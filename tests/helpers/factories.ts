import type {
  ApplyVersionConfigResult,
  Asset,
  CanvasNode,
  InputMode,
  MediaPreview,
  Node,
  NodeDraft,
  NodeVersion,
  Project,
  PromptToken,
  ProviderSummary,
  ReferenceSlot,
  TaskSummary,
} from "@/mygo";
import { promptTokensFromText } from "@/lib/promptTokens";

export function makeMediaPreview(overrides: Partial<MediaPreview> = {}): MediaPreview {
  return {
    name: "sample.png",
    mime_type: "image/png",
    media_url: "",
    size_bytes: 1,
    width: 1,
    height: 1,
    duration_ms: 0,
    fps: 0,
    has_metadata: true,
    ...overrides,
  };
}

export function makeAsset(overrides: Partial<Asset> = {}): Asset {
  const id = overrides.id ?? "asset-1";
  return {
    id,
    project_id: "project",
    kind: "image",
    blob_id: `blob-${id}`,
    text_body: "",
    name: `${id}.png`,
    mime_type: "image/png",
    relative_path: `${id}.png`,
    size_bytes: 1,
    duration_ms: 0,
    fps: 0,
    width: 1,
    height: 1,
    media_url: "",
    has_metadata: true,
    ...overrides,
  };
}

let referenceSlotSequence = 0;

function makeReferenceSlot(overrides: Partial<ReferenceSlot> = {}): ReferenceSlot {
  return {
    id: overrides.id ?? `reference-slot-${++referenceSlotSequence}`,
    kind: "independent_asset",
    source_node_id: "",
    asset_id: "asset-1",
    role: "reference",
    ...overrides,
  };
}

export function nodeReferenceSlot(
  sourceNodeID: string,
  assetID = "",
  role = "reference",
  media?: MediaPreview,
): ReferenceSlot {
  return makeReferenceSlot({
    kind: "node_reference",
    source_node_id: sourceNodeID,
    asset_id: assetID,
    role,
    ...(media ? { media } : {}),
  });
}

export function independentReferenceSlot(
  assetID: string,
  role = "reference",
  media?: MediaPreview,
): ReferenceSlot {
  return makeReferenceSlot({
    kind: "independent_asset",
    source_node_id: "",
    asset_id: assetID,
    role,
    ...(media ? { media } : {}),
  });
}

export type NodeDraftOverrides = Omit<Partial<NodeDraft>, "prompt"> & {
  prompt?: string | PromptToken[];
};

export function makeDraft(overrides: NodeDraftOverrides = {}): NodeDraft {
  const { prompt, ...rest } = overrides;
  const revision = overrides.revision ?? 1;
  return {
    revision,
    expected_revision: overrides.expected_revision ?? revision,
    provider_id: "provider",
    provider_name: "服务商",
    provider_available: true,
    model_id: "model",
    model_available: true,
    input_mode: "generate",
    prompt: typeof prompt === "string" ? promptTokensFromText(prompt) : (prompt ?? []),
    params: {},
    param_stash: {},
    references: [],
    errors: [],
    warnings: [],
    ...rest,
  };
}

export function makeNode(overrides: Partial<Node> = {}): Node {
  return {
    id: "node",
    project_id: "project",
    type: "image",
    name: "图片 1",
    name_is_auto: true,
    type_locked: false,
    current_asset_id: "",
    selected_version_id: "",
    next_version_number: 1,
    version_count: 0,
    text_body: "",
    node_references: [],
    draft_assets: [],
    ...overrides,
  };
}

export function makeCanvasNode(
  overrides: Partial<Omit<CanvasNode, "node">> & { node?: Partial<Node> } = {},
): CanvasNode {
  const { node, ...layout } = overrides;
  return { node: makeNode(node), x: 100, y: 100, width: 224, height: 126, z_index: 1, ...layout };
}

export function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "project",
    name: "测试项目",
    viewport: { x: 0, y: 0, zoom: 1 },
    node_count: 0,
    asset_count: 0,
    cover_media_url: "",
    cover_media_kind: "",
    ...overrides,
  };
}

export function makeVersion(overrides: Partial<NodeVersion> = {}): NodeVersion {
  const id = overrides.id ?? "version-1";
  return {
    id,
    project_id: "project",
    node_id: "node",
    task_id: `task-${id}`,
    version_number: 1,
    output_asset_id: `asset-${id}`,
    created_at: 0,
    selected: false,
    ...overrides,
  };
}

export function makeProvider(overrides: Partial<ProviderSummary> = {}): ProviderSummary {
  const baseURL = overrides.base_url ?? "https://provider.example/v1";
  return {
    id: overrides.id ?? "provider-a",
    name: "服务商",
    track: "text",
    preset_id: "",
    site_id: "",
    protocol: "openai",
    base_url: baseURL,
    has_api_key: true,
    api_key_masked: "sk-••••",
    effective_base_url: overrides.effective_base_url ?? baseURL,
    manual_models: [],
    discovered_models: [],
    models: ["model-a"],
    locked_by_tasks: false,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

export function makeTaskSummary(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "task-1",
    project_id: "project",
    node_id: "node",
    node_kind: "image",
    provider_id: "provider",
    model_id: "model",
    status: "queued",
    remote_task_id: "remote-1",
    supports_cancel: false,
    progress: 0,
    error_message: "",
    output_asset_id: "",
    created_at: 1,
    updated_at: 1,
    finished_at: 0,
    ...overrides,
  };
}

function defaultRoleMetadata(role: string): { label: string; fixed: boolean } {
  if (role === "first_frame") return { label: "首帧", fixed: true };
  if (role === "last_frame") return { label: "尾帧", fixed: true };
  if (role === "reference") return { label: "参考", fixed: false };
  return { label: role, fixed: false };
}

export function makeInputMode(overrides: Partial<InputMode> = {}): InputMode {
  const roles = overrides.roles ?? {};
  const defaultRoleMeta = Object.fromEntries(
    Object.keys(roles).map((role) => [role, defaultRoleMetadata(role)]),
  );
  return {
    id: "generate",
    label: "生成",
    roles,
    role_rules: {},
    role_meta: overrides.role_meta ?? defaultRoleMeta,
    limits: {},
    parameter_overrides: {},
    ...overrides,
  };
}

export function makeApplyVersionResult(
  draftValue: NodeDraft = makeDraft({ revision: 2, prompt: "version prompt" }),
  overrides: Partial<ApplyVersionConfigResult> = {},
): ApplyVersionConfigResult {
  return {
    draft: draftValue,
    skipped_removed_count: 0,
    skipped_removed_names: [],
    skipped_unwired_text_count: 0,
    skipped_unwired_text_names: [],
    ...overrides,
  };
}
