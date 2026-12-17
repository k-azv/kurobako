import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import type {
  EvaluatedMode,
  Node,
  PromptToken,
  ReferenceSlot,
  ValidationIssue,
} from "@/api/client";
import type { HighlightedReferenceEdge } from "@/components/shared/workspaceContracts";
import { mediaKindLabel, roleLabel as catalogRoleLabel } from "@/lib/catalogLabels";
import { activeMessages, useLocale } from "@/lib/i18n";
import { isMediaKind } from "@/lib/mediaAssets";
import { renderValidationIssue } from "@/lib/validationMessages";
import {
  isFixedSemanticRole,
  resolveReferenceDisplayNames,
  summarizeTextBody,
  type ReferenceDisplayNameOptions,
} from "./referenceDisplayName";

export interface PromptReferenceItem {
  slotID: string;
  slot: ReferenceSlot;
  kind: string;
  kindLabel: string;
  displayName: string;
  role: string;
  roleLabel: string;
  fixedRole: boolean;
  sourceTypeLabel: string;
  fileName: string;
  textBodySummary: string;
  positionLabel: string;
  disambiguationDetail: string;
  valid: boolean;
  invalidReason: string;
}

export interface PromptReferenceCatalog {
  items: PromptReferenceItem[];
  bySlotID: ReadonlyMap<string, PromptReferenceItem>;
}

export interface PromptRefResolvedState {
  valid: boolean;
  label: string;
  reason: string;
  item?: PromptReferenceItem;
}

export interface BuildPromptReferencesOptions extends ReferenceDisplayNameOptions {
  mode?: EvaluatedMode;
  promptSlotIssues?: Record<string, ValidationIssue>;
}

function isSlotEmpty(slot: ReferenceSlot, kind: string, sources?: Record<string, Node>): boolean {
  if (slot.kind === "node_reference") {
    const source = sources?.[slot.source_node_id];
    if (source) {
      if (source.type === "text") {
        return (source.text_body ?? "").trim() === "";
      }
      return !source.current_asset_id && !slot.asset_id && !slot.media;
    }
    if (kind === "text") return false;
    return !slot.asset_id && !slot.media;
  }
  return !slot.asset_id && !slot.media;
}

