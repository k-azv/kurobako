import type { ConfigReferenceAdmission, DesignSheet } from "@/api/client";
import { activeMessages } from "@/lib/i18n";
import { isMediaKind } from "@/lib/mediaAssets";
import { renderReferenceAdmissionReason, renderValidationIssue } from "@/lib/validationMessages";
import { totalReservedMedia } from "./configFormHelpers";

type DesignSheetAdmissionReasonCode =
  | ""
  | "not_loaded"
  | "model_blocked"
  | "already_referenced"
  | "design_sheet_unavailable_in_mode"
  | "design_sheet_no_compatible_inputs"
  | "kind_limit_reached"
  | "media_limit_reached"
  | "no_available_role";

export interface DesignSheetAdmissionInput {
  sheet: Pick<DesignSheet, "id" | "description" | "items">;
  admission: ConfigReferenceAdmission | undefined;
  attachedDesignSheetIDs?: ReadonlySet<string>;
  reservedKinds?: Record<string, number>;
  modelBlockReason?: string;
}

export interface DesignSheetAdmissionResult {
  allowed: boolean;
  alreadyReferenced: boolean;
  reasonCode: DesignSheetAdmissionReasonCode;
  reason: string;
  compatibleCounts: { image: number; video: number; audio: number };
  compatibleTotal: number;
  promptOnly: boolean;
  itemCompatibility: boolean[];
}

/**
 * Read-only list display projection consuming backend-provided ConfigReferenceAdmission
 * so the Reference Picker and prompt `@` menu show availability hints; write paths are always
 * validated authoritatively by the backend.
 */
export function evaluateDesignSheetAdmission({
  sheet,
  admission,
  attachedDesignSheetIDs,
  reservedKinds = {},
  modelBlockReason = "",
}: DesignSheetAdmissionInput): DesignSheetAdmissionResult {
  const ready = admission?.ready === true;
  const acceptedKinds = new Set(
    ready && admission.design_sheet_accepted ? (admission.reference_accepted_kinds ?? []) : [],
  );
  const compatibleCounts = { image: 0, video: 0, audio: 0 };
  const itemCompatibility: boolean[] = [];
  const compatibleKinds: Array<"image" | "video" | "audio"> = [];

  for (const item of sheet.items) {
    const compatible = isMediaKind(item.kind) && acceptedKinds.has(item.kind);
    itemCompatibility.push(compatible);
    if (compatible && isMediaKind(item.kind)) {
      compatibleCounts[item.kind] += 1;
      compatibleKinds.push(item.kind);
    }
  }
  const compatibleTotal = compatibleKinds.length;
  const base = {
    compatibleCounts,
    compatibleTotal,
    promptOnly: false,
    itemCompatibility,
  };

  if (attachedDesignSheetIDs?.has(sheet.id)) {
    return {
      ...base,
      allowed: false,
      alreadyReferenced: true,
      reasonCode: "already_referenced",
      reason: activeMessages().pickerAlreadyReferenced(),
    };
  }
  if (modelBlockReason) {
    return {
      ...base,
      allowed: false,
      alreadyReferenced: false,
      reasonCode: "model_blocked",
      reason: modelBlockReason,
    };
  }
  if (!ready) {
    return {
      ...base,
      allowed: false,
      alreadyReferenced: false,
      reasonCode: "not_loaded",
      reason: renderReferenceAdmissionReason({ reason_code: "not_loaded" }),
    };
  }
  if (!admission.design_sheet_accepted) {
    return {
      ...base,
      allowed: false,
      alreadyReferenced: false,
      reasonCode: "design_sheet_unavailable_in_mode",
      reason: renderValidationIssue({ code: "design_sheet_unavailable_in_mode" }),
    };
  }

  if (compatibleTotal === 0) {
    if (acceptedKinds.has("text") && sheet.description.trim() !== "") {
      return {
        ...base,
        allowed: true,
        alreadyReferenced: false,
        reasonCode: "",
        reason: "",
        promptOnly: true,
      };
    }
    return {
      ...base,
      allowed: false,
      alreadyReferenced: false,
      reasonCode: "design_sheet_no_compatible_inputs",
      reason: renderValidationIssue({ code: "design_sheet_no_compatible_inputs" }),
    };
  }

  const addedByKind: Record<"image" | "video" | "audio", number> = {
    image: 0,
    video: 0,
    audio: 0,
  };
  let totalUsed = (admission.media_used ?? 0) + totalReservedMedia(reservedKinds);
  const hasTotalLimit = admission.has_media_limit === true;
  const totalLimit = admission.media_limit ?? 0;

  for (const kind of compatibleKinds) {
    const kindAdmission = admission.kinds[kind];
    if (!kindAdmission?.accepted) {
      return {
        ...base,
        allowed: false,
        alreadyReferenced: false,
        reasonCode: "design_sheet_no_compatible_inputs",
        reason: renderValidationIssue({ code: "design_sheet_no_compatible_inputs" }),
      };
    }
    const reserved = Math.max(0, Math.trunc(reservedKinds[kind] ?? 0));
    const kindUsed = kindAdmission.used + reserved + addedByKind[kind];
    if (kindAdmission.has_limit && kindUsed + 1 > kindAdmission.limit) {
      return {
        ...base,
        allowed: false,
        alreadyReferenced: false,
        reasonCode: "kind_limit_reached",
        reason: renderReferenceAdmissionReason({
          reason_code: "kind_limit_reached",
          reason_params: { limit: String(kindAdmission.limit), kind },
        }),
      };
    }
    if (hasTotalLimit && totalUsed + 1 > totalLimit) {
      return {
        ...base,
        allowed: false,
        alreadyReferenced: false,
        reasonCode: "media_limit_reached",
        reason: renderReferenceAdmissionReason({
          reason_code: "media_limit_reached",
          reason_params: { limit: String(totalLimit) },
        }),
      };
    }
    if (!kindAdmission.role_available) {
      return {
        ...base,
        allowed: false,
        alreadyReferenced: false,
        reasonCode: "no_available_role",
        reason: renderReferenceAdmissionReason({ reason_code: "no_available_role" }),
      };
    }
    addedByKind[kind] += 1;
    totalUsed += 1;
  }

  return {
    ...base,
    allowed: true,
    alreadyReferenced: false,
    reasonCode: "",
    reason: "",
  };
}
