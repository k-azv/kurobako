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
 * 维护配置浮舱参考槽位的稳定渲染键（含同素材重复槽位身份）与槽位编辑指令规划：
 * `canApply` 走只读匹配，不分配或提交任何序号；`planEdit` 预检通过后调用 `resolve` 为当前基准槽位建键，
 * 避免尚未渲染的新槽位在推演期间首次渲染与提交后 `sync` 发生键切换；目标序列仍待提交后由 `sync` 写入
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
        return this.inspectKeys(base.references).some((entry) => entry.id === command.id);
      case "remove_text":
        return base.references.some((slot) => isMatchingTextReference(slot, command.sourceNodeID));
      case "reorder": {
        const mediaEntries = this.inspectKeys(base.references).filter(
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
    if (!this.canApply(base, command, context.isTextReference)) {
      return undefined;
    }
    const baseEntries = this.resolve(base.references);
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
      case "remove_slot":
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

  /**
   * 分两步以逐槽身份校验为前提同步稳定键：
   * 1) 仅当 `applied.references` 与 `entries` 长度及逐槽身份均一致时，才提交 `this.entries` 并绑定 `applied.references`，
   *    不一致则直接放弃，不改写既有表
   * 2) 再独立校验可选 `live.references` 是否仍与 `entries` 长度及逐槽身份一致；
   *    仅在完全一致时绑定 `live.references`，若推演期间并发增删或重排导致 `live` 偏离则跳过 `live` 绑定
   */
  sync(applied: NodeDraft, entries: ReferenceSlotKeyEntry[], live?: NodeDraft): void {
    if (!entriesMatchReferences(applied.references, entries)) return;
    this.entries = entries.map((entry) => ({ ...entry }));
    const bind = (references: ReferenceSlot[]): void => {
      if (!entriesMatchReferences(references, entries)) return;
      references.forEach((reference, index) => {
        this.bySlot.set(reference, entries[index]!.id);
      });
    };
    bind(applied.references);
    if (live) bind(live.references);
  }

  // 只读匹配已有槽位键，未见槽位保持空键而不递增 next
  private inspectKeys(references: ReferenceSlot[]): KeyedReferenceSlot[] {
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
      const matched = directIDs[index] ?? pending.get(identity)?.shift();
      const id = matched ?? (commit ? `reference-slot-${++this.next}` : "");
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

function referenceSlotIdentity(slot: ReferenceSlot): string {
  return JSON.stringify([slot.kind, slot.source_node_id, slot.asset_id]);
}
