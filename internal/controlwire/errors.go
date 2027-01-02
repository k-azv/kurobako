package controlwire

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
)

const (
	ExitOK              = 0
	ExitFailed          = 1
	ExitInvalidArgs     = 2
	ExitHostUnavailable = 3
	ExitTimeout         = 4
	ExitConflict        = 5
	ExitInterrupted     = 130
)

const (
	CodeInvalidArgs                = "invalid_args"
	CodeUnknownCommand             = "unknown_command"
	CodeConfigValidationFailed     = "config_validation_failed"
	CodeDesktopNotRunning          = "desktop_not_running"
	CodeDesktopShuttingDown        = "desktop_shutting_down"
	CodeControlConnectionBroken    = "control_connection_broken"
	CodeControlAuthFailed          = "control_auth_failed"
	CodeControlProtocolError       = "control_protocol_error"
	CodeTaskEnginePaused           = "task_engine_paused"
	CodeConfigRevisionConflict     = "config_revision_conflict"
	CodeTimeout                    = "timeout"
	CodeInterrupted                = "interrupted"
	CodeInternalError              = "internal_error"
	CodeUnknownOp                  = "unknown_op"
	CodeRequestTooLarge            = "request_too_large"
	CodeInvalidJSON                = "invalid_json"
	CodeMethodNotAllowed           = "method_not_allowed"
	CodeTaskNotSucceeded           = "task_not_succeeded"
	CodeTaskNotFound               = "task_not_found"
	CodeTaskStateConflict          = "task_state_conflict"
	CodeBatchCancelIncomplete      = "batch_cancel_incomplete"
	CodeTaskCancelUnsupported      = "task_cancel_unsupported"
	CodeNodeLocked                 = "node_locked"
	CodeNodeNotFound               = "node_not_found"
	CodeModelDisabled              = "model_disabled"
	CodeExecutionDriverUnavailable = "execution_driver_unavailable"
	CodeAssetNotFound              = "asset_not_found"
	CodeAssetIDRequired            = "asset_id_required"
	CodeAssetInUse                 = "asset_in_use"
	CodeAssetDetachOutputsRequired = "asset_detach_outputs_required"
	CodeAssetDetachScopeExpanded   = "asset_detach_scope_expanded"
	CodeSourceFileNotFound         = "source_file_not_found"
	CodeSourceFileInvalid          = "source_file_invalid"
	CodeExportSourceMissing        = "export_source_missing"
	CodeExportPathRequired         = "export_path_required"
	CodeExportTargetInvalid        = "export_target_invalid"
	CodeExportFailed               = "export_failed"
	CodeProjectIDRequired          = "project_id_required"
	CodeProjectNotFound            = "project_not_found"
	CodeInvalidMedia               = "invalid_media"
	CodeInvalidMediaKind           = "invalid_media_kind"
	CodeMediaEmpty                 = "media_empty"
	CodeMediaTypeMismatch          = "media_type_mismatch"
	CodeMediaDecodeFailed          = "media_decode_failed"
	CodeUnsupportedImageFormat     = "unsupported_image_format"
	CodeInvalidImageDimensions     = "invalid_image_dimensions"
	CodeImageDimensionsExceedSide  = "image_dimensions_exceed_side"
	CodeImageDimensionsExceedPx    = "image_dimensions_exceed_pixels"
	CodeLibraryItemNotFound        = "library_item_not_found"
	CodeLibraryScopeMismatch       = "library_scope_mismatch"
	CodeInvalidLibraryScope        = "invalid_library_scope"
	CodeLibraryNonMediaItem        = "library_non_media_item"
	CodeLibraryAssetMissingBlob    = "library_asset_missing_blob"
	CodeDesignSheetNotFound        = "design_sheet_not_found"
	CodeDesignSheetEmpty           = "design_sheet_empty"
	CodeDesignSheetLimitExceeded   = "design_sheet_limit_exceeded"
	CodeInvalidDesignSheetItem     = "invalid_design_sheet_item"
	CodeNameRequired               = "name_required"

	CodeProjectHasActiveTasks  = "project_has_active_tasks"
	CodeProjectReclaimFailed   = "project_reclaim_failed"
	CodeExportInvalidSource    = "export_invalid_source"
	CodeExportItemsRequired    = "export_items_required"
	CodeExportTargetNotFound   = "export_target_not_found"
	CodeExportTargetNotWrite   = "export_target_not_writable"
	CodeExportCancelled        = "export_cancelled"
	CodeBatchExportBusy        = "batch_export_busy"
	CodeInputModeInvalid       = "input_mode_invalid"
	CodeProviderNotFound       = "provider_not_found"
	CodeModelNotFound          = "model_not_found"
	CodeProviderDynOptsUnsup   = "provider_dynamic_options_unsupported"
	CodeProviderStoreProtected = "provider_store_protected"
	CodeProviderConfigChanged  = "provider_config_changed"
)

