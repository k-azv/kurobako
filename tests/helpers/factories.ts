import type {
  ApplyVersionConfigResult,
  Asset,
  CanvasNode,
  EvaluatedMode,
  EvaluatedNodeConfig,
  EvaluatedParam,
  MediaPreview,
  ModelSummary,
  Node,
  NodeConfig,
  NodeVersion,
  Project,
  PromptToken,
  ProviderSummary,
  ReferenceSlot,
  TaskSummary,
} from "@/mygo";
import { promptTokensFromText } from "@/lib/promptTokens";
import { deriveTaskUnit, type TaskUnit } from "@/lib/taskState";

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
    has_derivation: false,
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
    has_derivation: false,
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

export type NodeConfigOverrides = Omit<Partial<NodeConfig>, "prompt"> & {
  prompt?: string | PromptToken[];
};

export function makeInputMode(overrides: Partial<EvaluatedMode> = {}): EvaluatedMode {
  const roles = overrides.roles ?? {};
  const defaultRoleMeta = Object.fromEntries(
    Object.keys(roles).map((role) => [role, defaultRoleMetadata(role)]),
  );
  return {
    id: "generate",
    roles,
    role_rules: {},
    role_meta: overrides.role_meta ?? defaultRoleMeta,
    limits: {},
    ...overrides,
  };
}

export function makeEvaluatedParam(overrides: Partial<EvaluatedParam> = {}): EvaluatedParam {
  const value = overrides.effective_value ?? "value";
  return {
    key: "parameter",
    kind: "select",
    placement: "popover",
    group: "common",
    effective_value: value,
    default_value: overrides.default_value ?? value,
    locked: false,
    disabled: false,
    options: [],
    dynamic_options: false,
    allow_custom_value: false,
    severity: "none",
    ...overrides,
  };
}

export function makeEvaluatedConfig(
  overrides: Partial<EvaluatedNodeConfig> = {},
): EvaluatedNodeConfig {
  return {
    model_status: "available",
    protected_mode: false,
    provider_name: "供应商",
    model_display_name: "模型",
    active_mode: "generate",
    modes: [makeInputMode()],
    parameters: [],
    summary_items: [],
    input_path_issues: [],
    submit_errors: [],
    warnings: [],
    can_submit: true,
    ...overrides,
  };
}

export function makeModelSummary(overrides: Partial<ModelSummary> = {}): ModelSummary {
  return {
    provider_id: "provider",
    provider_name: "供应商",
    model_id: "model",
    display_name: "模型",
    node_kind: "image",
    binding_display_name: "Binding",
    ...overrides,
  };
}

export function makeConfig(overrides: NodeConfigOverrides = {}): NodeConfig {
  const { prompt, evaluated, ...rest } = overrides;
  const revision = overrides.revision ?? 1;
  return {
    revision,
    expected_revision: overrides.expected_revision ?? revision,
    provider_id: "provider",
    provider_name: "供应商",
    model_id: "model",
    input_mode: "generate",
    candidate_count: 1,
    prompt: typeof prompt === "string" ? promptTokensFromText(prompt) : (prompt ?? []),
    params: {},
    references: [],
    evaluated: evaluated ?? makeEvaluatedConfig(),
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
    created_at: 1,
    updated_at: 1,
    cover_media_url: "",
    cover_media_kind: "",
    cover_thumbnail_url: "",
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
    batch_id: "",
    batch_index: 0,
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
    id: "provider-a",
    name: "供应商",
    preset_id: "",
    site_id: "",
    base_url: baseURL,
    effective_base_url: overrides.effective_base_url ?? baseURL,
    has_api_key: true,
    api_key_masked: "sk-••••",
    active_task_count: 0,
    supports_discovery: false,
    models: [],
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
    target_kind: "node",
    driver_kind: "cloud",
    operation: "",
    source_node_id: "",
    derived_params_json: "{}",
    output_node_id: "",
    batch_id: "",
    batch_index: 0,
    provider_id: "provider",
    model_id: "model",
    status: "pending",
    submit_evidence: "not_sent",
    cancel_capability: "none",
    allowed_actions: ["withdraw"],
    protected_mode: false,
    remote_task_id: "",
    progress: 0,
    finish_reason: "",
    error_code: "",
    error_params: {},
    output_asset_id: "",
    version_id: "",
    version_number: 0,
    created_at: 1,
    updated_at: 1,
    finished_at: 0,
    hidden_at: 0,
    ...overrides,
  };
}

