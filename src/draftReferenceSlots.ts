import { arrayMove } from "@dnd-kit/sortable";
import type { NodeDraft, PlanNodeDraftEditRequest, ReferenceSlot } from "./mygo";

export interface ReferenceSlotKeyEntry {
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

export interface PlannedReferenceSlotEdit {
  request: PlanNodeDraftEditRequest;
  nextEntries: ReferenceSlotKeyEntry[];
}

export interface ReferenceSlotPlanContext {
  isTextReference: (slot: ReferenceSlot) => boolean;
  sourceTypes: Record<string, string>;
}

/**
 * 维护配置浮舱参考槽位的稳定渲染键（含同素材重复槽位身份）与槽位编辑指令规划，
 * 通过非破坏性 peek 避免预检或失败推演污染已提交槽位键表
 */
export class DraftReferenceSlotTracker {
  private next = 0;
  private entries: ReferenceSlotKeyEntry[] = [];
  private readonly bySlot = new WeakMap<ReferenceSlot, string>();

  resolve(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, true);
  }

  canApply(
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    isTextReference: (slot: ReferenceSlot) => boolean,
  ): boolean {
    switch (command.kind) {
      case "set_role":
      case "remove_slot":
        return this.peek(base.references).some((entry) => entry.id === command.id);
      case "remove_text":
        return base.references.some(
          (slot) => slot.kind === "node_reference" && slot.source_node_id === command.sourceNodeID,
        );
      case "reorder": {
        const mediaEntries = this.peek(base.references).filter(
          ({ slot }) => !isTextReference(slot),
        );
        return (
          mediaEntries.some(({ id }) => id === command.fromID) &&
          mediaEntries.some(({ id }) => id === command.toID)
        );
      }
    }
  }

  planEdit(
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    context: ReferenceSlotPlanContext,
  ): PlannedReferenceSlotEdit | undefined {
    const baseEntries = this.peek(base.references);
    switch (command.kind) {
      case "set_role": {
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
      case "remove_slot": {
        const baseIndex = baseEntries.findIndex((entry) => entry.id === command.id);
        if (baseIndex < 0) return undefined;
        return {
          nextEntries: stripSlotEntries(baseEntries.filter((_entry, index) => index !== baseIndex)),
          request: {
            operation: "remove_reference",
            draft: base,
            source_types: context.sourceTypes,
            slot_index: baseIndex,
          },
        };
      }
      case "remove_text": {
        const baseIndex = baseEntries.findIndex(
          ({ slot }) =>
            slot.kind === "node_reference" && slot.source_node_id === command.sourceNodeID,
        );
        if (baseIndex < 0) return undefined;
        return {
          nextEntries: stripSlotEntries(baseEntries.filter((_entry, index) => index !== baseIndex)),
          request: {
            operation: "remove_reference",
            draft: base,
            source_types: context.sourceTypes,
            slot_index: baseIndex,
          },
        };
      }
      case "reorder": {
        const baseMediaEntries = baseEntries.filter(({ slot }) => !context.isTextReference(slot));
        const baseFrom = baseMediaEntries.findIndex(({ id }) => id === command.fromID);
        const baseTo = baseMediaEntries.findIndex(({ id }) => id === command.toID);
        if (baseFrom < 0 || baseTo < 0) return undefined;
        const positions = baseMediaEntries.map(({ index }) => index);
        const order = arrayMove(positions, baseFrom, baseTo);
        const reorderedEntries = [...baseEntries];
        positions.forEach((position, index) => {
          reorderedEntries[position] = baseEntries[order[index]!]!;
        });
        return {
          nextEntries: stripSlotEntries(reorderedEntries),
          request: {
            operation: "reorder_references",
            draft: base,
            source_types: context.sourceTypes,
            from_slot_index: baseMediaEntries[baseFrom]!.index,
            to_slot_index: baseMediaEntries[baseTo]!.index,
          },
        };
      }
    }
  }

  sync(applied: NodeDraft, entries: ReferenceSlotKeyEntry[], live?: NodeDraft): void {
    if (applied.references.length !== entries.length) return;
    this.entries = entries.map((entry) => ({ ...entry }));
    const bind = (references: ReferenceSlot[]): void => {
      if (references.length !== entries.length) return;
      references.forEach((reference, index) => {
        this.bySlot.set(reference, entries[index]!.id);
      });
    };
    bind(applied.references);
    if (live) bind(live.references);
  }

  private peek(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, false);
  }

  private computeKeys(references: ReferenceSlot[], commit: boolean): KeyedReferenceSlot[] {
    const claimed = new Set<string>();
    const directIDs = references.map((slot) => {
      const existing = this.bySlot.get(slot);
      if (existing) claimed.add(existing);
      return existing;
    });
    const pending = new Map<string, string[]>();
    for (const entry of this.entries) {
      if (claimed.has(entry.id)) continue;
      const ids = pending.get(entry.identity) ?? [];
      ids.push(entry.id);
      pending.set(entry.identity, ids);
    }
    const entries = references.map((slot, index) => {
      const identity = referenceSlotIdentity(slot);
      const id =
        directIDs[index] ?? pending.get(identity)?.shift() ?? `reference-slot-${++this.next}`;
      if (commit) {
        this.bySlot.set(slot, id);
      }
      return { id, identity, slot, index };
    });
    if (commit) {
      this.entries = stripSlotEntries(entries);
    }
    return entries;
  }
}

function stripSlotEntries(entries: ReadonlyArray<ReferenceSlotKeyEntry>): ReferenceSlotKeyEntry[] {
  return entries.map(({ id, identity }) => ({ id, identity }));
}

function referenceSlotIdentity(slot: ReferenceSlot): string {
  return JSON.stringify([slot.kind, slot.source_node_id, slot.asset_id]);
}
