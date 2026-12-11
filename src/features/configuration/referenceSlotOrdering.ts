import { arrayMove } from "@dnd-kit/sortable";
import type { NodeConfig, PlanNodeConfigEditRequest, ReferenceSlot } from "@/api/client";

export interface KeyedReferenceSlot {
  id: string;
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

export interface ReferenceSlotPlanContext {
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

export function keyReferenceSlots(references: ReferenceSlot[]): KeyedReferenceSlot[] {
  return references.map((slot, index) => ({ id: slot.id, slot, index }));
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

function isMatchingTextReference(slot: ReferenceSlot, sourceNodeID: string): boolean {
  return slot.kind === "node_reference" && slot.source_node_id === sourceNodeID;
}

// 槽位身份由后端持久化 id 权威提供，规划时按 id 直接定位当前索引
export function planReferenceSlotEdit(
  base: NodeConfig,
  command: ReferenceSlotEditCommand,
  context: ReferenceSlotPlanContext,
): PlanNodeConfigEditRequest | undefined {
  const entries = keyReferenceSlots(base.references);
  switch (command.kind) {
    case "set_role": {
      if (!command.id) return undefined;
      const slotIndex = entries.findIndex((entry) => entry.id === command.id);
      if (slotIndex < 0) return undefined;
      return {
        operation: "set_reference_role",
        config: base,
        source_types: context.sourceTypes,
        slot_index: slotIndex,
        role: command.role,
      };
    }
    case "remove_slot": {
      if (!command.id) return undefined;
      const slotIndex = entries.findIndex((entry) => entry.id === command.id);
      if (slotIndex < 0) return undefined;
      return {
        operation: "remove_reference",
        config: base,
        source_types: context.sourceTypes,
        slot_index: slotIndex,
      };
    }
    case "remove_text": {
      const slotIndex = entries.findIndex(({ slot }) =>
        isMatchingTextReference(slot, command.sourceNodeID),
      );
      if (slotIndex < 0) return undefined;
      return {
        operation: "remove_reference",
        config: base,
        source_types: context.sourceTypes,
        slot_index: slotIndex,
      };
    }
    case "reorder": {
      const reordered = reorderMediaEntries(
        entries,
        command.fromID,
        command.toID,
        context.isTextReference,
      );
      if (!reordered) return undefined;
      return {
        operation: "reorder_references",
        config: base,
        source_types: context.sourceTypes,
        from_slot_index: reordered.fromSlotIndex,
        to_slot_index: reordered.toSlotIndex,
      };
    }
  }
}

function partitionKeyedSlots(
  keyed: KeyedReferenceSlot[],
  isTextReference: (slot: ReferenceSlot) => boolean,
): {
  keyedConfigReferences: KeyedReferenceSlot[];
  textSlots: KeyedReferenceSlot[];
  mediaSlots: KeyedReferenceSlot[];
} {
  const textSlots: KeyedReferenceSlot[] = [];
  const mediaSlots: KeyedReferenceSlot[] = [];
  for (const entry of keyed) {
    if (isTextReference(entry.slot)) {
      textSlots.push(entry);
    } else {
      mediaSlots.push(entry);
    }
  }
  return { keyedConfigReferences: keyed, textSlots, mediaSlots };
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
    // 仅在展示投影上浅拷贝 slot.role，绝不修改权威 serverConfig
    return {
      ...entry,
      slot: { ...entry.slot, role: nextRole },
    };
  });
}

export function projectReferenceSlots(
  serverReferences: ReferenceSlot[],
  pendingReorders: ReadonlyArray<PendingReferenceReorder>,
  options: OptimisticReorderOptions,
): {
  keyedConfigReferences: KeyedReferenceSlot[];
  textSlots: KeyedReferenceSlot[];
  serverMediaSlots: KeyedReferenceSlot[];
  mediaSlots: KeyedReferenceSlot[];
} {
  const serverKeyedReferences = keyReferenceSlots(serverReferences);
  const authoritative = partitionKeyedSlots(serverKeyedReferences, options.isTextReference);
  const optimisticKeyedReferences = applyOptimisticReorders(
    serverKeyedReferences,
    pendingReorders,
    options,
  );
  if (optimisticKeyedReferences === serverKeyedReferences) {
    return {
      keyedConfigReferences: authoritative.keyedConfigReferences,
      textSlots: authoritative.textSlots,
      serverMediaSlots: authoritative.mediaSlots,
      mediaSlots: authoritative.mediaSlots,
    };
  }
  const optimistic = partitionKeyedSlots(optimisticKeyedReferences, options.isTextReference);
  return {
    keyedConfigReferences: optimistic.keyedConfigReferences,
    textSlots: authoritative.textSlots,
    serverMediaSlots: authoritative.mediaSlots,
    mediaSlots: optimistic.mediaSlots,
  };
}
