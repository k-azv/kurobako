import { activeLocale, activeMessages } from "@/lib/i18n";
import { renderValidationIssue } from "@/lib/validationMessages";

type ActiveMessages = ReturnType<typeof activeMessages>;
type ZeroArgMessageKey = {
  [Key in keyof ActiveMessages]-?: Parameters<ActiveMessages[Key]> extends [] ? Key : never;
}[keyof ActiveMessages];
type ErrorParams = Readonly<Record<string, string>>;

interface AppErrorIssue {
  code: string;
  field?: string;
  params?: Record<string, string>;
}

export interface AppErrorPayload {
  code: string;
  params?: Record<string, string>;
  issues?: AppErrorIssue[];
}

const APP_ERROR_PREFIX = "kurobako_err:";

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message.trim();
  if (typeof error === "string") return error.trim();
  return "";
}

function parseErrorParams(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const params: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") {
      params[key] = raw;
    } else if (typeof raw === "number" || typeof raw === "boolean") {
      params[key] = String(raw);
    }
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

function parseErrorIssues(value: unknown): AppErrorIssue[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const issues: AppErrorIssue[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.code !== "string" || record.code.trim() === "") continue;
    const issue: AppErrorIssue = { code: record.code.trim() };
    if (typeof record.field === "string" && record.field !== "") issue.field = record.field;
    const params = parseErrorParams(record.params);
    if (params) issue.params = params;
    issues.push(issue);
  }
  return issues.length > 0 ? issues : undefined;
}

export function parseAppError(error: unknown): AppErrorPayload | null {
  const text = errorText(error);
  if (!text) return null;
  const prefixIndex = text.indexOf(APP_ERROR_PREFIX);
  if (prefixIndex < 0) return null;
  const payloadText = text.slice(prefixIndex + APP_ERROR_PREFIX.length).trim();
  let decoded: unknown;
  try {
    decoded = JSON.parse(payloadText);
  } catch {
    return null;
  }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return null;
  const record = decoded as Record<string, unknown>;
  if (typeof record.code !== "string" || record.code.trim() === "") return null;
  const payload: AppErrorPayload = { code: record.code.trim() };
  const params = parseErrorParams(record.params);
  if (params) payload.params = params;
  const issues = parseErrorIssues(record.issues);
  if (issues) payload.issues = issues;
  return payload;
}

type ErrorMatcher = readonly [RegExp, string];

export function rawErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message.trim() : "";
}

function matchErrorMessage(raw: string, matchers: readonly ErrorMatcher[]): string | undefined {
  for (const [pattern, localized] of matchers) {
    if (pattern.test(raw)) {
      return localized;
    }
  }
  return undefined;
}

const libraryErrorMatchers: readonly ErrorMatcher[] = [
  [/folder is not empty/i, "该文件夹不为空，请先移出或删除其中的内容"],
  [/folder cycle/i, "不能将文件夹移动到自身或其子目录下"],
  [/folder not found/i, "目标文件夹不存在或已被删除"],
  [/scope mismatch/i, "目标文件夹不属于当前资源库范围"],
  [/item not found/i, "该资源库条目不存在或已被删除"],
  [/saved prompt not found/i, "该已保存提示词不存在或已被删除"],
  [/asset has no metadata/i, "该成果没有可保存的生成信息"],
  [/attachment was removed/i, "部分勾选的参考图片已被移除，列表已刷新，请重新确认"],
  [/name is required/i, "名称不能为空"],
  [/target node already has content/i, "目标节点已有内容，请拖入空节点或空白画布"],
  [/already exists/i, "目标位置已存在同名内容"],
  [/asset service is unavailable/i, "素材服务暂不可用，请稍后重试"],
  [/node has non-terminal tasks/i, "该节点正在执行生成任务，请等待完成后再操作"],
  [/generation version not found/i, "所选版本已不存在"],
  [/generation version output is incompatible/i, "该版本内容与节点类型不兼容"],
];