// ExitCodeSpec 定义 CLI 7 档语义退出码元数据（单一真相源）
type ExitCodeSpec struct {
	Code        int    `json:"code"`
	Name        string `json:"name"`
	Description string `json:"description"`
}

func ExitCodeSpecs() []ExitCodeSpec {
	return []ExitCodeSpec{
		{Code: ExitOK, Name: "ok", Description: "Success (including delete dry-runs)."},
		{Code: ExitFailed, Name: "failed", Description: "Business or execution failure (including task failure, partial success, or task_engine_paused)."},
		{Code: ExitInvalidArgs, Name: "invalid_args", Description: "Invalid arguments, flags, unknown command/path, or validation failure."},
		{Code: ExitHostUnavailable, Name: "host_unavailable", Description: "Desktop host not running, shutting down, disconnected during wait, or control auth failed."},
		{Code: ExitTimeout, Name: "timeout", Description: "Wait timed out without cancelling background tasks."},
		{Code: ExitConflict, Name: "conflict", Description: "Optimistic lock conflict (config_revision_conflict)."},
		{Code: ExitInterrupted, Name: "interrupted", Description: "Interrupted by SIGINT/SIGTERM without cancelling background tasks."},
	}
}

// ErrorSpec 定义控制面与 CLI 共享的公共错误元数据（单一真相源）
type ErrorSpec struct {
	Code       string `json:"code"`
	ExitCode   int    `json:"exit_code"`
	HTTPStatus int    `json:"http_status"`
	Retryable  bool   `json:"retryable"`
	Message    string `json:"message"`
}