export function makeTaskUnit(overrides: Partial<TaskSummary> = {}): TaskUnit {
  return deriveTaskUnit([makeTaskSummary(overrides)]);
}

export function makeBatchTaskMembers(
  batchID: string,
  statuses: readonly TaskSummary["status"][],
  overrides: Partial<TaskSummary> = {},
): TaskSummary[] {
  const members = statuses.map((status, index) => {
    const terminal =
      status === "succeeded" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "abandoned";
    return makeTaskSummary({
      id: `${batchID}-${index}`,
      batch_id: batchID,
      batch_index: index,
      status,
      submit_evidence: status === "pending" ? "not_sent" : "accepted",
      allowed_actions: status === "failed" ? ["retry"] : [],
      progress: terminal ? 1 : 0,
      finished_at: terminal ? index + 2 : 0,
      ...overrides,
    });
  });
  if (overrides.batch_allowed_actions !== undefined) {
    return members;
  }
  const nonTerminal = members.filter(
    (member) =>
      member.status === "pending" ||
      member.status === "submitting" ||
      member.status === "queued" ||
      member.status === "running" ||
      member.status === "archiving" ||
      member.status === "uncertain",
  );
  const batchActions: TaskSummary["allowed_actions"] = [];
  if (members.some((member) => member.allowed_actions.includes("open_settings"))) {
    batchActions.push("open_settings");
  }
  if (nonTerminal.length > 0) {
    if (nonTerminal.every((member) => member.status === "pending")) {
      batchActions.push("withdraw");
    } else if (
      members.some((member) => member.allowed_actions.includes("cancel")) ||
      nonTerminal.some(
        (member) =>
          member.status === "pending" ||
          (member.status === "submitting" && member.submit_evidence === "not_sent"),
      )
    ) {
      batchActions.push("cancel");
    }
    if (members.some((member) => member.allowed_actions.includes("refresh"))) {
      batchActions.push("refresh");
    }
    const allAbandonSafe = nonTerminal.every(
      (member) =>
        member.status !== "submitting" &&
        (member.status !== "archiving" || member.allowed_actions.includes("abandon")),
    );
    if (allAbandonSafe && members.some((member) => member.allowed_actions.includes("abandon"))) {
      batchActions.push("abandon");
    }
  } else if (members.some((member) => member.allowed_actions.includes("retry"))) {
    batchActions.push("retry_failed");
  }
  return members.map((member) => ({
    ...member,
    batch_allowed_actions: batchActions.length > 0 ? [...batchActions] : undefined,
  }));
}

function defaultRoleMetadata(role: string): { fixed: boolean } {
  return { fixed: role === "first_frame" || role === "last_frame" };
}

export function makeDerivedTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return makeTaskSummary({
    id: "task-derived-1",
    node_id: "",
    node_kind: "video",
    target_kind: "derived",
    driver_kind: "local",
    operation: "video_trim",
    source_node_id: "node-src",
    output_node_id: "",
    provider_id: "",
    model_id: "",
    status: "queued",
    submit_evidence: "accepted",
    cancel_capability: "none",
    allowed_actions: ["cancel"],
    progress: 0,
    created_at: 100,
    updated_at: 100,
    ...overrides,
  });
}

export function makeApplyVersionResult(
  configValue: NodeConfig = makeConfig({ revision: 2, prompt: "version prompt" }),
  overrides: Partial<ApplyVersionConfigResult> = {},
): ApplyVersionConfigResult {
  return {
    config: configValue,
    skipped_removed_count: 0,
    skipped_removed_names: [],
    skipped_unwired_text_count: 0,
    skipped_unwired_text_names: [],
    ...overrides,
  };
}