const taskActionErrorMatchers: readonly ErrorMatcher[] = [
  [/task is busy/i, "任务正在处理中，请稍后再试"],
  [/task state conflict/i, "任务状态已更新"],
  [/task cannot be cancelled/i, "当前阶段无法取消任务"],
  [/task not found/i, "任务记录不存在或已被删除"],
  [/task has no remote id/i, "任务尚未同步到远端，暂时无法重新查询"],
  [/engine paused for quit/i, "应用正在准备退出，暂时无法操作任务"],
  [/engine is not started/i, "任务服务尚未就绪，请稍后重试"],
];

const submitErrorMatchers: readonly ErrorMatcher[] = [
  [/node has non-terminal tasks/i, "节点已有未结束的生成任务"],
  [/execution driver unavailable/i, "所选模型的执行服务不可用"],
  [/provider not found/i, "所选服务商不可用"],
  [/driver conflict/i, "所选模型的执行服务正忙，请稍后重试"],
  [/config revision conflict/i, "节点配置已更新，请重新提交"],
  [/asset not ready/i, "素材尚未上传完成，请稍后重试"],
  [/task engine paused for quit/i, "应用正在准备退出，暂时无法提交任务"],
  [/task engine is not started/i, "任务服务尚未就绪，请稍后重试"],
  [/generation service is unavailable/i, "生成服务不可用，请稍后重试"],
  [/node not found/i, "节点已不存在"],
];

const remoteErrorMatchers: readonly ErrorMatcher[] = [
  [/\bloopback\b|non-loopback|非回环/i, "当前仅允许访问本机服务地址"],
  [
    /\bcontext deadline exceeded\b|\bi\/o timeout\b|\btimed out\b|\btimeout\b/i,
    "请求超时，请检查网络或服务地址",
  ],
  [
    /\bconnection refused\b|\bno such host\b|\bnetwork is unreachable\b|\bdial tcp\b|\bconnection reset by peer\b/i,
    "无法连接到服务地址",
  ],
  [/\bHTTP\s*401\b|\bstatus\s*401\b/i, "鉴权失败，请检查 API Key"],
  [/\bHTTP\s*402\b|\bstatus\s*402\b/i, "账号余额或额度不足"],
  [/\bHTTP\s*403\b|\bstatus\s*403\b/i, "当前账号无权限访问该服务"],
  [/\bHTTP\s*429\b|\bstatus\s*429\b/i, "请求过于频繁，请稍后重试"],
  [/\bHTTP\s*5\d{2}\b|\bstatus\s*5\d{2}\b/i, "远端服务暂时不可用，请稍后重试"],
  [
    /json:\s|cannot unmarshal|unexpected end of JSON|invalid character|unexpected EOF/i,
    "远端返回数据格式异常，请检查服务地址与协议",
  ],
  [/context canceled|request canceled/i, "请求已取消"],
];

const configurationErrorMatchers: readonly ErrorMatcher[] = [
  [/config revision conflict|revision conflict/i, "节点配置已更新，请重新提交"],
  [/node has non-terminal tasks/i, "节点已有未结束的生成任务"],
  [/provider has non-terminal tasks/i, "服务商仍有关联的未结束任务，暂时无法操作"],
  [/provider not found/i, "所选服务商不可用"],
  [/model not found/i, "所选模型不可用"],
  [/asset not ready/i, "素材尚未上传完成，请稍后重试"],
  [/asset not found/i, "素材不存在或已被删除"],
  [/selected version changed/i, "节点选中版本已变化，请重试"],
  [/node not found/i, "节点已不存在"],
  [/dynamic options are not supported/i, "当前模型不支持动态选项"],
  [/invalid provider configuration/i, "服务商配置无效"],
  [/provider configuration changed/i, "服务商配置已变更，请重试"],
  [/same-account confirmation|确认仍为同一账号/i, "更换密钥前需要确认仍为同一账号"],
  [/\brole\s*不能为空/i, "参考用途不能为空"],
  [/task engine is not started/i, "任务服务尚未就绪，请稍后重试"],
  [/engine paused for quit/i, "应用正在准备退出，暂时无法操作"],
  ...remoteErrorMatchers,
];

