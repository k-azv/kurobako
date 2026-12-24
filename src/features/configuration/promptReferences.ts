import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import type {
  ConfigReferenceAdmission,
  DesignSheet,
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
import type { ReferenceAssetChoice } from "./canvasReferenceChoices";
import {
  collectMissingDesignSheetFallbackLabels,
  referenceKindRejection,
} from "./configFormHelpers";
import { evaluateDesignSheetAdmission } from "./designSheetAdmission";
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
  if (slot.kind === "design_sheet") {
    return false;
  }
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

function designSheetScopeLabel(
  slot: ReferenceSlot,
  messages: ReturnType<typeof activeMessages>,
): string {
  const scope = slot.design_sheet?.scope;
  if (scope === "global") return messages.libraryScopeGlobal();
  if (scope === "project") return messages.libraryScopeProject();
  return "";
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
  let designSheetOrdinal = 0;

  const baseItems: PromptReferenceItem[] = slots.map((slot, index) => {
    const kind = kinds[index]!;
    const kindLabel = mediaKindLabel(kind);
    const isDesignSheet = slot.kind === "design_sheet";
    const missingDesignSheet = isDesignSheet && slot.design_sheet?.missing === true;
    const displayName = missingDesignSheet
      ? displayNames[index] || ""
      : displayNames[index] || kindLabel;
    const fixedRole = isFixedSemanticRole(slot.role, mode?.role_meta);
    const roleLabel = catalogRoleLabel(slot.role);
    let sourceTypeLabel: string;
    if (slot.kind === "node_reference") {
      sourceTypeLabel = messages.panelRefSourceCanvasNode();
    } else if (isDesignSheet) {
      sourceTypeLabel = messages.panelRefSourceDesignSheet();
    } else {
      sourceTypeLabel = messages.panelRefSourceIndependent();
    }
    const fileName = slot.media?.name?.trim() ?? "";
    const textBodySummary =
      kind === "text" ? summarizeTextBody(sources?.[slot.source_node_id]?.text_body, 120) : "";
    let positionLabel: string;
    if (isDesignSheet) {
      positionLabel = String(++designSheetOrdinal);
    } else if (isMediaKind(kind)) {
      positionLabel = messages.panelRefPositionSlot(++mediaOrdinal);
    } else {
      positionLabel = messages.panelRefPositionText(++textOrdinal);
    }

    let valid = true;
    let invalidReason = "";
    if (missingDesignSheet) {
      valid = false;
      invalidReason = renderValidationIssue(
        (slot.id && promptSlotIssues?.[slot.id]) || {
          code: "prompt_ref_invalid",
          params: { reason: "missing_design_sheet" },
        },
      );
    } else if (emptyFlags[index]) {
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
  const designSheetScopeCounts = new Map<string, number>();

  for (const item of baseItems) {
    nameCounts.set(item.displayName, (nameCounts.get(item.displayName) ?? 0) + 1);
    if (item.kind === "design_sheet") {
      const scopeLabel = designSheetScopeLabel(item.slot, messages);
      if (scopeLabel) {
        const scopeKey = `${item.displayName}\u0000${scopeLabel}`;
        designSheetScopeCounts.set(scopeKey, (designSheetScopeCounts.get(scopeKey) ?? 0) + 1);
      }
      continue;
    }
    const baseKey = `${item.displayName}\u0000${item.sourceTypeLabel}\u0000${item.fileName}`;
    detailCounts.set(baseKey, (detailCounts.get(baseKey) ?? 0) + 1);
    const roleKey = `${baseKey}\u0000${item.fixedRole ? item.roleLabel : ""}`;
    roleDetailCounts.set(roleKey, (roleDetailCounts.get(roleKey) ?? 0) + 1);
  }

  const items = baseItems.map((item) => {
    const duplicateName = (nameCounts.get(item.displayName) ?? 0) > 1;
    if (item.kind === "design_sheet") {
      const descSummary = summarizeTextBody(item.slot.design_sheet?.description, 60);
      const scopeLabel = designSheetScopeLabel(item.slot, messages);
      if (!duplicateName) {
        return { ...item, disambiguationDetail: descSummary || item.sourceTypeLabel };
      }
      const scopeKey = `${item.displayName}\u0000${scopeLabel}`;
      if (scopeLabel && (designSheetScopeCounts.get(scopeKey) ?? 0) === 1) {
        return { ...item, disambiguationDetail: scopeLabel };
      }
      const fallbackScope = scopeLabel || item.sourceTypeLabel;
      return { ...item, disambiguationDetail: `${fallbackScope} ${item.positionLabel}` };
    }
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

function resolveAttachedMentionDisplayName(
  item: PromptReferenceItem,
  missingDesignSheetFallbackLabels?: Record<string, string>,
): string {
  if (item.displayName) return item.displayName;
  if (item.kind === "design_sheet" && item.slot.design_sheet?.missing) {
    return (
      missingDesignSheetFallbackLabels?.[item.slotID]?.trim() ||
      activeMessages().panelDesignSheetFallbackName()
    );
  }
  return "";
}

export function filterPromptReferences(
  items: readonly PromptReferenceItem[],
  query: string,
  missingDesignSheetFallbackLabels?: Record<string, string>,
): PromptReferenceItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];
  return items.filter((item) => {
    const displayName = resolveAttachedMentionDisplayName(item, missingDesignSheetFallbackLabels);
    const haystacks = [
      displayName,
      item.roleLabel,
      item.kindLabel,
      item.fileName,
      item.textBodySummary,
      item.slot.design_sheet?.description ?? "",
    ];
    return haystacks.some((value) => value.toLowerCase().includes(normalized));
  });
}

export type PromptMentionOption =
  | {
      source: "attached";
      key: string;
      item: PromptReferenceItem;
    }
  | {
      source: "canvas_node";
      key: string;
      nodeID: string;
      choice: ReferenceAssetChoice;
      kindLabel: string;
      detail: string;
    }
  | {
      source: "design_sheet";
      key: string;
      sheet: DesignSheet;
      detail: string;
    };

export interface PromptMentionAttachedEntry {
  key: string;
  item: PromptReferenceItem;
  displayName: string;
  selectableIndex: number | null;
}

export interface PromptMentionCanvasEntry {
  key: string;
  nodeID: string;
  choice: ReferenceAssetChoice;
  kindLabel: string;
  detail: string;
  blockedReason: string;
  selectableIndex: number | null;
}

export interface PromptMentionDesignSheetEntry {
  key: string;
  sheet: DesignSheet;
  detail: string;
  blockedReason: string;
  countItems: Array<{ kind: string; compatible: boolean }>;
  selectableIndex: number | null;
}

export interface MentionCanvasNodeConfig {
  readonly choices: readonly ReferenceAssetChoice[];
  readonly currentNodeID?: string;
  readonly referencedNodeIDs?: readonly string[];
  readonly referenceAdmission?: ConfigReferenceAdmission;
  readonly reservedUploadKinds?: Record<string, number>;
  readonly modelBlockReason?: string;
  readonly loading?: boolean;
}

export interface MentionDesignSheetConfig {
  readonly sheets: readonly DesignSheet[];
  readonly attachedDesignSheetIDs?: readonly string[];
  readonly referenceAdmission?: ConfigReferenceAdmission;
  readonly reservedUploadKinds?: Record<string, number>;
  readonly modelBlockReason?: string;
  readonly loading?: boolean;
}

export interface PromptMentionGroups {
  attached: PromptMentionAttachedEntry[];
  canvasNodes: PromptMentionCanvasEntry[];
  designSheets: PromptMentionDesignSheetEntry[];
  selectableOptions: PromptMentionOption[];
  hasCanvasContent: boolean;
  hasDesignSheetContent: boolean;
  canvasLoading: boolean;
  designSheetLoading: boolean;
}

export interface BuildPromptMentionGroupsOptions {
  attachedItems: readonly PromptReferenceItem[];
  canvasChoices?: readonly ReferenceAssetChoice[];
  designSheets?: readonly DesignSheet[];
  query: string;
  currentNodeID?: string;
  referencedNodeIDs?: readonly string[];
  attachedDesignSheetIDs?: readonly string[];
  missingDesignSheetFallbackLabels?: Record<string, string>;
  referenceAdmission?: ConfigReferenceAdmission;
  reservedUploadKinds?: Record<string, number>;
  modelBlockReason?: string;
  canvasLoading?: boolean;
  designSheetLoading?: boolean;
}

function canvasChoiceDetail(choice: ReferenceAssetChoice): string {
  if (choice.kind === "text") {
    return summarizeTextBody(choice.textBody, 60);
  }
  if (choice.assetName && choice.assetName !== choice.name) {
    return choice.assetName;
  }
  return "";
}

export function buildPromptMentionGroups({
  attachedItems,
  canvasChoices = [],
  designSheets: rawDesignSheets = [],
  query,
  currentNodeID,
  referencedNodeIDs,
  attachedDesignSheetIDs,
  missingDesignSheetFallbackLabels,
  referenceAdmission,
  reservedUploadKinds,
  modelBlockReason,
  canvasLoading = false,
  designSheetLoading = false,
}: BuildPromptMentionGroupsOptions): PromptMentionGroups {
  const filteredAttached = filterPromptReferences(
    attachedItems,
    query,
    missingDesignSheetFallbackLabels,
  );
  const selectableOptions: PromptMentionOption[] = [];
  const enabledAttached: PromptMentionAttachedEntry[] = [];
  const blockedAttached: PromptMentionAttachedEntry[] = [];
  for (const item of filteredAttached) {
    const key = `attached:${item.slotID}`;
    const displayName = resolveAttachedMentionDisplayName(item, missingDesignSheetFallbackLabels);
    if (item.kind === "design_sheet" && !item.valid) {
      blockedAttached.push({ key, item, displayName, selectableIndex: null });
      continue;
    }
    const selectableIndex = selectableOptions.length;
    selectableOptions.push({ source: "attached", key, item });
    enabledAttached.push({ key, item, displayName, selectableIndex });
  }
  const attached = [...enabledAttached, ...blockedAttached];

  const normalized = query.trim().toLowerCase();
  const referencedSet = new Set(referencedNodeIDs ?? []);
  const rankedCanvas: Array<{
    nodeID: string;
    choice: ReferenceAssetChoice;
    kindLabel: string;
    detail: string;
    blockedReason: string;
    nameMatches: boolean;
    index: number;
  }> = [];

  for (let index = 0; index < canvasChoices.length; index += 1) {
    const choice = canvasChoices[index]!;
    const nodeID = choice.nodeID;
    if (!nodeID || (currentNodeID && nodeID === currentNodeID) || referencedSet.has(nodeID)) {
      continue;
    }
    if (choice.kind === "text" ? !(choice.textBody ?? "").trim() : !choice.assetID) {
      continue;
    }
    const kindLabel = mediaKindLabel(choice.kind);
    const detail = canvasChoiceDetail(choice);
    const nameMatches = !normalized || choice.name.toLowerCase().includes(normalized);
    const secondaryMatches =
      normalized !== "" &&
      (kindLabel.toLowerCase().includes(normalized) ||
        choice.assetName?.toLowerCase().includes(normalized) === true ||
        detail.toLowerCase().includes(normalized) ||
        choice.textBody?.toLowerCase().includes(normalized) === true);
    if (!nameMatches && !secondaryMatches) continue;
    const blockedReason =
      modelBlockReason ||
      referenceKindRejection(referenceAdmission, choice.kind, reservedUploadKinds);
    rankedCanvas.push({
      nodeID,
      choice,
      kindLabel,
      detail,
      blockedReason,
      nameMatches,
      index,
    });
  }

  rankedCanvas.sort(
    (left, right) =>
      Number(Boolean(left.blockedReason)) - Number(Boolean(right.blockedReason)) ||
      Number(right.nameMatches) - Number(left.nameMatches) ||
      left.index - right.index,
  );

  const canvasNodes: PromptMentionCanvasEntry[] = rankedCanvas.map((entry) => {
    const key = `canvas:${entry.nodeID}`;
    if (entry.blockedReason) {
      return {
        key,
        nodeID: entry.nodeID,
        choice: entry.choice,
        kindLabel: entry.kindLabel,
        detail: entry.detail,
        blockedReason: entry.blockedReason,
        selectableIndex: null,
      };
    }
    const selectableIndex = selectableOptions.length;
    selectableOptions.push({
      source: "canvas_node",
      key,
      nodeID: entry.nodeID,
      choice: entry.choice,
      kindLabel: entry.kindLabel,
      detail: entry.detail,
    });
    return {
      key,
      nodeID: entry.nodeID,
      choice: entry.choice,
      kindLabel: entry.kindLabel,
      detail: entry.detail,
      blockedReason: "",
      selectableIndex,
    };
  });

  const attachedSheetSet = new Set(attachedDesignSheetIDs ?? []);
  const rankedSheets: Array<{
    sheet: DesignSheet;
    detail: string;
    blockedReason: string;
    countItems: Array<{ kind: string; compatible: boolean }>;
    nameMatches: boolean;
    index: number;
  }> = [];

  for (let index = 0; index < rawDesignSheets.length; index += 1) {
    const sheet = rawDesignSheets[index]!;
    if (!sheet.id || attachedSheetSet.has(sheet.id)) continue;
    const nameMatches = !normalized || sheet.name.toLowerCase().includes(normalized);
    const descriptionMatches =
      normalized !== "" && sheet.description.toLowerCase().includes(normalized);
    if (!nameMatches && !descriptionMatches) continue;
    const admission = evaluateDesignSheetAdmission({
      sheet,
      admission: referenceAdmission,
      attachedDesignSheetIDs: attachedSheetSet,
      reservedKinds: reservedUploadKinds,
      modelBlockReason,
    });
    const countItems = sheet.items.map((item, itemIdx) => ({
      kind: item.kind,
      compatible: admission.itemCompatibility[itemIdx] !== false,
    }));
    rankedSheets.push({
      sheet,
      detail: summarizeTextBody(sheet.description, 60),
      blockedReason: admission.allowed ? "" : admission.reason,
      countItems,
      nameMatches,
      index,
    });
  }

  rankedSheets.sort(
    (left, right) =>
      Number(Boolean(left.blockedReason)) - Number(Boolean(right.blockedReason)) ||
      Number(right.nameMatches) - Number(left.nameMatches) ||
      left.index - right.index,
  );

  const designSheets: PromptMentionDesignSheetEntry[] = rankedSheets.map((entry) => {
    const key = `design_sheet:${entry.sheet.id}`;
    if (entry.blockedReason) {
      return {
        key,
        sheet: entry.sheet,
        detail: entry.detail,
        blockedReason: entry.blockedReason,
        countItems: entry.countItems,
        selectableIndex: null,
      };
    }
    const selectableIndex = selectableOptions.length;
    selectableOptions.push({
      source: "design_sheet",
      key,
      sheet: entry.sheet,
      detail: entry.detail,
    });
    return {
      key,
      sheet: entry.sheet,
      detail: entry.detail,
      blockedReason: "",
      countItems: entry.countItems,
      selectableIndex,
    };
  });

  const hasCanvasContent = canvasNodes.length > 0 || canvasLoading;
  const hasDesignSheetContent = designSheets.length > 0 || designSheetLoading;
  return {
    attached,
    canvasNodes,
    designSheets,
    selectableOptions,
    hasCanvasContent,
    hasDesignSheetContent,
    canvasLoading,
    designSheetLoading,
  };
}

export function buildPromptMentionGroupsForCanvas(
  attachedItems: readonly PromptReferenceItem[],
  query: string,
  canvas?: MentionCanvasNodeConfig,
  designSheets?: MentionDesignSheetConfig,
  missingDesignSheetFallbackLabels?: Record<string, string>,
): PromptMentionGroups {
  return buildPromptMentionGroups({
    attachedItems,
    canvasChoices: canvas?.choices,
    designSheets: designSheets?.sheets,
    query,
    currentNodeID: canvas?.currentNodeID,
    referencedNodeIDs: canvas?.referencedNodeIDs,
    attachedDesignSheetIDs: designSheets?.attachedDesignSheetIDs,
    missingDesignSheetFallbackLabels,
    referenceAdmission: designSheets?.referenceAdmission ?? canvas?.referenceAdmission,
    reservedUploadKinds: designSheets?.reservedUploadKinds ?? canvas?.reservedUploadKinds,
    modelBlockReason: designSheets?.modelBlockReason ?? canvas?.modelBlockReason,
    canvasLoading: canvas?.loading,
    designSheetLoading: designSheets?.loading,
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
  missingDesignSheetFallbackLabels: Record<string, string> | undefined;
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
  const missingDesignSheetFallbackLabels = useMemo(
    () => collectMissingDesignSheetFallbackLabels(slots, prompt),
    [prompt, slots],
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
    missingDesignSheetFallbackLabels,
    highlightedSlotID,
    setHighlightedSlotID,
  };
}
