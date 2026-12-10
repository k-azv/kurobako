import { arrayMove } from "@dnd-kit/sortable";
import type { NodeDraft, PlanNodeDraftEditRequest, ReferenceSlot } from "@/api/client";

interface ReferenceSlotKeyEntry {
  id: string;
  identity: string;
}

export interface KeyedReferenceSlot extends ReferenceSlotKeyEntry {
  slot: ReferenceSlot;
  index: number;
}

export type ReferenceSlotEditCommand =
  | { kind: "set_role"; id: string; role: string }
  | { kind: "remove_slot"; id: string }
  | { kind: "remove_text"; sourceNodeID: string }
  | { kind: "reorder"; fromID: string; toID: string };

export interface PendingReferenceReorder {
  seq: number;
  fromID: string;
  toID: string;
}

interface PlannedReferenceSlotEdit {
  request: PlanNodeDraftEditRequest;
  nextEntries: ReferenceSlotKeyEntry[];
}

interface ReferenceSlotPlanContext {
  isTextReference: (slot: ReferenceSlot) => boolean;
  sourceTypes: Record<string, string>;
}

interface ReorderedMediaEntries {
  reordered: KeyedReferenceSlot[];
  fromSlotIndex: number;
  toSlotIndex: number;
}

interface OptimisticReorderOptions {
  isTextReference: (slot: ReferenceSlot) => boolean;
  slotKind: (slot: ReferenceSlot) => string;
  orderedImageMode: boolean;
}

export interface DraftReferenceSlotTracker {
  resolve: (references: ReferenceSlot[]) => KeyedReferenceSlot[];
  canApply: (
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    isTextReference: (slot: ReferenceSlot) => boolean,
  ) => boolean;
  planEdit: (
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    context: ReferenceSlotPlanContext,
  ) => PlannedReferenceSlotEdit | undefined;
  sync: (applied: NodeDraft, entries: ReferenceSlotKeyEntry[], live?: NodeDraft) => void;
}

function reorderMediaEntries(
  baseEntries: ReadonlyArray<KeyedReferenceSlot>,
  fromID: string,
  toID: string,
  isTextReference: (slot: ReferenceSlot) => boolean,
): ReorderedMediaEntries | undefined {
  if (!fromID || !toID || fromID === toID) return undefined;
  const mediaPositions: number[] = [];
  let baseFrom = -1;
  let baseTo = -1;
  baseEntries.forEach((entry, arrayIndex) => {
    if (isTextReference(entry.slot)) return;
    if (entry.id === fromID) baseFrom = mediaPositions.length;
    if (entry.id === toID) baseTo = mediaPositions.length;
    mediaPositions.push(arrayIndex);
  });
  if (baseFrom < 0 || baseTo < 0) return undefined;
  const order = arrayMove(mediaPositions, baseFrom, baseTo);
  const reordered = [...baseEntries];
  mediaPositions.forEach((position, idx) => {
    const moved = baseEntries[order[idx]!]!;
    reordered[position] = moved.index === position ? moved : { ...moved, index: position };
  });
  return {
    reordered,
    fromSlotIndex: mediaPositions[baseFrom]!,
    toSlotIndex: mediaPositions[baseTo]!,
  };
}

