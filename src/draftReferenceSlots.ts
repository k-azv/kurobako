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
 * `canApply` 走只读匹配，不分配或提交任何序号；`planEdit` 预检通过后调用 `resolveForPlan` 为当前基准槽位建键，
 * 并将尚未渲染的新分配键暂存到 `reserved` 中，防止推演期间旧草稿先触发 `resolve` 覆盖键表而导致后续渲染新槽位换键；
 * 目标序列待提交后由 `sync` 写入并清理已采用的 `reserved` 条目
 */
export class DraftReferenceSlotTracker {
  private next = 0;
  private entries: ReferenceSlotKeyEntry[] = [];
  // 暂存 planEdit 预分配但尚未完成同步或渲染的键，跨过推演期间的旧草稿 resolve 重建而不丢失
  private reserved: ReferenceSlotKeyEntry[] = [];
  private readonly bySlot = new WeakMap<ReferenceSlot, string>();

  resolve(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, true);
  }

  canApply(
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    isTextReference: (slot: ReferenceSlot) => boolean,
  ): boolean {
    return (
      this.buildEdit(base, this.inspectKeys(base.references), command, {
        isTextReference,
        sourceTypes: {},
      }) !== undefined
    );
  }

  planEdit(
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    context: ReferenceSlotPlanContext,
  ): PlannedReferenceSlotEdit | undefined {
    if (!this.canApply(base, command, context.isTextReference)) {
      return undefined;
    }
    return this.buildEdit(base, this.resolveForPlan(base.references), command, context);
  }

  /**
   * 分两步以逐槽身份校验为前提同步稳定键：
   * 1) 仅当 `applied.references` 与 `entries` 长度及逐槽身份均一致时，才提交 `this.entries` 并绑定 `applied.references`，
   *    同时从 `reserved` 中清除已被本批 `entries` 采纳的键；不一致则直接放弃，不改写既有表与保留键
   * 2) 再独立校验可选 `live.references` 是否仍与 `entries` 长度及逐槽身份一致；
   *    仅在完全一致时绑定 `live.references`，若推演期间并发增删或重排导致 `live` 偏离则跳过 `live` 绑定
   */
  sync(applied: NodeDraft, entries: ReferenceSlotKeyEntry[], live?: NodeDraft): void {
    if (!entriesMatchReferences(applied.references, entries)) return;
    this.entries = entries.map((entry) => ({ ...entry }));
    const committedIDs = new Set(entries.map((entry) => entry.id));
    this.reserved = this.reserved.filter((entry) => !committedIDs.has(entry.id));
    const bind = (references: ReferenceSlot[]): void => {
      if (!entriesMatchReferences(references, entries)) return;
      references.forEach((reference, index) => {
        this.bySlot.set(reference, entries[index]!.id);
      });
    };
    bind(applied.references);
    if (live) bind(live.references);
  }

  private buildEdit(
    base: NodeDraft,
    baseEntries: ReadonlyArray<KeyedReferenceSlot>,
    command: ReferenceSlotEditCommand,
    context: ReferenceSlotPlanContext,
  ): PlannedReferenceSlotEdit | undefined {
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
        if (!command.fromID || !command.toID) return undefined;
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

  // 只读匹配已有槽位键，未见槽位保持空键而不递增 next
  private inspectKeys(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, false);
  }

  private resolveForPlan(references: ReferenceSlot[]): KeyedReferenceSlot[] {
    return this.computeKeys(references, true, true);
  }

  private computeKeys(
    references: ReferenceSlot[],
    commit: boolean,
    recordNewAsReserved = false,
  ): KeyedReferenceSlot[] {
    const claimed = new Set<string>();
    const directIDs = references.map((slot) => {
      const existing = this.bySlot.get(slot);
      if (existing) claimed.add(existing);
      return existing;
    });
    const queued = new Set<string>(claimed);
    const pending = collectUnclaimedKeys(this.entries, queued);
    const reservedPending = collectUnclaimedKeys(this.reserved, queued);
    const retainedReservedIDs = new Set<string>();
    const entries = references.map((slot, index) => {
      const identity = referenceSlotIdentity(slot);
      let id = directIDs[index] ?? pending.get(identity)?.shift();
      if (!id) {
        const reservedID = reservedPending.get(identity)?.shift();
        if (reservedID) {
          id = reservedID;
          retainedReservedIDs.add(reservedID);
        }
      }
      if (!id) {
        id = commit ? `reference-slot-${++this.next}` : "";
        if (commit) retainedReservedIDs.add(id);
      }
      if (commit) {
        this.bySlot.set(slot, id);
      }
      return { id, identity, slot, index };
    });
    if (commit) {
      this.commitResolvedEntries(entries, retainedReservedIDs, recordNewAsReserved);
    }
    return entries;
  }

  private commitResolvedEntries(
    resolved: ReadonlyArray<KeyedReferenceSlot>,
    retainedReservedIDs: Set<string>,
    recordNewAsReserved: boolean,
  ): void {
    const committed = stripSlotEntries(resolved);
    this.entries = committed;
    if (recordNewAsReserved) {
      const byID = new Map(this.reserved.map((entry) => [entry.id, entry]));
      for (const entry of committed) {
        if (retainedReservedIDs.has(entry.id)) {
          byID.set(entry.id, entry);
        }
      }
      this.reserved = [...byID.values()];
      return;
    }
    const committedIDs = new Set(committed.map((entry) => entry.id));
    this.reserved = this.reserved.filter((entry) => !committedIDs.has(entry.id));
  }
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

function referenceSlotIdentity(slot: ReferenceSlot): string {
  return JSON.stringify([slot.kind, slot.source_node_id, slot.asset_id]);
}
