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

type SlotKeyResolutionMode = "readonly" | "allocate" | "commit";

/**
 * 维护配置浮舱参考槽位的稳定渲染键（含同素材重复槽位身份）与槽位编辑指令规划：
 * `canApply` 走只读匹配，不分配或提交任何序号；`planEdit` 预分配不重号序号但不提交表；
 * `resolve` 与 `sync` 才把映射写入已提交表
 */
export class DraftReferenceSlotTracker {
  private next = 0;
  private entries: ReferenceSlotKeyEntry[] = [];
  private readonly bySlot = new WeakMap<ReferenceSlot, string>();

  resolve(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, "commit");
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
        return base.references.some(
          (slot) => slot.kind === "node_reference" && slot.source_node_id === command.sourceNodeID,
        );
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
    const baseEntries = this.planKeys(base.references);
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
          baseEntries.findIndex(
            ({ slot }) =>
              slot.kind === "node_reference" && slot.source_node_id === command.sourceNodeID,
          ),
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
   * 在异步推演与提交返回后按逐槽身份一致的前提同步稳定键：
   * `entries` 由本次规划基于同位置序列计算生成；仅当长度与逐槽身份均一致时才更新 `this.entries`
   * 并绑定 `applied.references` 与当前 `live.references`，防止等长但错位的并发草稿绑错渲染键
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
    return this.computeKeys(references, "readonly");
  }

  // 为单次异步编辑预分配未见槽位序号以免后续 sync 撞号，但推演失败时不提交映射表
  private planKeys(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, "allocate");
  }

  private computeKeys(
    references: ReferenceSlot[],
    mode: SlotKeyResolutionMode,
  ): KeyedReferenceSlot[] {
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
      const id = matched ?? (mode === "readonly" ? "" : `reference-slot-${++this.next}`);
      if (mode === "commit") {
        this.bySlot.set(slot, id);
      }
      return { id, identity, slot, index };
    });
    if (mode === "commit") {
      this.entries = stripSlotEntries(entries);
    }
    return entries;
  }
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