export function createDraftReferenceSlotTracker(): DraftReferenceSlotTracker {
  let next = 0;
  let entries: ReferenceSlotKeyEntry[] = [];
  // 仅由 planEdit 写入当前规划键表，并在 sync 提交后清空，不随推演在途的普通 resolve() 被清除
  let reserved: ReferenceSlotKeyEntry[] = [];
  const bySlot = new WeakMap<ReferenceSlot, string>();

  const computeKeys = (
    references: ReferenceSlot[],
    commit: boolean,
    recordAsReserved = false,
  ): KeyedReferenceSlot[] => {
    const claimed = new Set<string>();
    const directIDs = references.map((slot) => {
      const existing = bySlot.get(slot);
      if (existing) claimed.add(existing);
      return existing;
    });
    const queued = new Set<string>(claimed);
    const preferReserved = reserved.length > 0 && entriesMatchReferences(references, reserved);
    const primaryPending = collectUnclaimedKeys(preferReserved ? reserved : entries, queued);
    const fallbackPending = collectUnclaimedKeys(preferReserved ? entries : reserved, queued);
    const resolved = references.map((slot, index) => {
      const identity = referenceSlotIdentity(slot);
      const matched =
        directIDs[index] ??
        primaryPending.get(identity)?.shift() ??
        fallbackPending.get(identity)?.shift();
      const id = matched ?? (commit ? `reference-slot-${++next}` : "");
      if (commit) {
        bySlot.set(slot, id);
      }
      return { id, identity, slot, index };
    });
    if (commit) {
      const committed = stripSlotEntries(resolved);
      entries = committed;
      if (recordAsReserved) {
        reserved = committed;
      }
    }
    return resolved;
  };

  const buildEdit = (
    base: NodeDraft,
    baseEntries: ReadonlyArray<KeyedReferenceSlot>,
    command: ReferenceSlotEditCommand,
    context: ReferenceSlotPlanContext,
  ): PlannedReferenceSlotEdit | undefined => {
    switch (command.kind) {
      case "set_role": {
        if (!command.id) return undefined;
        const baseIndex = baseEntries.findIndex((entry) => entry.id === command.id);
        if (baseIndex < 0) return undefined;
        return {
          nextEntries: stripSlotEntries(baseEntries),
          request: {
            operation: "set_reference_role",
            draft: base,
            source_types: context.sourceTypes,
            slot_index: baseIndex,
            role: command.role,
          },
        };
      }
      case "remove_slot":
        if (!command.id) return undefined;
        return buildRemoveSlotEdit(
          base,
          baseEntries,
          baseEntries.findIndex((entry) => entry.id === command.id),
          context.sourceTypes,
        );
      case "remove_text":
        return buildRemoveSlotEdit(
          base,
          baseEntries,
          baseEntries.findIndex(({ slot }) => isMatchingTextReference(slot, command.sourceNodeID)),
          context.sourceTypes,
        );
      case "reorder": {
        const reordered = reorderMediaEntries(
          baseEntries,
          command.fromID,
          command.toID,
          context.isTextReference,
        );
        if (!reordered) return undefined;
        return {
          nextEntries: stripSlotEntries(reordered.reordered),
          request: {
            operation: "reorder_references",
            draft: base,
            source_types: context.sourceTypes,
            from_slot_index: reordered.fromSlotIndex,
            to_slot_index: reordered.toSlotIndex,
          },
        };
      }
    }
  };

  const canApply = (
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    isTextReference: (slot: ReferenceSlot) => boolean,
  ): boolean =>
    buildEdit(base, computeKeys(base.references, false), command, {
      isTextReference,
      sourceTypes: {},
    }) !== undefined;

  return {
    resolve: (references) => computeKeys(references, true),
    canApply,
    planEdit: (base, command, context) => {
      if (!canApply(base, command, context.isTextReference)) {
        return undefined;
      }
      return buildEdit(base, computeKeys(base.references, true, true), command, context);
    },
    sync: (applied, nextEntries, live) => {
      if (!entriesMatchReferences(applied.references, nextEntries)) return;
      entries = nextEntries.map((entry) => ({ ...entry }));
      reserved = [];
      const bind = (references: ReferenceSlot[]): void => {
        if (!entriesMatchReferences(references, nextEntries)) return;
        references.forEach((reference, index) => {
          bySlot.set(reference, nextEntries[index]!.id);
        });
      };
      bind(applied.references);
      if (live) bind(live.references);
    },
  };
}

function collectUnclaimedKeys(
  source: ReadonlyArray<ReferenceSlotKeyEntry>,
  excludedIDs: Set<string>,
): Map<string, string[]> {
  const byIdentity = new Map<string, string[]>();
  for (const entry of source) {
    if (excludedIDs.has(entry.id)) continue;
    excludedIDs.add(entry.id);
    const ids = byIdentity.get(entry.identity) ?? [];
    ids.push(entry.id);
    byIdentity.set(entry.identity, ids);
  }
  return byIdentity;
}

function isMatchingTextReference(slot: ReferenceSlot, sourceNodeID: string): boolean {
  return slot.kind === "node_reference" && slot.source_node_id === sourceNodeID;
}

function buildRemoveSlotEdit(
  base: NodeDraft,
  baseEntries: ReadonlyArray<KeyedReferenceSlot>,
  baseIndex: number,
  sourceTypes: Record<string, string>,
): PlannedReferenceSlotEdit | undefined {
  if (baseIndex < 0) return undefined;
  return {
    nextEntries: stripSlotEntries(baseEntries.filter((_entry, index) => index !== baseIndex)),
    request: {
      operation: "remove_reference",
      draft: base,
      source_types: sourceTypes,
      slot_index: baseIndex,
    },
  };
}

function entriesMatchReferences(
  references: ReadonlyArray<ReferenceSlot>,
  entries: ReadonlyArray<ReferenceSlotKeyEntry>,
): boolean {
  return (
    references.length === entries.length &&
    references.every(
      (reference, index) => referenceSlotIdentity(reference) === entries[index]!.identity,
    )
  );
}