const providerErrorMatchers: readonly ErrorMatcher[] = [
  [/provider name already exists/i, "服务商名称已存在"],
  [/provider not found/i, "服务商不存在或已被删除"],
  [/provider has non-terminal tasks/i, "服务商仍有关联的未结束任务，暂时无法操作"],
  [/same-account confirmation|确认仍为同一账号/i, "更换密钥前需要确认仍为同一账号"],
  [/provider configuration changed/i, "服务商配置已变更，请重试"],
  [/invalid provider configuration/i, "服务商配置无效"],
  ...remoteErrorMatchers,
];

const chineseReasonPrefixes: readonly RegExp[] = [
  /^generation:\s*invalid provider configuration:\s*/i,
  /^generation:\s*provider has non-terminal tasks:\s*/i,
  /^generation:\s*provider api key change requires same-account confirmation:\s*/i,
];

const internalScopePrefix = /^(library|node|asset|project|generation|sqlite|platform):\s*/i;
const nestedScopeChain = /:\s*(library|node|asset|project|generation|sqlite|platform):.*$/i;
const residualScopePrefix = /^(library|node|asset|project|generation|sqlite|platform):/i;
const chineseCharacter = /[一-鿿]/;

const technicalPayloadPatterns: readonly RegExp[] = [
  /https?:\/\//i,
  /\bHTTP\s+\d{3}\b/i,
  /(\{|\[)\s*"[^"]+"\s*:/,
  /\b(dial tcp|SQLITE_|invalid character|context deadline exceeded|connection refused|no such host|status_code|base_resp|unexpected EOF)\b/i,
  /\b[a-z]+_[a-z0-9_]+\b/,
  /\b(?:sql|x509|tls|panic):/i,
];

function isSafeChineseMessage(message: string): boolean {
  return (
    chineseCharacter.test(message) &&
    !residualScopePrefix.test(message) &&
    !technicalPayloadPatterns.some((pattern) => pattern.test(message))
  );
}

function sanitizeErrorMessage(
  error: unknown,
  matchers: readonly ErrorMatcher[],
  fallback: string,
): string {
  const raw = rawErrorMessage(error);
  if (!raw) {
    return fallback;
  }
  for (const prefix of chineseReasonPrefixes) {
    if (!prefix.test(raw)) continue;
    const reason = raw.replace(prefix, "").trim().replace(/。$/, "");
    if (isSafeChineseMessage(reason)) {
      return reason;
    }
  }
  const localized = matchErrorMessage(raw, matchers);
  if (localized !== undefined) {
    return localized;
  }
  let stripped = raw;
  while (internalScopePrefix.test(stripped)) {
    stripped = stripped.replace(internalScopePrefix, "");
  }
  stripped = stripped.replace(nestedScopeChain, "").trim().replace(/。$/, "");
  return isSafeChineseMessage(stripped) ? stripped : fallback;
}

const SIMPLE_ERROR_MESSAGE_KEYS: Readonly<Record<string, ZeroArgMessageKey>> = {
  internal_error: "errInternalError",
  library_operation_failed: "errLibraryOperationFailed",
  task_operation_failed: "errTaskOperationFailed",
  submit_failed: "errSubmitFailed",
  configuration_operation_failed: "errConfigurationOperationFailed",
  provider_operation_failed: "errProviderOperationFailed",
  media_operation_failed: "errMediaOperationFailed",
  read_text_failed: "errReadTextFailed",
  project_id_required: "errProjectIdRequired",
  name_required: "errNameRequired",
  project_not_found: "errProjectNotFound",
  project_has_active_tasks: "errProjectHasActiveTasks",
  invalid_viewport: "errInvalidViewport",
  invalid_canvas_position: "errInvalidCanvasPosition",
  node_wrong_project: "errNodeWrongProject",
  node_not_on_canvas: "errNodeNotOnCanvas",
  library_text_node_missing_asset: "errLibraryTextNodeMissingAsset",
  project_reclaim_failed: "errProjectReclaimFailed",
  node_id_required: "errNodeIdRequired",
  node_not_found: "errNodeNotFound",
  node_already_exists: "errNodeAlreadyExists",
  node_not_empty: "errNodeNotEmpty",
  asset_not_ready: "errAssetNotReady",
  config_revision_conflict: "errConfigRevisionConflict",
  config_validation_failed: "errConfigValidationFailed",
  undo_target_changed: "errUndoTargetChanged",
  undo_target_type_changed: "errUndoTargetTypeChanged",
  undo_target_content_changed: "errUndoTargetContentChanged",
  undo_target_text_changed: "errUndoTargetTextChanged",
  version_not_found: "errVersionNotFound",
  cannot_delete_selected_version: "errCannotDeleteSelectedVersion",
  selected_version_changed: "errSelectedVersionChanged",
  version_output_incompatible: "errVersionOutputIncompatible",
  restore_media_deleted: "errRestoreMediaDeleted",
  node_locked: "errNodeLocked",
  model_node_kind_mismatch: "errModelNodeKindMismatch",
  input_mode_unsupported: "errInputModeUnsupported",
  provider_unavailable_reselect: "errProviderUnavailableReselect",
  model_unavailable_reselect: "errModelUnavailableReselect",
  text_asset_cannot_be_config_reference: "errTextAssetCannotBeConfigReference",
  text_asset_cannot_be_prompt_attachment: "errTextAssetCannotBePromptAttachment",
  reference_text_not_accepted: "errReferenceTextNotAccepted",
  reference_media_kind_not_accepted: "errReferenceMediaKindNotAccepted",
  no_available_reference_role: "errNoAvailableReferenceRole",
  cannot_reference_self: "errCannotReferenceSelf",
  cannot_reference_cross_project: "errCannotReferenceCrossProject",
  node_already_referenced: "errNodeAlreadyReferenced",
  incompatible_node_reference: "errIncompatibleNodeReference",
  source_text_empty: "errSourceTextEmpty",
  source_node_empty: "errSourceNodeEmpty",
  source_node_asset_unavailable: "errSourceNodeAssetUnavailable",
  node_config_not_loaded: "errNodeConfigNotLoaded",
  text_reference_cannot_reorder: "errTextReferenceCannotReorder",
  reference_role_required: "errReferenceRoleRequired",
  reference_asset_required: "errReferenceAssetRequired",
  reference_slot_index_required: "errReferenceSlotIndexRequired",
  reference_slot_out_of_range: "errReferenceSlotOutOfRange",
  duplicate_reference_slot_id: "errDuplicateReferenceSlotId",
  project_media_asset_required: "errProjectMediaAssetRequired",
  unknown_reference_slot_kind: "errUnknownReferenceSlotKind",
  independent_asset_invalid: "errIndependentAssetInvalid",
  invalid_params_json: "errInvalidParamsJson",
  version_missing_metadata: "errVersionMissingMetadata",
  version_metadata_wrong_project: "errVersionMetadataWrongProject",
  saved_prompt_attachment_incompatible: "errSavedPromptAttachmentIncompatible",
  saved_prompt_node_kind_mismatch: "errSavedPromptNodeKindMismatch",
  saved_prompt_service_unavailable: "errSavedPromptServiceUnavailable",
  source_node_id_required: "errSourceNodeIdRequired",
  source_node_not_found: "errSourceNodeNotFound",
  source_node_kind_mismatch: "errSourceNodeKindMismatch",
  source_node_content_changed: "errSourceNodeContentChanged",
  text_node_required: "errTextNodeRequired",
  node_content_incompatible: "errNodeContentIncompatible",
  node_asset_kind_incompatible: "errNodeAssetKindIncompatible",
  node_type_locked: "errNodeTypeLocked",
  invalid_node_type: "errInvalidNodeType",
  prompt_ref_not_frozen: "errPromptRefNotFrozen",
  generation_service_unavailable: "errGenerationServiceUnavailable",
  library_service_unavailable: "errLibraryServiceUnavailable",
  asset_id_required: "errAssetIdRequired",
  asset_not_found: "errAssetNotFound",
  blob_not_found: "errBlobNotFound",
  upload_in_progress: "errUploadInProgress",
  upload_not_pending: "errUploadNotPending",
  upload_not_removable: "errUploadNotRemovable",
  asset_in_use: "errAssetInUse",
  invalid_media: "errInvalidMedia",
  media_empty: "errMediaEmpty",
  unsupported_image_format: "errUnsupportedImageFormat",
  unsupported_media_format: "errUnsupportedMediaFormat",
  invalid_media_kind: "errInvalidMediaKind",
  media_decode_failed: "errMediaDecodeFailed",
  media_no_playable_stream: "errMediaNoPlayableStream",
  media_type_mismatch: "errMediaTypeMismatch",
  invalid_image_dimensions: "errInvalidImageDimensions",
  invalid_media_duration: "errInvalidMediaDuration",
  export_source_missing: "errExportSourceMissing",
  export_path_required: "errExportPathRequired",
  export_target_invalid: "errExportTargetInvalid",
  export_failed: "errExportFailed",
  folder_not_empty: "errFolderNotEmpty",
  folder_cycle: "errFolderCycle",
  folder_not_found: "errFolderNotFound",
  library_scope_mismatch: "errLibraryScopeMismatch",
  invalid_library_scope: "errInvalidLibraryScope",
  library_item_not_found: "errLibraryItemNotFound",
  saved_prompt_not_found: "errSavedPromptNotFound",
  asset_no_metadata: "errAssetNoMetadata",
  attachment_removed: "errAttachmentRemoved",
  already_exists: "errAlreadyExists",
  library_non_media_item: "errLibraryNonMediaItem",
  library_non_text_item: "errLibraryNonTextItem",
  library_asset_missing_blob: "errLibraryAssetMissingBlob",
  asset_service_unavailable: "errAssetServiceUnavailable",
  provider_name_conflict: "errProviderNameConflict",
  provider_not_found: "errProviderNotFound",
  provider_locked: "errProviderLocked",
  provider_locked_update: "errProviderLockedUpdate",
  provider_locked_delete: "errProviderLockedDelete",
  provider_key_confirmation_required: "errProviderKeyConfirmationRequired",
  provider_config_changed: "errProviderConfigChanged",
  provider_dynamic_options_unsupported: "errProviderDynamicOptionsUnsupported",
  provider_config_invalid: "errProviderConfigInvalid",
  provider_key_keep_and_clear: "errProviderKeyKeepAndClear",
  provider_name_required: "errProviderNameRequired",
  provider_media_preset_required: "errProviderMediaPresetRequired",
  provider_media_preset_no_protocol: "errProviderMediaPresetNoProtocol",
  provider_invalid_site: "errProviderInvalidSite",
  provider_media_preset_no_manual_models: "errProviderMediaPresetNoManualModels",
  provider_invalid_preset: "errProviderInvalidPreset",
  provider_custom_no_site: "errProviderCustomNoSite",
  provider_invalid_protocol: "errProviderInvalidProtocol",
  provider_invalid_track: "errProviderInvalidTrack",
  provider_base_url_required: "errProviderBaseUrlRequired",
  provider_base_url_invalid: "errProviderBaseUrlInvalid",
  provider_base_url_has_userinfo: "errProviderBaseUrlHasUserinfo",
  provider_base_url_scheme: "errProviderBaseUrlScheme",
  provider_base_url_missing_host: "errProviderBaseUrlMissingHost",
  provider_base_url_has_query_or_fragment: "errProviderBaseUrlHasQueryOrFragment",
  provider_reuse_key_requires_saved: "errProviderReuseKeyRequiresSaved",
  provider_endpoint_missing: "errProviderEndpointMissing",
  task_busy: "errTaskBusy",
  task_state_conflict: "errTaskStateConflict",
  task_cannot_cancel: "errTaskCannotCancel",
  task_not_found: "errTaskNotFound",
  task_no_remote_id: "errTaskNoRemoteId",
  task_engine_paused: "errTaskEnginePaused",
  task_engine_not_started: "errTaskEngineNotStarted",
  execution_driver_unavailable: "errExecutionDriverUnavailable",
  execution_driver_busy: "errExecutionDriverBusy",
  model_not_found: "errModelNotFound",
  voice_list_empty: "errVoiceListEmpty",
  remote_loopback_only: "errRemoteLoopbackOnly",
  remote_timeout: "errRemoteTimeout",
  remote_connection_failed: "errRemoteConnectionFailed",
  remote_canceled: "errRemoteCanceled",
  remote_invalid_url: "errRemoteInvalidUrl",
  remote_auth_failed: "errRemoteAuthFailed",
  remote_insufficient_balance: "errRemoteInsufficientBalance",
  remote_permission_denied: "errRemotePermissionDenied",
  remote_rate_limited: "errRemoteRateLimited",
  remote_service_unavailable: "errRemoteServiceUnavailable",
  remote_invalid_response: "errRemoteInvalidResponse",
  remote_business_error: "errRemoteBusinessError",
  undo_command_id_required: "errUndoCommandIdRequired",
  undo_invalid_scope: "errUndoInvalidScope",
};

function intParam(params: ErrorParams, key: string): number {
  const value = Number.parseInt(params[key] ?? "", 10);
  return Number.isFinite(value) ? value : 0;
}

type ParameterizedErrorRenderer = (messages: ActiveMessages, params: ErrorParams) => string;

const PARAMETERIZED_ERROR_RENDERERS: Readonly<Record<string, ParameterizedErrorRenderer>> = {
  reference_role_unsupported: (messages, params) =>
    messages.errReferenceRoleUnsupported(params.role ?? ""),
  reference_kind_role_incompatible: (messages, params) =>
    messages.errReferenceKindRoleIncompatible(params.kind ?? "", params.role ?? ""),
  reference_role_limit_exceeded: (messages, params) =>
    messages.errReferenceRoleLimitExceeded(intParam(params, "max"), params.role ?? ""),
  reference_role_exclusive: (messages, params) =>
    messages.errReferenceRoleExclusive(params.role ?? ""),
  reference_kind_limit_exceeded: (messages, params) =>
    messages.errReferenceKindLimitExceeded(intParam(params, "max"), params.kind ?? ""),
  reference_media_limit_exceeded: (messages, params) =>
    messages.errReferenceMediaLimitExceeded(intParam(params, "max")),
  image_dimensions_exceed_side: (messages, params) =>
    messages.errImageDimensionsExceedSide(intParam(params, "maxSide")),
  image_dimensions_exceed_pixels: (messages, params) =>
    messages.errImageDimensionsExceedPixels(intParam(params, "maxPixels")),
  remote_request_failed: (messages, params) =>
    messages.errRemoteRequestFailed(params.action ?? "other"),
};

function renderAppErrorPayload(
  payload: AppErrorPayload,
  messages: ActiveMessages,
): string | undefined {
  if (payload.code === "config_validation_failed") {
    const issues = payload.issues ?? [];
    if (issues.length > 0) {
      const separator = activeLocale().toLowerCase().startsWith("zh") ? "；" : "; ";
      return issues.map(renderValidationIssue).join(separator);
    }
    return messages.errConfigValidationFailed();
  }
  const parameterized = PARAMETERIZED_ERROR_RENDERERS[payload.code];
  if (parameterized) return parameterized(messages, payload.params ?? {});
  const key = SIMPLE_ERROR_MESSAGE_KEYS[payload.code];
  if (!key) return undefined;
  return messages[key]();
}

type ApiErrorDomain = "general" | "library" | "task" | "submit" | "configuration" | "provider";

function domainFallback(domain: ApiErrorDomain, messages: ActiveMessages): string {
  switch (domain) {
    case "library":
      return messages.errLibraryOperationFailed();
    case "task":
      return messages.errTaskOperationFailed();
    case "submit":
      return messages.errSubmitFailed();
    case "configuration":
      return messages.errConfigurationOperationFailed();
    case "provider":
      return messages.errProviderOperationFailed();
    case "general":
      return messages.errInternalError();
  }
}

function translateStructuredError(error: unknown, fallback: string): string | undefined {
  const payload = parseAppError(error);
  if (!payload) return undefined;
  if (payload.code === "internal_error") return fallback;
  return renderAppErrorPayload(payload, activeMessages()) ?? fallback;
}

export function translateLibraryError(error: unknown, fallback?: string): string {
  const resolvedFallback = fallback ?? activeMessages().errLibraryOperationFailed();
  const structured = translateStructuredError(error, resolvedFallback);
  if (structured !== undefined) return structured;
  return sanitizeErrorMessage(
    error,
    [...libraryErrorMatchers, ...configurationErrorMatchers],
    resolvedFallback,
  );
}

export function translateTaskActionError(error: unknown): string {
  const resolvedFallback = activeMessages().errTaskOperationFailed();
  const structured = translateStructuredError(error, resolvedFallback);
  if (structured !== undefined) return structured;
  return sanitizeErrorMessage(
    error,
    [...taskActionErrorMatchers, ...remoteErrorMatchers],
    resolvedFallback,
  );
}

export function translateSubmitError(error: unknown): string {
  const resolvedFallback = activeMessages().errSubmitFailed();
  const structured = translateStructuredError(error, resolvedFallback);
  if (structured !== undefined) return structured;
  return sanitizeErrorMessage(
    error,
    [...submitErrorMatchers, ...remoteErrorMatchers],
    resolvedFallback,
  );
}

export function translateConfigurationError(error: unknown, fallback?: string): string {
  const resolvedFallback = fallback ?? activeMessages().errConfigurationOperationFailed();
  const structured = translateStructuredError(error, resolvedFallback);
  if (structured !== undefined) return structured;
  return sanitizeErrorMessage(error, configurationErrorMatchers, resolvedFallback);
}

export function translateProviderError(error: unknown, fallback?: string): string {
  const resolvedFallback = fallback ?? activeMessages().errProviderOperationFailed();
  const structured = translateStructuredError(error, resolvedFallback);
  if (structured !== undefined) return structured;
  return sanitizeErrorMessage(error, providerErrorMatchers, resolvedFallback);
}

export function formatApiError(
  error: unknown,
  domain: ApiErrorDomain = "general",
  fallback?: string,
): string {
  const messages = activeMessages();
  const resolvedFallback = fallback ?? domainFallback(domain, messages);
  const payload = parseAppError(error);
  if (payload) {
    if (payload.code === "internal_error") return resolvedFallback;
    return renderAppErrorPayload(payload, messages) ?? resolvedFallback;
  }
  if (isMissingNode(error)) return messages.errNodeNotFound();
  switch (domain) {
    case "library":
      return translateLibraryError(error, resolvedFallback);
    case "task":
      return translateTaskActionError(error);
    case "submit":
      return translateSubmitError(error);
    case "configuration":
      return translateConfigurationError(error, resolvedFallback);
    case "provider":
      return translateProviderError(error, resolvedFallback);
    case "general":
      return translateConfigurationError(error, resolvedFallback);
  }
}

export function isMissingNode(error: unknown): boolean {
  const payload = parseAppError(error);
  if (payload) return payload.code === "node_not_found";
  return error instanceof Error && error.message.startsWith("node: not found");
}

export function isRevisionConflict(message: string): boolean {
  const payload = parseAppError(message);
  if (payload) return payload.code === "config_revision_conflict";
  return /config revision conflict|revision conflict/i.test(message);
}

export function isRemovedAttachmentError(error: unknown): boolean {
  const payload = parseAppError(error);
  if (payload) return payload.code === "attachment_removed";
  return /attachment was removed|已移除|不可用/i.test(rawErrorMessage(error));
}

export function isMissingUndoAssetError(error: unknown): boolean {
  const payload = parseAppError(error);
  if (payload) {
    return payload.code === "restore_media_deleted" || payload.code === "asset_not_found";
  }
  const raw = rawErrorMessage(error);
  if (
    /asset:\s*not found/i.test(raw) ||
    /asset\s+not\s+found/i.test(raw) ||
    /素材已删除|素材不存在或已被删除/.test(raw)
  ) {
    return true;
  }
  const message = translateLibraryError(error).toLowerCase();
  return (
    message.includes("素材已删除") ||
    message.includes("素材不存在或已被删除") ||
    (message.includes("asset") && (message.includes("not found") || message.includes("已删除")))
  );
}
