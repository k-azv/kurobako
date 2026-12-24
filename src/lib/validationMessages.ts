import { activeMessages } from "@/lib/i18n";
import {
  constraintMessage,
  parameterLabel,
  roleLabel,
  validationKindLabel,
} from "@/lib/catalogLabels";

type Params = Readonly<Record<string, string>>;

export interface ValidationIssueLike {
  code: string;
  params?: Params;
}

export interface ReferenceAdmissionLike {
  allowed?: boolean;
  reason_code?: string;
  reason_params?: Params;
}

function intParam(params: Params | undefined, key: string): number {
  const value = Number.parseInt(params?.[key] ?? "", 10);
  return Number.isFinite(value) ? value : 0;
}

export function renderValidationIssue(issue: ValidationIssueLike): string {
  const messages = activeMessages();
  const params = issue.params ?? {};
  switch (issue.code) {
    case "provider_required":
      return messages.validationProviderRequired();
    case "provider_unavailable":
      return messages.validationProviderUnavailable();
    case "model_required":
      return messages.validationModelRequired();
    case "model_unavailable":
      return messages.validationModelUnavailable();
    case "model_disabled":
      return messages.validationModelDisabled();
    case "provider_file_uploader_required":
      return messages.validationProviderFileUploaderRequired();
    case "provider_store_protected":
      return messages.validationProviderStorageProtected();
    case "node_kind_required":
      return messages.validationNodeKindRequired();
    case "node_kind_mismatch":
      return messages.validationNodeKindMismatch();
    case "input_mode_invalid":
      return messages.validationInputModeInvalid();
    case "model_or_mode_unavailable":
      return messages.validationModelOrModeUnavailable();
    case "input_role_invalid": {
      const slot = intParam(params, "slot");
      if (params.role) {
        return messages.validationInputRoleInvalid(slot, roleLabel(params.role));
      }
      return messages.validationInputRoleUnsupported(slot);
    }
    case "input_kind_incompatible":
      return messages.validationInputKindIncompatible(
        intParam(params, "slot"),
        validationKindLabel(params.kind ?? ""),
        roleLabel(params.role ?? ""),
      );
    case "role_max_exceeded":
      return messages.validationRoleMaxExceeded(
        roleLabel(params.role ?? ""),
        intParam(params, "count"),
        intParam(params, "max"),
      );
    case "role_exclusive":
      return messages.validationRoleExclusive(
        roleLabel(params.roleA ?? ""),
        roleLabel(params.roleB ?? ""),
      );
    case "limit_exceeded":
      if (params.kind !== undefined) {
        return messages.validationLimitKindExceeded(
          validationKindLabel(params.kind),
          intParam(params, "count"),
          intParam(params, "limit"),
        );
      }
      return messages.validationLimitTotalMediaExceeded(
        intParam(params, "count"),
        intParam(params, "limit"),
      );
    case "role_required":
      if (params.min !== undefined && params.role !== undefined) {
        return messages.validationRoleRequired(intParam(params, "min"), roleLabel(params.role));
      }
      return messages.validationRoleRequiredFallback();
    case "prompt_required":
      return messages.validationPromptRequired();
    case "design_sheet_missing":
      return messages.errDesignSheetMissing();
    case "design_sheet_unavailable_in_mode":
      return messages.errDesignSheetUnavailableInMode();
    case "design_sheet_no_compatible_inputs":
      return messages.errDesignSheetNoCompatibleInputs();
    case "parameter_value_invalid":
      if (params.kind === "toggle") {
        return messages.validationParameterToggleInvalid(parameterLabel(params.param ?? ""));
      }
      return messages.validationParameterValueInvalid(parameterLabel(params.param ?? ""));
    case "parameter_unknown":
      return messages.validationParameterUnknown();
    case "constraint_violation":
      return constraintMessage(params.constraint_code ?? params.constraint);
    case "duration_2k":
    case "duration_1080p":
    case "unsupported_combination":
      return constraintMessage(issue.code);
    case "image_aspect_ratio_required_without_prompt_enhanced":
      return messages.validationImageAspectRatioRequiredWithoutPromptEnhanced();
    case "video_adaptive_ratio_requires_media":
      return messages.validationVideoAdaptiveRatioRequiresMedia();
    case "music_lyrics_required_for_model":
      return messages.validationMusicLyricsRequiredForModel();
    case "music_instrumental_prompt_missing":
      return messages.validationMusicInstrumentalPromptMissing();
    case "music_prompt_or_lyrics_missing":
      return messages.validationMusicPromptOrLyricsMissing();
    case "prompt_ref_invalid":
      switch (params.reason) {
        case "missing_slot_id":
          return messages.validationPromptRefMissingSlotId();
        case "empty":
          return messages.validationPromptRefEmpty();
        case "missing_slot":
          return messages.validationPromptRefMissingSlot();
        case "disconnected":
          return messages.validationPromptRefDisconnected();
        case "unavailable_in_mode":
          return messages.validationPromptRefUnavailableInMode();
        case "missing_design_sheet":
          return messages.validationPromptRefMissingDesignSheet();
        default:
          return messages.validationPromptRefInvalidFallback();
      }
    default:
      return messages.validationConfigInvalidFallback();
  }
}

export function renderReferenceAdmissionReason(result: ReferenceAdmissionLike): string {
  const messages = activeMessages();
  const params = result.reason_params ?? {};
  switch (result.reason_code) {
    case "not_loaded":
      return messages.validationNodeConfigNotLoaded();
    case "text_not_accepted":
      return messages.validationAdmissionTextNotAccepted();
    case "media_not_accepted":
      return messages.validationAdmissionMediaNotAccepted();
    case "kind_limit_reached":
      return messages.validationAdmissionKindLimitReached(
        intParam(params, "limit"),
        validationKindLabel(params.kind ?? ""),
      );
    case "media_limit_reached":
      return messages.validationAdmissionMediaLimitReached(intParam(params, "limit"));
    case "no_available_role":
      return messages.validationAdmissionNoAvailableRole();
    case "quota_full":
      return messages.validationAdmissionQuotaFull();
    case "no_remaining_quota":
      return messages.validationAdmissionNoRemainingQuota();
    default:
      return messages.validationAdmissionMediaNotAccepted();
  }
}