function stripSlotEntries(entries: ReadonlyArray<ReferenceSlotKeyEntry>): ReferenceSlotKeyEntry[] {
  return entries.map(({ id, identity }) => ({ id, identity }));
}

function partitionKeyedSlots(
  keyed: KeyedReferenceSlot[],
  isTextReference: (slot: ReferenceSlot) => boolean,
  slotKind: (slot: ReferenceSlot) => string,
): {
  keyedDraftReferences: KeyedReferenceSlot[];
  textSlots: KeyedReferenceSlot[];
  mediaSlots: KeyedReferenceSlot[];
  imageSlots: KeyedReferenceSlot[];
} {
  const textSlots: KeyedReferenceSlot[] = [];
  const mediaSlots: KeyedReferenceSlot[] = [];
  const imageSlots: KeyedReferenceSlot[] = [];
  for (const entry of keyed) {
    if (isTextReference(entry.slot)) {
      textSlots.push(entry);
    } else {
      mediaSlots.push(entry);
      if (slotKind(entry.slot) === "image") imageSlots.push(entry);
    }
  }
  return { keyedDraftReferences: keyed, textSlots, mediaSlots, imageSlots };
}

function referenceSlotIdentity(slot: ReferenceSlot): string {
  if (slot.kind === "node_reference") {
    return JSON.stringify([slot.kind, slot.source_node_id]);
  }
  return JSON.stringify([slot.kind, slot.asset_id]);
}

export function applyOptimisticReorders(
  serverKeyedReferences: KeyedReferenceSlot[],
  pendingReorders: ReadonlyArray<PendingReferenceReorder>,
  options: OptimisticReorderOptions,
): KeyedReferenceSlot[] {
  if (pendingReorders.length === 0) return serverKeyedReferences;

  let current = serverKeyedReferences;
  let moved = false;
  for (const pending of pendingReorders) {
    const result = reorderMediaEntries(
      current,
      pending.fromID,
      pending.toID,
      options.isTextReference,
    );
    if (!result) continue;
    current = result.reordered;
    moved = true;
  }
  if (!moved || !options.orderedImageMode) return current;

  const authoritativeImageRoles = serverKeyedReferences
    .filter(
      (entry) => !options.isTextReference(entry.slot) && options.slotKind(entry.slot) === "image",
    )
    .map((entry) => entry.slot.role);
  if (authoritativeImageRoles.length === 0) return current;

  let imageIndex = 0;
  return current.map((entry) => {
    if (options.isTextReference(entry.slot) || options.slotKind(entry.slot) !== "image") {
      return entry;
    }
    const nextRole = authoritativeImageRoles[imageIndex] ?? entry.slot.role;
    imageIndex += 1;
    if (entry.slot.role === nextRole) return entry;
    // 仅在展示投影上浅拷贝 slot.role，绝不修改权威 serverDraft
    return {
      ...entry,
      slot: { ...entry.slot, role: nextRole },
    };
  });
}

export function projectReferenceSlots(
  serverReferences: ReferenceSlot[],
  slotTracker: DraftReferenceSlotTracker,
  pendingReorders: ReadonlyArray<PendingReferenceReorder>,
  options: OptimisticReorderOptions,
): {
  keyedDraftReferences: KeyedReferenceSlot[];
  textSlots: KeyedReferenceSlot[];
  serverMediaSlots: KeyedReferenceSlot[];
  mediaSlots: KeyedReferenceSlot[];
  imageSlots: KeyedReferenceSlot[];
} {
  const serverKeyedReferences = slotTracker.resolve(serverReferences);
  const authoritative = partitionKeyedSlots(
    serverKeyedReferences,
    options.isTextReference,
    options.slotKind,
  );
  const optimisticKeyedReferences = applyOptimisticReorders(
    serverKeyedReferences,
    pendingReorders,
    options,
  );
  if (optimisticKeyedReferences === serverKeyedReferences) {
    return {
      keyedDraftReferences: authoritative.keyedDraftReferences,
      textSlots: authoritative.textSlots,
      serverMediaSlots: authoritative.mediaSlots,
      mediaSlots: authoritative.mediaSlots,
      imageSlots: authoritative.imageSlots,
    };
  }
  const optimistic = partitionKeyedSlots(
    optimisticKeyedReferences,
    options.isTextReference,
    options.slotKind,
  );
  return {
    keyedDraftReferences: optimistic.keyedDraftReferences,
    textSlots: authoritative.textSlots,
    serverMediaSlots: authoritative.mediaSlots,
    mediaSlots: optimistic.mediaSlots,
    imageSlots: optimistic.imageSlots,
  };
}
