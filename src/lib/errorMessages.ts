import type { JobSummary } from "@/api/client";
import { activeLocale, activeMessages } from "@/lib/i18n";
import { IMAGE_INPAINT_MAX_PROMPT_RUNES } from "@/lib/imageInpaint";
import { tryTaskErrorMessage } from "@/lib/taskState";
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

export function encodeAppError(code: string, params?: ErrorParams): string {
  const payload: AppErrorPayload = { code };
  if (params && Object.keys(params).length > 0) {
    payload.params = { ...params };
  }
  return `${APP_ERROR_PREFIX}${JSON.stringify(payload)}`;
}

function parseErrorPayloadRecord(record: Record<string, unknown>): AppErrorPayload | null {
  if (typeof record.code !== "string" || record.code.trim() === "") return null;
  const payload: AppErrorPayload = { code: record.code.trim() };
  const params = parseErrorParams(record.params);
  if (params) payload.params = params;
  const issues = parseErrorIssues(record.issues);
  if (issues) payload.issues = issues;
  return payload;
}

export function parseAppError(error: unknown): AppErrorPayload | null {
  if (typeof error === "object" && error !== null && !(error instanceof Error)) {
    if (Array.isArray(error)) return null;
    return parseErrorPayloadRecord(error as Record<string, unknown>);
  }
  let text = "";
  if (error instanceof Error) text = error.message.trim();
  else if (typeof error === "string") text = error.trim();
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
  return parseErrorPayloadRecord(decoded as Record<string, unknown>);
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

const SIMPLE_ERROR_MESSAGE_KEYS: Readonly<Record<string, ZeroArgMessageKey>> = {
  internal_error: "errInternalError",
  library_operation_failed: "errLibraryOperationFailed",
  task_operation_failed: "errTaskOperationFailed",
  submit_failed: "errSubmitFailed",
  configuration_operation_failed: "errConfigurationOperationFailed",
  provider_operation_failed: "errProviderOperationFailed",
  locale_unsupported: "errLocaleUnsupported",
  media_operation_failed: "errMediaOperationFailed",
  read_text_failed: "errReadTextFailed",
  project_id_required: "errProjectIdRequired",
  name_required: "errNameRequired",
  project_not_found: "errProjectNotFound",
  project_has_active_tasks: "errProjectHasActiveTasks",
  invalid_viewport: "errInvalidViewport",
  invalid_canvas_position: "errInvalidCanvasPosition",
  invalid_canvas_layout: "errInvalidCanvasLayout",
  canvas_group_not_found: "errCanvasGroupNotFound",
  invalid_canvas_group_color: "errInvalidCanvasGroupColor",
  canvas_node_already_grouped: "errCanvasNodeAlreadyGrouped",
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
  retry_node_kind_mismatch: "errRetryNodeKindMismatch",
  retry_model_binding_changed: "errRetryModelBindingChanged",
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
  unsupported_derivation_operation: "errUnsupportedDerivationOperation",
  invalid_derivation_params: "errInvalidDerivationParams",
  derivation_output_format_mismatch: "errDerivationOutputFormatMismatch",
  inpaint_model_unsupported: "errInpaintModelUnsupported",
  inpaint_invalid_resolution: "errInpaintInvalidResolution",
  unsupported_image_edit_model: "errUnsupportedImageEditModel",
  provider_id_required: "errProviderIdRequired",
  model_id_required: "errModelIdRequired",
  invalid_request_body: "errInvalidRequestBody",
  input_empty: "taskErrInputEmpty",
  input_format_unsupported: "taskErrInputFormatUnsupported",
  image_prompt_missing: "taskErrImagePromptMissing",
  download_empty: "taskErrDownloadEmpty",
  download_url_empty: "taskErrDownloadUrlEmpty",
  download_json_error: "taskErrDownloadJsonError",
  empty_image_output: "taskErrEmptyImageOutput",
  empty_media_output: "taskErrEmptyMediaOutput",
  response_too_large: "taskErrResponseTooLarge",
  invalid_output_media: "taskErrInvalidOutputMedia",
  direct_output_url_expired: "taskErrDirectOutputUrlExpired",
  content_safety_rejected: "taskErrContentSafetyRejected",
  canceled: "taskErrCanceled",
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
  invalid_video_frame_mode: "errInvalidVideoFrameMode",
  invalid_video_frame_timestamp: "errInvalidVideoFrameTimestamp",
  video_frame_extract_timeout: "errVideoFrameExtractTimeout",
  video_frame_extract_canceled: "errVideoFrameExtractCanceled",
  video_frame_output_too_large: "errVideoFrameOutputTooLarge",
  ffmpeg_not_found: "errFfmpegNotFound",
  video_trim_invalid_range: "errVideoTrimInvalidRange",
  video_trim_too_short: "errVideoTrimTooShort",
  video_trim_full_range_unchanged: "errVideoTrimFullRangeUnchanged",
  video_speed_invalid_params: "errVideoSpeedInvalidParams",
  video_speed_unchanged: "errVideoSpeedUnchanged",
  video_speed_reverse_too_long: "errVideoSpeedReverseTooLong",
  video_speed_reverse_memory_limit: "errVideoSpeedReverseMemoryLimit",
  video_speed_output_too_short: "errVideoSpeedOutputTooShort",
  audio_fade_invalid_params: "errAudioFadeInvalidParams",
  audio_fade_source_too_short: "errAudioFadeSourceTooShort",
  audio_fade_too_short: "errAudioFadeTooShort",
  audio_fade_overlap: "errAudioFadeOverlap",
  audio_fade_unchanged: "errAudioFadeUnchanged",
  video_mux_invalid_params: "errVideoMuxInvalidParams",
  video_mux_invalid_offset: "errVideoMuxInvalidOffset",
  video_mux_output_too_short: "errVideoMuxOutputTooShort",
  video_mux_source_no_audio: "errVideoMuxSourceNoAudio",
  video_mux_silent_output: "errVideoMuxSilentOutput",
  video_overlay_text_invalid_params: "errVideoOverlayTextInvalidParams",
  video_overlay_text_empty_text: "errVideoOverlayTextEmptyText",
  video_overlay_text_invalid_range: "errVideoOverlayTextInvalidRange",
  video_overlay_text_font_unavailable: "errVideoOverlayTextFontUnavailable",
  video_overlay_text_filter_unavailable: "errVideoOverlayTextFilterUnavailable",
  video_watermark_invalid_params: "errVideoWatermarkInvalidParams",
  local_transcode_failed: "errLocalTranscodeFailed",
  local_transcode_interrupted: "errLocalTranscodeInterrupted",
  local_job_not_found: "errLocalJobNotFound",
  local_job_state_conflict: "errLocalJobStateConflict",
  export_source_missing: "errExportSourceMissing",
  export_path_required: "errExportPathRequired",
  export_target_invalid: "errExportTargetInvalid",
  export_failed: "errExportFailed",
  export_target_not_found: "errExportTargetNotFound",
  export_target_not_writable: "errExportTargetNotWritable",
  export_source_changed: "errExportSourceChanged",
  export_cancelled: "errExportCancelled",
  batch_export_busy: "errBatchExportBusy",
  export_directory_forbidden: "errExportDirectoryForbidden",
  export_directory_missing: "errExportDirectoryMissing",
  export_job_id_required: "errExportJobIdRequired",
  export_items_required: "errExportItemsRequired",
  export_invalid_source: "errExportInvalidSource",
  folder_not_empty: "errFolderNotEmpty",
  folder_cycle: "errFolderCycle",
  folder_not_found: "errFolderNotFound",
  library_scope_mismatch: "errLibraryScopeMismatch",
  invalid_library_scope: "errInvalidLibraryScope",
  library_item_not_found: "errLibraryItemNotFound",
  saved_prompt_not_found: "errSavedPromptNotFound",
  design_sheet_not_found: "errDesignSheetNotFound",
  design_sheet_empty: "errDesignSheetEmpty",
  design_sheet_limit_exceeded: "errDesignSheetLimitExceeded",
  invalid_design_sheet_item: "errInvalidDesignSheetItem",
  design_sheet_already_referenced: "errDesignSheetAlreadyReferenced",
  design_sheet_invalid: "errDesignSheetInvalid",
  design_sheet_missing: "errDesignSheetMissing",
  design_sheet_unavailable_in_mode: "errDesignSheetUnavailableInMode",
  design_sheet_no_compatible_inputs: "errDesignSheetNoCompatibleInputs",
  asset_no_metadata: "errAssetNoMetadata",
  attachment_removed: "errAttachmentRemoved",
  already_exists: "errAlreadyExists",
  library_non_media_item: "errLibraryNonMediaItem",
  library_non_text_item: "errLibraryNonTextItem",
  library_asset_missing_blob: "errLibraryAssetMissingBlob",
  asset_service_unavailable: "errAssetServiceUnavailable",
  provider_name_conflict: "errProviderNameConflict",
  provider_store_protected: "errProviderStoreProtected",
  provider_identity_immutable: "errProviderIdentityImmutable",
  provider_config_file_forbidden: "errProviderConfigFileForbidden",
  provider_model_id_duplicate: "errProviderModelIdDuplicate",
  provider_model_binding_invalid: "errProviderModelBindingInvalid",
  provider_model_rebind_kind_mismatch: "errProviderModelRebindKindMismatch",
  provider_model_same_as_invalid: "errProviderModelSameAsInvalid",
  provider_not_found: "errProviderNotFound",
  provider_locked: "errProviderLocked",
  provider_locked_delete: "errProviderLockedDelete",
  provider_config_changed: "errProviderConfigChanged",
  provider_dynamic_options_unsupported: "errProviderDynamicOptionsUnsupported",
  provider_config_invalid: "errProviderConfigInvalid",
  provider_name_required: "errProviderNameRequired",
  provider_invalid_site: "errProviderInvalidSite",
  provider_invalid_preset: "errProviderInvalidPreset",
  provider_custom_no_site: "errProviderCustomNoSite",
  provider_base_url_required: "errProviderBaseUrlRequired",
  provider_base_url_invalid: "errProviderBaseUrlInvalid",
  provider_base_url_has_userinfo: "errProviderBaseUrlHasUserinfo",
  provider_base_url_scheme: "errProviderBaseUrlScheme",
  provider_base_url_missing_host: "errProviderBaseUrlMissingHost",
  provider_base_url_has_query_or_fragment: "errProviderBaseUrlHasQueryOrFragment",
  provider_reuse_key_requires_saved: "errProviderReuseKeyRequiresSaved",
  provider_reuse_key_origin_mismatch: "errProviderReuseKeyOriginMismatch",
  provider_endpoint_missing: "errProviderEndpointMissing",
  task_busy: "errTaskBusy",
  task_state_conflict: "errTaskStateConflict",
  invalid_decision: "errInvalidDecision",
  task_cannot_cancel: "errTaskCannotCancel",
  task_not_found: "errTaskNotFound",
  task_no_remote_id: "errTaskNoRemoteId",
  task_engine_paused: "errTaskEnginePaused",
  task_engine_not_started: "errTaskEngineNotStarted",
  execution_driver_unavailable: "errExecutionDriverUnavailable",
  model_not_found: "errModelNotFound",
  model_disabled: "errModelDisabled",
  provider_file_uploader_required: "errProviderFileUploaderRequired",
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
  auth_failed: "errRemoteAuthFailed",
  credential_plan_mismatch: "taskErrCredentialPlanMismatch",
  insufficient_balance: "errRemoteInsufficientBalance",
  permission_denied: "errRemotePermissionDenied",
  music_permission_denied: "errRemotePermissionDenied",
  rate_limited: "errRemoteRateLimited",
  request_timeout: "errRemoteTimeout",
  transport_error: "errRemoteConnectionFailed",
  loopback_blocked: "errRemoteLoopbackOnly",
  invalid_response: "errRemoteInvalidResponse",
  remote_server_error: "errRemoteServiceUnavailable",
  remote_cancelled: "errRemoteCanceled",
  undo_command_id_required: "errUndoCommandIdRequired",
  clipboard_empty_or_expired: "errClipboardEmptyOrExpired",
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
  inpaint_prompt_too_long: (messages, params) =>
    messages.errInpaintPromptTooLong(params.max ?? String(IMAGE_INPAINT_MAX_PROMPT_RUNES)),
  input_too_large: (messages, params) => messages.taskErrInputTooLarge(intParam(params, "maxMiB")),
  invalid_request_code: (messages, params) => messages.taskErrInvalidRequestCode(params.code ?? ""),
  invalid_request_detail: (messages, params) =>
    messages.taskErrInvalidRequestDetail(params.detail ?? ""),
  invalid_request_code_detail: (messages, params) =>
    messages.taskErrInvalidRequestCodeDetail(params.code ?? "", params.detail ?? ""),
  remote_rejected_request: (messages, params) =>
    messages.taskErrRemoteRejectedRequest(params.status ?? ""),
  remote_rejected_request_detail: (messages, params) =>
    messages.taskErrRemoteRejectedRequestDetail(params.status ?? "", params.detail ?? ""),
  remote_business_error_code: (messages, params) =>
    messages.taskErrRemoteBusinessErrorCode(params.code ?? ""),
  remote_business_error_detail: (messages, params) =>
    messages.taskErrRemoteBusinessErrorDetail(params.detail ?? ""),
  remote_business_error_code_detail: (messages, params) =>
    messages.taskErrRemoteBusinessErrorCodeDetail(params.code ?? "", params.detail ?? ""),
  transient_error_code: (messages, params) => messages.taskErrTransientErrorCode(params.code ?? ""),
  transient_error_detail: (messages, params) =>
    messages.taskErrTransientErrorDetail(params.detail ?? ""),
  transient_error_code_detail: (messages, params) =>
    messages.taskErrTransientErrorCodeDetail(params.code ?? "", params.detail ?? ""),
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
  if (key) return messages[key]();
  return tryTaskErrorMessage(payload.code, payload.params, messages);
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

function translateStructuredError(
  error: unknown,
  fallback: string,
  messages: ActiveMessages = activeMessages(),
): string {
  const payload = parseAppError(error);
  if (!payload || payload.code === "internal_error") return fallback;
  return renderAppErrorPayload(payload, messages) ?? fallback;
}

export function translateLibraryError(error: unknown, fallback?: string): string {
  return translateStructuredError(error, fallback ?? activeMessages().errLibraryOperationFailed());
}

export function formatErrorCode(
  code: string,
  params?: Readonly<Record<string, string>>,
  fallback?: string,
): string {
  const messages = activeMessages();
  const trimmed = code.trim();
  const resolvedFallback = fallback ?? messages.errInternalError();
  if (!trimmed || trimmed === "internal_error") return resolvedFallback;
  return (
    renderAppErrorPayload(
      { code: trimmed, ...(params ? { params: { ...params } } : {}) },
      messages,
    ) ?? resolvedFallback
  );
}

export function localMediaJobErrorMessage(
  job: Pick<JobSummary, "error_code" | "error_params">,
): string {
  const code = job.error_code?.trim() ?? "";
  if (!code) return "";
  return formatErrorCode(code, job.error_params, activeMessages().errLocalTranscodeFailed());
}

export function formatApiError(
  error: unknown,
  domain: ApiErrorDomain = "general",
  fallback?: string,
): string {
  const messages = activeMessages();
  const resolvedFallback = fallback ?? domainFallback(domain, messages);
  return translateStructuredError(error, resolvedFallback, messages);
}

function hasAppErrorCode(error: unknown, ...codes: string[]): boolean {
  const code = parseAppError(error)?.code;
  return code !== undefined && codes.includes(code);
}

export function isMissingNode(error: unknown): boolean {
  return hasAppErrorCode(error, "node_not_found");
}

export function isRevisionConflict(error: unknown): boolean {
  return hasAppErrorCode(error, "config_revision_conflict");
}

export function isRemovedAttachmentError(error: unknown): boolean {
  return hasAppErrorCode(error, "attachment_removed");
}

export function isMissingAssetError(error: unknown): boolean {
  return hasAppErrorCode(error, "asset_not_found");
}

export function isMissingUndoAssetError(error: unknown): boolean {
  return hasAppErrorCode(error, "restore_media_deleted", "asset_not_found");
}