export function buildPromptReferences(
  slots: readonly ReferenceSlot[],
  options: BuildPromptReferencesOptions,
): PromptReferenceCatalog {
  const { mode, sources, slotKind, promptSlotIssues } = options;
  const messages = activeMessages();
  const displayNames = resolveReferenceDisplayNames(slots, options);

  const kinds = slots.map((slot) => slotKind(slot));
  const emptyFlags = slots.map((slot, index) => isSlotEmpty(slot, kinds[index]!, sources));
  let mediaOrdinal = 0;
  let textOrdinal = 0;

  const baseItems: PromptReferenceItem[] = slots.map((slot, index) => {
    const kind = kinds[index]!;
    const kindLabel = mediaKindLabel(kind);
    const displayName = displayNames[index] || kindLabel;
    const fixedRole = isFixedSemanticRole(slot.role, mode?.role_meta);
    const roleLabel = catalogRoleLabel(slot.role);
    const sourceTypeLabel =
      slot.kind === "node_reference"
        ? messages.panelRefSourceCanvasNode()
        : messages.panelRefSourceIndependent();
    const fileName = slot.media?.name?.trim() ?? "";
    const textBodySummary =
      kind === "text" ? summarizeTextBody(sources?.[slot.source_node_id]?.text_body, 120) : "";
    const positionLabel = isMediaKind(kind)
      ? messages.panelRefPositionSlot(++mediaOrdinal)
      : messages.panelRefPositionText(++textOrdinal);

    let valid = true;
    let invalidReason = "";
    if (emptyFlags[index]) {
      valid = false;
      invalidReason = renderValidationIssue({
        code: "prompt_ref_invalid",
        params: { reason: "empty" },
      });
    } else if (slot.id && promptSlotIssues?.[slot.id]) {
      valid = false;
      invalidReason = renderValidationIssue(promptSlotIssues[slot.id]!);
    }

    return {
      slotID: slot.id,
      slot,
      kind,
      kindLabel,
      displayName,
      role: slot.role,
      roleLabel,
      fixedRole,
      sourceTypeLabel,
      fileName,
      textBodySummary,
      positionLabel,
      disambiguationDetail: "",
      valid,
      invalidReason,
    };
  });

  // 统计重名与同来源/同文件名冲突，按人可读信息逐级区分（绝不暴露内部 slot_id）
  const nameCounts = new Map<string, number>();
  const detailCounts = new Map<string, number>();
  const roleDetailCounts = new Map<string, number>();

  for (const item of baseItems) {
    nameCounts.set(item.displayName, (nameCounts.get(item.displayName) ?? 0) + 1);
    const baseKey = `${item.displayName}\u0000${item.sourceTypeLabel}\u0000${item.fileName}`;
    detailCounts.set(baseKey, (detailCounts.get(baseKey) ?? 0) + 1);
    const roleKey = `${baseKey}\u0000${item.fixedRole ? item.roleLabel : ""}`;
    roleDetailCounts.set(roleKey, (roleDetailCounts.get(roleKey) ?? 0) + 1);
  }

  const items = baseItems.map((item) => {
    const duplicateName = (nameCounts.get(item.displayName) ?? 0) > 1;
    if (!duplicateName) {
      let defaultSub = item.sourceTypeLabel;
      if (item.fixedRole) {
        defaultSub = `${item.roleLabel} · ${item.sourceTypeLabel}`;
      } else if (item.kind === "text" && item.textBodySummary) {
        defaultSub = item.textBodySummary;
      }
      return { ...item, disambiguationDetail: defaultSub };
    }
    const baseKey = `${item.displayName}\u0000${item.sourceTypeLabel}\u0000${item.fileName}`;
    const parts = [item.sourceTypeLabel];
    if (item.fileName) parts.push(item.fileName);
    if ((detailCounts.get(baseKey) ?? 0) > 1) {
      const roleKey = `${baseKey}\u0000${item.fixedRole ? item.roleLabel : ""}`;
      if (item.fixedRole && (roleDetailCounts.get(roleKey) ?? 0) === 1) {
        parts.unshift(item.roleLabel);
      } else {
        if (item.fixedRole) parts.unshift(item.roleLabel);
        parts.unshift(item.positionLabel);
      }
    }
    return { ...item, disambiguationDetail: parts.join(" · ") };
  });

  const bySlotID = new Map<string, PromptReferenceItem>();
  for (const item of items) {
    if (item.slotID) {
      bySlotID.set(item.slotID, item);
    }
  }
  return { items, bySlotID };
}

export function filterPromptReferences(
  items: readonly PromptReferenceItem[],
  query: string,
): PromptReferenceItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];
  return items.filter((item) => {
    const haystacks = [
      item.displayName,
      item.roleLabel,
      item.kindLabel,
      item.fileName,
      item.textBodySummary,
    ];
    return haystacks.some((value) => value.toLowerCase().includes(normalized));
  });
}