var errorRegistry = map[string]ErrorSpec{
	CodeInvalidArgs: {
		Code: CodeInvalidArgs, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Invalid command arguments or flags.",
	},
	CodeUnknownCommand: {
		Code: CodeUnknownCommand, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Unknown command.",
	},
	CodeConfigValidationFailed: {
		Code: CodeConfigValidationFailed, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Node configuration failed validation.",
	},
	CodeDesktopNotRunning: {
		Code: CodeDesktopNotRunning, ExitCode: ExitHostUnavailable, HTTPStatus: http.StatusServiceUnavailable,
		Retryable: false, Message: "Kurobako desktop application is not running for this data directory.",
	},
	CodeDesktopShuttingDown: {
		Code: CodeDesktopShuttingDown, ExitCode: ExitHostUnavailable, HTTPStatus: http.StatusServiceUnavailable,
		Retryable: true, Message: "Kurobako desktop application is shutting down.",
	},
	CodeControlConnectionBroken: {
		Code: CodeControlConnectionBroken, ExitCode: ExitHostUnavailable, HTTPStatus: http.StatusServiceUnavailable,
		Retryable: true, Message: "Connection to Kurobako desktop was interrupted before a complete response was received; operation outcome may be unknown.",
	},
	CodeControlAuthFailed: {
		Code: CodeControlAuthFailed, ExitCode: ExitHostUnavailable, HTTPStatus: http.StatusUnauthorized,
		Retryable: false, Message: "Control channel authentication failed.",
	},
	CodeControlProtocolError: {
		Code: CodeControlProtocolError, ExitCode: ExitHostUnavailable, HTTPStatus: http.StatusBadGateway,
		Retryable: false, Message: "Control channel returned an invalid response.",
	},
	CodeTaskEnginePaused: {
		Code: CodeTaskEnginePaused, ExitCode: ExitFailed, HTTPStatus: http.StatusServiceUnavailable,
		Retryable: true, Message: "Task engine is paused while shutdown is being prepared.",
	},
	CodeConfigRevisionConflict: {
		Code: CodeConfigRevisionConflict, ExitCode: ExitConflict, HTTPStatus: http.StatusConflict,
		Retryable: true, Message: "Configuration revision conflicts with current server state.",
	},
	CodeTimeout: {
		Code: CodeTimeout, ExitCode: ExitTimeout, HTTPStatus: http.StatusGatewayTimeout,
		Retryable: true, Message: "Operation timed out.",
	},
	CodeInterrupted: {
		Code: CodeInterrupted, ExitCode: ExitInterrupted, HTTPStatus: http.StatusRequestTimeout,
		Retryable: false, Message: "Operation was interrupted by signal.",
	},
	CodeInternalError: {
		Code: CodeInternalError, ExitCode: ExitFailed, HTTPStatus: http.StatusInternalServerError,
		Retryable: false, Message: "Internal server error.",
	},
	CodeUnknownOp: {
		Code: CodeUnknownOp, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Unknown control operation.",
	},
	CodeRequestTooLarge: {
		Code: CodeRequestTooLarge, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusRequestEntityTooLarge,
		Retryable: false, Message: "Request body exceeds the 4 MiB limit.",
	},
	CodeInvalidJSON: {
		Code: CodeInvalidJSON, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Request body is not valid JSON.",
	},
	CodeMethodNotAllowed: {
		Code: CodeMethodNotAllowed, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusMethodNotAllowed,
		Retryable: false, Message: "HTTP method is not allowed for this endpoint.",
	},
	CodeTaskNotSucceeded: {
		Code: CodeTaskNotSucceeded, ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "One or more tasks did not succeed.",
	},
	CodeTaskNotFound: {
		Code: CodeTaskNotFound, ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Task not found.",
	},
	CodeTaskStateConflict: {
		Code: CodeTaskStateConflict, ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Task cannot perform this action in its current state.",
	},
	CodeBatchCancelIncomplete: {
		Code: CodeBatchCancelIncomplete, ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Cannot cancel a partial subset of a pending coalesced batch; include all pending sibling task IDs.",
	},
	CodeTaskCancelUnsupported: {
		Code: CodeTaskCancelUnsupported, ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Task cancellation is not supported for this task or provider state.",
	},
	CodeNodeLocked: {
		Code: CodeNodeLocked, ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: true, Message: "Node is locked by a non-terminal task.",
	},
	CodeNodeNotFound: {
		Code: CodeNodeNotFound, ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Node not found.",
	},
	CodeModelDisabled: {
		Code: CodeModelDisabled, ExitCode: ExitFailed, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Selected model is disabled.",
	},
	CodeExecutionDriverUnavailable: {
		Code: CodeExecutionDriverUnavailable, ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Execution driver is unavailable for this task.",
	},
	CodeAssetNotFound: {
		Code: CodeAssetNotFound, ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Asset not found.",
	},
	CodeAssetIDRequired: {
		Code: CodeAssetIDRequired, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Asset ID is required.",
	},
	CodeAssetInUse: {
		Code: CodeAssetInUse, ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Asset is actively used and cannot be deleted.",
	},
	CodeAssetDetachOutputsRequired: {
		Code: CodeAssetDetachOutputsRequired, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Asset is referenced by historical outputs; pass --detach-outputs to confirm detaching them.",
	},
	CodeAssetDetachScopeExpanded: {
		Code: CodeAssetDetachScopeExpanded, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Current affected historical outputs include entries not confirmed in --detach-outputs.",
	},
	CodeSourceFileNotFound: {
		Code: CodeSourceFileNotFound, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Source file does not exist.",
	},
	CodeSourceFileInvalid: {
		Code: CodeSourceFileInvalid, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Source path is not a readable regular file.",
	},
	CodeExportSourceMissing: {
		Code: CodeExportSourceMissing, ExitCode: ExitFailed, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Asset has no managed media file to export.",
	},
	CodeExportPathRequired: {
		Code: CodeExportPathRequired, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Export target path is required.",
	},
	CodeExportTargetInvalid: {
		Code: CodeExportTargetInvalid, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Export target path is invalid.",
	},
	CodeExportFailed: {
		Code: CodeExportFailed, ExitCode: ExitFailed, HTTPStatus: http.StatusInternalServerError,
		Retryable: false, Message: "Export failed.",
	},
	CodeProjectIDRequired: {
		Code: CodeProjectIDRequired, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Project ID is required.",
	},
	CodeProjectNotFound: {
		Code: CodeProjectNotFound, ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Project not found.",
	},
	CodeProjectHasActiveTasks: {
		Code: CodeProjectHasActiveTasks, ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: true, Message: "Project cannot be deleted while non-terminal tasks exist.",
	},
	CodeProjectReclaimFailed: {
		Code: CodeProjectReclaimFailed, ExitCode: ExitFailed, HTTPStatus: http.StatusInternalServerError,
		Retryable: false, Message: "Project was deleted, but media blob reclamation failed.",
	},
	CodeInvalidMedia: {
		Code: CodeInvalidMedia, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Invalid media file.",
	},
	CodeInvalidMediaKind: {
		Code: CodeInvalidMediaKind, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Invalid media kind.",
	},
	CodeMediaEmpty: {
		Code: CodeMediaEmpty, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Media file is empty.",
	},
	CodeMediaTypeMismatch: {
		Code: CodeMediaTypeMismatch, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Media type does not match expected kind.",
	},
	CodeMediaDecodeFailed: {
		Code: CodeMediaDecodeFailed, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Failed to decode media file.",
	},
	CodeUnsupportedImageFormat: {
		Code: CodeUnsupportedImageFormat, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Unsupported image format.",
	},
	CodeInvalidImageDimensions: {
		Code: CodeInvalidImageDimensions, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Invalid image dimensions.",
	},
	CodeImageDimensionsExceedSide: {
		Code: CodeImageDimensionsExceedSide, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Image dimension exceeds maximum allowed side length.",
	},
	CodeImageDimensionsExceedPx: {
		Code: CodeImageDimensionsExceedPx, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Image pixel count exceeds maximum allowed limit.",
	},
	CodeLibraryItemNotFound: {
		Code: CodeLibraryItemNotFound, ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Library item not found.",
	},
	CodeLibraryScopeMismatch: {
		Code: CodeLibraryScopeMismatch, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Library scope does not match the provided project ID.",
	},
	CodeInvalidLibraryScope: {
		Code: CodeInvalidLibraryScope, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Library scope must be 'project' or 'global'.",
	},
	CodeLibraryNonMediaItem: {
		Code: CodeLibraryNonMediaItem, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Library item does not contain managed media.",
	},
	CodeLibraryAssetMissingBlob: {
		Code: CodeLibraryAssetMissingBlob, ExitCode: ExitFailed, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Asset is missing its managed media blob.",
	},
	CodeDesignSheetNotFound: {
		Code: CodeDesignSheetNotFound, ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Design sheet not found.",
	},
	CodeDesignSheetEmpty: {
		Code: CodeDesignSheetEmpty, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Design sheet must include a description or at least one media item.",
	},
	CodeDesignSheetLimitExceeded: {
		Code: CodeDesignSheetLimitExceeded, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Design sheet exceeds the maximum number of media items.",
	},
	CodeInvalidDesignSheetItem: {
		Code: CodeInvalidDesignSheetItem, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Each design sheet item must specify exactly one source.",
	},
	CodeNameRequired: {
		Code: CodeNameRequired, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Name is required.",
	},
	CodeExportInvalidSource: {
		Code: CodeExportInvalidSource, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Export source must be canvas_nodes or project_assets.",
	},
	CodeExportItemsRequired: {
		Code: CodeExportItemsRequired, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "At least one export item is required.",
	},
	CodeExportTargetNotFound: {
		Code: CodeExportTargetNotFound, ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Export target directory does not exist.",
	},
	CodeExportTargetNotWrite: {
		Code: CodeExportTargetNotWrite, ExitCode: ExitFailed, HTTPStatus: http.StatusForbidden,
		Retryable: false, Message: "Export target directory is not writable.",
	},
	CodeExportCancelled: {
		Code: CodeExportCancelled, ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: true, Message: "Project export was cancelled.",
	},
	CodeBatchExportBusy: {
		Code: CodeBatchExportBusy, ExitCode: ExitConflict, HTTPStatus: http.StatusConflict,
		Retryable: true, Message: "Another batch export is currently running.",
	},
	CodeInputModeInvalid: {
		Code: CodeInputModeInvalid, ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Input mode is not supported by this model.",
	},
	CodeProviderNotFound: {
		Code: CodeProviderNotFound, ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Provider not found.",
	},
	CodeModelNotFound: {
		Code: CodeModelNotFound, ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Model not found.",
	},
	CodeProviderDynOptsUnsup: {
		Code: CodeProviderDynOptsUnsup, ExitCode: ExitFailed, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Parameter does not support dynamic options.",
	},
	CodeProviderStoreProtected: {
		Code: CodeProviderStoreProtected, ExitCode: ExitFailed, HTTPStatus: http.StatusForbidden,
		Retryable: false, Message: "Provider store is in read-only protected mode.",
	},
	CodeProviderConfigChanged: {
		Code: CodeProviderConfigChanged, ExitCode: ExitConflict, HTTPStatus: http.StatusConflict,
		Retryable: true, Message: "Provider configuration changed while fetching options.",
	},
	"canvas_group_not_found": {
		Code: "canvas_group_not_found", ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Canvas group not found.",
	},
	"source_node_not_found": {
		Code: "source_node_not_found", ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Source node not found.",
	},
	"invalid_canvas_group_color": {
		Code: "invalid_canvas_group_color", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Invalid canvas group color.",
	},
	"canvas_node_already_grouped": {
		Code: "canvas_node_already_grouped", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Node already belongs to another canvas group.",
	},
	"canvas_group_cannot_be_empty": {
		Code: "canvas_group_cannot_be_empty", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Canvas group must keep at least one member node; use canvas group ungroup to dissolve it.",
	},
	"node_not_in_group": {
		Code: "node_not_in_group", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Node does not belong to the specified canvas group.",
	},
	"node_not_on_canvas": {
		Code: "node_not_on_canvas", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Node is not on the specified canvas.",
	},
	"node_wrong_project": {
		Code: "node_wrong_project", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Node belongs to a different project.",
	},
	"invalid_node_type": {
		Code: "invalid_node_type", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Invalid node type.",
	},
	"invalid_prompt_ref_syntax": {
		Code: "invalid_prompt_ref_syntax", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Invalid prompt reference syntax.",
	},
	"cannot_reference_self": {
		Code: "cannot_reference_self", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "A node cannot reference itself.",
	},
	"cannot_reference_cross_project": {
		Code: "cannot_reference_cross_project", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Cannot reference a node from a different project.",
	},
	"node_already_referenced": {
		Code: "node_already_referenced", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Source node is already referenced by this node.",
	},
	"reference_slot_not_found": {
		Code: "reference_slot_not_found", ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Reference slot not found.",
	},
	"reference_role_unsupported": {
		Code: "reference_role_unsupported", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Reference role is not supported by this model mode or source.",
	},
	"reference_kind_role_incompatible": {
		Code: "reference_kind_role_incompatible", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Reference source kind is incompatible with the requested role.",
	},
	"reference_role_limit_exceeded": {
		Code: "reference_role_limit_exceeded", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Reference slot count exceeds the limit for this role.",
	},
	"reference_role_exclusive": {
		Code: "reference_role_exclusive", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Reference role conflicts with another active role on this node.",
	},
	"reference_kind_limit_exceeded": {
		Code: "reference_kind_limit_exceeded", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Reference count exceeds the limit for this media kind.",
	},
	"reference_media_limit_exceeded": {
		Code: "reference_media_limit_exceeded", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Total media reference count exceeds the model limit.",
	},
	"design_sheet_already_referenced": {
		Code: "design_sheet_already_referenced", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Design sheet is already referenced by this node.",
	},
	"design_sheet_unavailable_in_mode": {
		Code: "design_sheet_unavailable_in_mode", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Design sheet references are not available in this input mode.",
	},
	"design_sheet_no_compatible_inputs": {
		Code: "design_sheet_no_compatible_inputs", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Design sheet has no compatible inputs for this model mode.",
	},
	"text_asset_cannot_be_config_reference": {
		Code: "text_asset_cannot_be_config_reference", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Text assets cannot be mounted directly as independent references.",
	},
	"project_media_asset_required": {
		Code: "project_media_asset_required", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Reference asset must be a ready media asset in the same project.",
	},
	"asset_not_ready": {
		Code: "asset_not_ready", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Asset is not ready.",
	},
	"version_not_found": {
		Code: "version_not_found", ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Generation version not found.",
	},
	"cannot_delete_selected_version": {
		Code: "cannot_delete_selected_version", ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Cannot delete the currently selected version.",
	},
	"version_output_incompatible": {
		Code: "version_output_incompatible", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Generation version output is incompatible with this node.",
	},
	"invalid_video_frame_mode": {
		Code: "invalid_video_frame_mode", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Video frame extraction mode must be 'first', 'current', or 'last'.",
	},
	"invalid_video_frame_timestamp": {
		Code: "invalid_video_frame_timestamp", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Video frame timestamp must be a non-negative integer in milliseconds.",
	},
	"video_frame_extract_timeout": {
		Code: "video_frame_extract_timeout", ExitCode: ExitTimeout, HTTPStatus: http.StatusGatewayTimeout,
		Retryable: true, Message: "Video frame extraction timed out.",
	},
	"video_frame_extract_canceled": {
		Code: "video_frame_extract_canceled", ExitCode: ExitFailed, HTTPStatus: http.StatusRequestTimeout,
		Retryable: false, Message: "Video frame extraction was canceled.",
	},
	"source_node_empty": {
		Code: "source_node_empty", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Source node has no media asset.",
	},
	"node_asset_kind_incompatible": {
		Code: "node_asset_kind_incompatible", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Asset kind is incompatible with the node.",
	},
	"derivation_output_format_mismatch": {
		Code: "derivation_output_format_mismatch", ExitCode: ExitFailed, HTTPStatus: http.StatusInternalServerError,
		Retryable: false, Message: "Derived media output format did not match the expected PNG format.",
	},
	"invalid_canvas_layout": {
		Code: "invalid_canvas_layout", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Invalid canvas node position or dimensions for this node type.",
	},
	"node_type_locked": {
		Code: "node_type_locked", ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Node type is locked after content or version creation.",
	},
	"node_content_incompatible": {
		Code: "node_content_incompatible", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Content kind is incompatible with the node type or project.",
	},
	"text_node_required": {
		Code: "text_node_required", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Operation requires a text node.",
	},
	"saved_prompt_not_found": {
		Code: "saved_prompt_not_found", ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Saved prompt not found.",
	},
	"saved_prompt_node_kind_mismatch": {
		Code: "saved_prompt_node_kind_mismatch", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Saved prompt node kind does not match the target node.",
	},
	"saved_prompt_attachment_incompatible": {
		Code: "saved_prompt_attachment_incompatible", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Saved prompt attachment kind is incompatible with its blob.",
	},
	"saved_prompt_service_unavailable": {
		Code: "saved_prompt_service_unavailable", ExitCode: ExitFailed, HTTPStatus: http.StatusInternalServerError,
		Retryable: false, Message: "Saved prompt service is unavailable.",
	},
	"text_asset_cannot_be_prompt_attachment": {
		Code: "text_asset_cannot_be_prompt_attachment", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Text assets cannot be used as saved prompt attachments.",
	},
	"model_node_kind_mismatch": {
		Code: "model_node_kind_mismatch", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Selected model does not match the node kind.",
	},
	"provider_unavailable_reselect": {
		Code: "provider_unavailable_reselect", ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Selected provider is unavailable.",
	},
	"model_unavailable_reselect": {
		Code: "model_unavailable_reselect", ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Selected model is unavailable.",
	},
	"input_mode_unsupported": {
		Code: "input_mode_unsupported", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Input mode is not supported by the selected model.",
	},
	"invalid_params_json": {
		Code: "invalid_params_json", ExitCode: ExitFailed, HTTPStatus: http.StatusInternalServerError,
		Retryable: false, Message: "Stored parameter JSON is invalid.",
	},
	"duplicate_reference_slot_id": {
		Code: "duplicate_reference_slot_id", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Duplicate reference slot ID.",
	},
	"folder_not_found": {
		Code: "folder_not_found", ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Library folder not found.",
	},
	"library_non_text_item": {
		Code: "library_non_text_item", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Library item does not contain text.",
	},
	"invalid_canvas_position": {
		Code: "invalid_canvas_position", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Invalid canvas node position.",
	},
	"source_node_id_required": {
		Code: "source_node_id_required", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Source node ID is required.",
	},
	"incompatible_node_reference": {
		Code: "incompatible_node_reference", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Source node cannot be referenced by this node.",
	},
	"no_available_reference_role": {
		Code: "no_available_reference_role", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "No available reference role accepts this source in the current input mode.",
	},
	"reference_media_kind_not_accepted": {
		Code: "reference_media_kind_not_accepted", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Reference media kind is not accepted by the selected model mode.",
	},
	"reference_text_not_accepted": {
		Code: "reference_text_not_accepted", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Text references are not accepted by the selected model mode.",
	},
	"reference_role_required": {
		Code: "reference_role_required", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Reference role is required.",
	},
	"reference_asset_required": {
		Code: "reference_asset_required", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Reference asset is required.",
	},
	"independent_asset_invalid": {
		Code: "independent_asset_invalid", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Referenced asset is invalid or does not belong to this project.",
	},
	"source_node_asset_unavailable": {
		Code: "source_node_asset_unavailable", ExitCode: ExitFailed, HTTPStatus: http.StatusNotFound,
		Retryable: false, Message: "Source node asset is unavailable.",
	},
	"source_node_content_changed": {
		Code: "source_node_content_changed", ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: true, Message: "Source node content changed before the operation completed.",
	},
	"source_node_kind_mismatch": {
		Code: "source_node_kind_mismatch", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Source node kind does not match the required kind.",
	},
	"source_text_empty": {
		Code: "source_text_empty", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Source text node is empty.",
	},
	"design_sheet_invalid": {
		Code: "design_sheet_invalid", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Design sheet is invalid or cannot be mounted on this node.",
	},
	"config_overwrite_target_invalid": {
		Code: "config_overwrite_target_invalid", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Target node cannot apply the selected configuration.",
	},
	"invalid_derivation_params": {
		Code: "invalid_derivation_params", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Invalid derivation parameters.",
	},
	"unsupported_derivation_operation": {
		Code: "unsupported_derivation_operation", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusBadRequest,
		Retryable: false, Message: "Unsupported derivation operation.",
	},
	"node_not_empty": {
		Code: "node_not_empty", ExitCode: ExitFailed, HTTPStatus: http.StatusConflict,
		Retryable: false, Message: "Node already has content and cannot be overwritten by this operation.",
	},
	"invalid_candidate_count": {
		Code: "invalid_candidate_count", ExitCode: ExitInvalidArgs, HTTPStatus: http.StatusUnprocessableEntity,
		Retryable: false, Message: "Candidate count is outside the allowed range.",
	},
}

