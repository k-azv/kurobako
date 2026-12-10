import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import type { InputMode, Node, PromptToken, ReferenceSlot } from "@/api/client";
import type { HighlightedReferenceEdge } from "@/components/shared/workspaceContracts";
import { mediaKindLabel } from "@/lib/mediaAssets";
import {
  isFixedSemanticRole,
  resolveReferenceDisplayNames,
  resolveRoleLabel,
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
  mode?: InputMode;
}

const MISSING_SLOT_REASON = "该参考已被移除或断开，请删除此引用或重新挂载";
const EMPTY_SLOT_REASON = "提示词引用的参考内容为空，请补全来源内容或移除该引用";
const INCOMPATIBLE_MODE_REASON = "提示词引用的参考在当前输入模式下不可用，请移除或重新选择";
const MISSING_SLOT_ID_REASON = "提示词引用缺少参考槽位，请移除后重新插入";

function isMediaKind(kind: string): boolean {
  return kind === "image" || kind === "video" || kind === "audio";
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

function isRoleExclusive(
  role: string,
  roleCounts: Record<string, number>,
  roleRules: InputMode["role_rules"],
): boolean {
  for (const [occupied, count] of Object.entries(roleCounts)) {
    if (!count || occupied === role) continue;
    if (
      roleRules[role]?.exclusive_with?.includes(occupied) ||
      roleRules[occupied]?.exclusive_with?.includes(role)
    ) {
      return true;
    }
  }
  return false;
}

export function buildPromptReferences(
  slots: readonly ReferenceSlot[],
  options: BuildPromptReferencesOptions,
): PromptReferenceCatalog {
  const { mode, sources, slotKind } = options;
  const displayNames = resolveReferenceDisplayNames(slots, options);

  // 与 Go generation.acceptedPromptRefSlots 保持同一套准入与配额判定
  const kinds = slots.map((slot) => slotKind(slot));
  const emptyFlags = slots.map((slot, index) => isSlotEmpty(slot, kinds[index]!, sources));
  const eligible = Array.from({ length: slots.length }, () => false);
  const roleCounts: Record<string, number> = {};
  const kindCounts: Record<string, number> = {};
  let mediaCount = 0;

  for (let index = 0; index < slots.length; index += 1) {
    if (emptyFlags[index]) continue;
    const slot = slots[index]!;
    const kind = kinds[index]!;
    if (mode) {
      const allowed = mode.roles[slot.role];
      if (!allowed || !allowed.includes(kind)) continue;
    }
    eligible[index] = true;
    roleCounts[slot.role] = (roleCounts[slot.role] ?? 0) + 1;
    kindCounts[kind] = (kindCounts[kind] ?? 0) + 1;
    if (isMediaKind(kind)) {
      mediaCount += 1;
    }
  }

  const baseItems: PromptReferenceItem[] = slots.map((slot, index) => {
    const kind = kinds[index]!;
    const kindLabel = mediaKindLabel(kind);
    const displayName = displayNames[index] || kindLabel;
    const fixedRole = isFixedSemanticRole(slot.role, mode?.role_meta);
    const roleLabel = resolveRoleLabel(slot.role, mode?.role_meta);
    const sourceTypeLabel = slot.kind === "node_reference" ? "画布节点" : "独立素材";
    const fileName = slot.media?.name?.trim() ?? "";
    const textBodySummary =
      kind === "text" ? summarizeTextBody(sources?.[slot.source_node_id]?.text_body, 120) : "";
    const positionLabel = `槽位 ${index + 1}`;

    let valid = true;
    let invalidReason = "";
    if (emptyFlags[index]) {
      valid = false;
      invalidReason = EMPTY_SLOT_REASON;
    } else if (mode) {
      if (!eligible[index]) {
        valid = false;
        invalidReason = INCOMPATIBLE_MODE_REASON;
      } else {
        const roleRule = mode.role_rules[slot.role];
        const kindLimit = mode.limits[kind];
        const overRole = Boolean(
          roleRule && roleRule.max > 0 && (roleCounts[slot.role] ?? 0) > roleRule.max,
        );
        const overKind = kindLimit !== undefined && (kindCounts[kind] ?? 0) > kindLimit;
        const maxTotalMedia = mode.max_total_media ?? 0;
        const overTotalMedia = maxTotalMedia > 0 && isMediaKind(kind) && mediaCount > maxTotalMedia;
        const exclusive = isRoleExclusive(slot.role, roleCounts, mode.role_rules);
        if (overRole || overKind || overTotalMedia || exclusive) {
          valid = false;
          invalidReason = INCOMPATIBLE_MODE_REASON;
        }
      }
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
    (slotID ? lastValidLabels?.get(slotID) : undefined) || token.fallback_label || "参考";
  if (!slotID) {
    return { valid: false, label: fallback, reason: MISSING_SLOT_ID_REASON };
  }
  const item = bySlotID.get(slotID);
  if (!item) {
    return { valid: false, label: fallback, reason: MISSING_SLOT_REASON };
  }
  if (!item.valid) {
    return {
      valid: false,
      label: item.displayName || fallback,
      reason: item.invalidReason || INCOMPATIBLE_MODE_REASON,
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
  mode?: InputMode;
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
  onHighlightReferenceEdge,
}: UsePromptReferencesOptions): UsePromptReferencesResult {
  const [highlightedSlotID, setHighlightedSlotID] = useState<string | null>(null);

  useEffect(() => {
    setHighlightedSlotID(null);
  }, [nodeID, suspended]);

  const promptReferences = useMemo(
    () => buildPromptReferences(slots, { sources, nameFor, slotKind, mode }),
    [mode, nameFor, slotKind, slots, sources],
  );

  const invalidPromptRefReason = useMemo(
    () => (prompt ? firstInvalidPromptRefReason(prompt, promptReferences.bySlotID) : ""),
    [prompt, promptReferences.bySlotID],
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