export function resolvePromptRefState(
  token: Pick<PromptToken, "slot_id" | "fallback_label">,
  bySlotID: ReadonlyMap<string, PromptReferenceItem>,
  lastValidLabels?: ReadonlyMap<string, string>,
): PromptRefResolvedState {
  const slotID = token.slot_id ?? "";
  const fallback =
    (slotID ? lastValidLabels?.get(slotID) : undefined) ||
    token.fallback_label ||
    activeMessages().sharedPromptRefFallback();
  if (!slotID) {
    return {
      valid: false,
      label: fallback,
      reason: renderValidationIssue({
        code: "prompt_ref_invalid",
        params: { reason: "missing_slot_id" },
      }),
    };
  }
  const item = bySlotID.get(slotID);
  if (!item) {
    return {
      valid: false,
      label: fallback,
      reason: renderValidationIssue({
        code: "prompt_ref_invalid",
        params: { reason: "disconnected" },
      }),
    };
  }
  if (!item.valid) {
    return {
      valid: false,
      label: item.displayName || fallback,
      reason:
        item.invalidReason ||
        renderValidationIssue({
          code: "prompt_ref_invalid",
          params: { reason: "unavailable_in_mode" },
        }),
      item,
    };
  }
  return {
    valid: true,
    label: item.displayName,
    reason: "",
    item,
  };
}

export function firstInvalidPromptRefReason(
  tokens: readonly PromptToken[],
  bySlotID: ReadonlyMap<string, PromptReferenceItem>,
): string {
  for (const token of tokens) {
    if (token.type !== "ref") continue;
    const state = resolvePromptRefState(token, bySlotID);
    if (!state.valid) return state.reason;
  }
  return "";
}

function resolveHighlightedReferenceEdge(
  highlightedSlotID: string | null,
  bySlotID: ReadonlyMap<string, PromptReferenceItem>,
  targetNodeID: string,
  suspended: boolean,
): HighlightedReferenceEdge | null {
  if (suspended || !highlightedSlotID) return null;
  const item = bySlotID.get(highlightedSlotID);
  if (!item?.valid || item.slot.kind !== "node_reference" || !item.slot.source_node_id) {
    return null;
  }
  return { sourceNodeID: item.slot.source_node_id, targetNodeID };
}

export interface UsePromptReferencesOptions {
  nodeID: string;
  suspended: boolean;
  slots: readonly ReferenceSlot[];
  prompt?: readonly PromptToken[];
  sources: Record<string, Node>;
  nameFor?: (sourceNodeID: string) => string | undefined;
  slotKind: (slot: ReferenceSlot) => string;
  mode?: EvaluatedMode;
  promptSlotIssues?: Record<string, ValidationIssue>;
  onHighlightReferenceEdge?: (edge: HighlightedReferenceEdge | null) => void;
}

export interface UsePromptReferencesResult {
  promptReferences: PromptReferenceCatalog;
  invalidPromptRefReason: string;
  highlightedSlotID: string | null;
  setHighlightedSlotID: Dispatch<SetStateAction<string | null>>;
}

export function usePromptReferences({
  nodeID,
  suspended,
  slots,
  prompt,
  sources,
  nameFor,
  slotKind,
  mode,
  promptSlotIssues,
  onHighlightReferenceEdge,
}: UsePromptReferencesOptions): UsePromptReferencesResult {
  const { locale } = useLocale();
  const [highlightedSlotID, setHighlightedSlotID] = useState<string | null>(null);

  useEffect(() => {
    setHighlightedSlotID(null);
  }, [nodeID, suspended]);

  const promptReferences = useMemo(
    () => buildPromptReferences(slots, { sources, nameFor, slotKind, mode, promptSlotIssues }),
    [locale, mode, nameFor, promptSlotIssues, slotKind, slots, sources],
  );

  const invalidPromptRefReason = useMemo(
    () => (prompt ? firstInvalidPromptRefReason(prompt, promptReferences.bySlotID) : ""),
    [locale, prompt, promptReferences.bySlotID],
  );

  useEffect(() => {
    onHighlightReferenceEdge?.(
      resolveHighlightedReferenceEdge(
        highlightedSlotID,
        promptReferences.bySlotID,
        nodeID,
        suspended,
      ),
    );
    return () => onHighlightReferenceEdge?.(null);
  }, [highlightedSlotID, nodeID, onHighlightReferenceEdge, promptReferences.bySlotID, suspended]);

  return {
    promptReferences,
    invalidPromptRefReason,
    highlightedSlotID,
    setHighlightedSlotID,
  };
}