func ErrorSpecs() []ErrorSpec {
	specs := make([]ErrorSpec, 0, len(errorRegistry))
	for _, spec := range errorRegistry {
		specs = append(specs, spec)
	}
	sort.Slice(specs, func(i, j int) bool { return specs[i].Code < specs[j].Code })
	return specs
}

func ResolveError(code string, params map[string]string, issues []ErrorIssue, message, hint string) (APIError, int) {
	code = strings.TrimSpace(code)
	if code == "" {
		code = CodeInternalError
	}
	spec, ok := errorRegistry[code]
	httpStatus := http.StatusInternalServerError
	retryable := false
	resolvedMessage := message
	if ok {
		httpStatus = spec.HTTPStatus
		retryable = spec.Retryable
		if strings.TrimSpace(resolvedMessage) == "" {
			resolvedMessage = spec.Message
		}
	} else if strings.TrimSpace(resolvedMessage) == "" {
		resolvedMessage = fmt.Sprintf("Operation failed with error code %q.", code)
	}
	return APIError{
		Code:      code,
		Message:   resolvedMessage,
		Params:    cloneStringMap(params),
		Issues:    cloneIssues(issues),
		Retryable: retryable,
		Hint:      strings.TrimSpace(hint),
	}, httpStatus
}

func ExitCodeForError(code string) int {
	if spec, ok := errorRegistry[strings.TrimSpace(code)]; ok {
		return spec.ExitCode
	}
	return ExitFailed
}

func cloneStringMap(src map[string]string) map[string]string {
	if len(src) == 0 {
		return nil
	}
	dst := make(map[string]string, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func cloneIssues(src []ErrorIssue) []ErrorIssue {
	if len(src) == 0 {
		return nil
	}
	dst := make([]ErrorIssue, len(src))
	for i, issue := range src {
		dst[i] = ErrorIssue{Code: issue.Code, Field: issue.Field, Params: cloneStringMap(issue.Params)}
	}
	return dst
}
