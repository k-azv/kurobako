import { describe, expect, test } from "bun:test";
import {
  createDraftReferenceSlotTracker,
  type DraftReferenceSlotTracker,
  type ReferenceSlotEditCommand,
} from "@/features/configuration/configurationReferences";
import type { ReferenceSlot } from "@/mygo";
import {
  independentReferenceSlot,
  makeDraft,
  makeMediaPreview,
  nodeReferenceSlot,
} from "./helpers/factories";

const sd = (references: ReferenceSlot[]) =>
  makeDraft({
    provider_id: "minimax",
    provider_name: "MiniMax",
    model_id: "MiniMax-H3",
    input_mode: "first-last-frame",
    references,
  });
const sl = (assetID: string, role = "reference") =>
  independentReferenceSlot(assetID, role, makeMediaPreview({ name: `${assetID}.png` }));
const isText = (slot: ReferenceSlot) => slot.kind === "node_reference";
const idsOf = (entries: ReadonlyArray<{ id: string }>) => entries.map((entry) => entry.id);
const plan = (
  tracker: DraftReferenceSlotTracker,
  refs: ReferenceSlot[],
  cmd: ReferenceSlotEditCommand,
  sourceTypes: Record<string, string> = {},
) => tracker.planEdit(sd(structuredClone(refs)), cmd, { isTextReference: isText, sourceTypes });
const expectIDs = (entries: ReadonlyArray<{ id: string }>, expected: string[]) =>
  expect(idsOf(entries)).toEqual(expected);

describe("DraftReferenceSlotTracker", () => {
  test("reorders and removes duplicate asset slots across text references while preserving remaining keys", () => {
    const tracker = createDraftReferenceSlotTracker();
    const initial = [
      sl("shared-img", "first_frame"),
      nodeReferenceSlot("text-1"),
      sl("shared-img", "last_frame"),
    ];
    const [k1, kText, k2] = idsOf(tracker.resolve(initial));
    expect(new Set([k1, kText, k2]).size).toBe(3);

    const base = sd(structuredClone(initial));
    const cmd = { kind: "reorder" as const, fromID: k2!, toID: k1! };
    expect(tracker.canApply(base, cmd, isText)).toBe(true);
    const planned = tracker.planEdit(base, cmd, {
      isTextReference: isText,
      sourceTypes: { "text-1": "text" },
    })!;
    expect(planned.request).toEqual({
      operation: "reorder_references",
      draft: base,
      source_types: { "text-1": "text" },
      from_slot_index: 2,
      to_slot_index: 0,
    });
    expectIDs(planned.nextEntries, [k2!, kText!, k1!]);

    const applied = sd([
      sl("shared-img", "first_frame"),
      nodeReferenceSlot("text-1"),
      sl("shared-img", "last_frame"),
    ]);
    tracker.sync(applied, planned.nextEntries);
    expectIDs(tracker.resolve(applied.references), [k2!, kText!, k1!]);

    const t2 = createDraftReferenceSlotTracker();
    const [r1, rText, r2] = idsOf(t2.resolve(initial));
    const rmFirst = plan(t2, initial, { kind: "remove_slot", id: r1! }, { "text-1": "text" })!;
    expect(rmFirst.request).toMatchObject({ operation: "remove_reference", slot_index: 0 });
    expectIDs(rmFirst.nextEntries, [rText!, r2!]);

    const rmText = plan(
      t2,
      initial,
      { kind: "remove_text", sourceNodeID: "text-1" },
      { "text-1": "text" },
    )!;
    expect(rmText.request).toMatchObject({ operation: "remove_reference", slot_index: 1 });
    expectIDs(rmText.nextEntries, [r1!, r2!]);
  });

  test("plans role edits, skips missing targets without polluting entries, and avoids collisions on concurrent adds", () => {
    const tracker = createDraftReferenceSlotTracker();
    const initial = [sl("img-a"), sl("img-b")];
    const [kA, kB] = idsOf(tracker.resolve(initial));
    const roleEdit = plan(tracker, initial, { kind: "set_role", id: kB!, role: "first_frame" })!;
    expect(roleEdit.request).toMatchObject({
      operation: "set_reference_role",
      slot_index: 1,
      role: "first_frame",
    });
    expectIDs(roleEdit.nextEntries, [kA!, kB!]);

    for (const refs of [initial, [...initial, sl("img-c")]]) {
      expect(
        tracker.canApply(sd(structuredClone(refs)), { kind: "remove_slot", id: "missing" }, isText),
      ).toBe(false);
      expect(plan(tracker, refs, { kind: "remove_slot", id: "missing" })).toBeUndefined();
    }
    expectIDs(tracker.resolve(initial), [kA!, kB!]);

    const tConc = createDraftReferenceSlotTracker();
    const [cA] = idsOf(tConc.resolve([sl("img-a")]));
    const withConc = [sl("img-a"), sl("img-b")];
    const planned = plan(tConc, withConc, { kind: "set_role", id: cA!, role: "first_frame" })!;
    const [pA, pB] = idsOf(planned.nextEntries);
    expect([pA === cA, Boolean(pB), pB !== cA]).toEqual([true, true, true]);
    const applied = sd(structuredClone(withConc));
    tConc.sync(applied, planned.nextEntries);
    const ids = idsOf(tConc.resolve([...applied.references, sl("img-c")]));
    expect(new Set(ids).size).toBe(3);
    expect(ids.slice(0, 2)).toEqual([cA!, pB!]);
  });

  test("does not consume key sequence counters during canApply inspection", () => {
    const inspected = createDraftReferenceSlotTracker();
    const baseline = createDraftReferenceSlotTracker();
    const initial = [sl("img-a")];
    const [kA] = idsOf(inspected.resolve(initial));
    baseline.resolve(initial);
    const withUnseen = [sl("img-a"), sl("img-unseen")];
    expect(inspected.canApply(sd(withUnseen), { kind: "remove_slot", id: kA! }, isText)).toBe(true);
    expect(
      inspected.canApply(sd(withUnseen), { kind: "reorder", fromID: kA!, toID: "unseen" }, isText),
    ).toBe(false);
    expectIDs(inspected.resolve(withUnseen), idsOf(baseline.resolve(withUnseen)));
  });

  test.each([false, true])(
    "keeps unrendered slot key stable during in-flight planEdit (reRenderOlderFirst=%p)",
    (olderFirst) => {
      const tracker = createDraftReferenceSlotTracker();
      const [kA] = idsOf(tracker.resolve([sl("img-a")]));
      const planned = plan(tracker, [sl("img-a"), sl("img-b")], {
        kind: "set_role",
        id: kA!,
        role: "first_frame",
      })!;
      if (olderFirst) expectIDs(tracker.resolve([sl("img-a")]), [kA!]);
      const liveDuringFlight = sd([sl("img-a"), sl("img-b")]);
      const renderedKeyB = tracker.resolve(liveDuringFlight.references)[1]!.id;
      const applied = sd([sl("img-a", "first_frame"), sl("img-b")]);
      tracker.sync(applied, planned.nextEntries, liveDuringFlight);
      expect([planned.nextEntries[1]!.id, tracker.resolve(applied.references)[1]!.id]).toEqual([
        renderedKeyB,
        renderedKeyB,
      ]);
    },
  );

  test("keeps duplicate slot keys and order stable across intermediate renders and refuses mismatched sync", () => {
    const t1 = createDraftReferenceSlotTracker();
    const [initKey] = idsOf(t1.resolve([sl("shared-img")]));
    const planned1 = plan(t1, [sl("shared-img", "first_frame"), sl("shared-img", "last_frame")], {
      kind: "set_role",
      id: initKey!,
      role: "first_frame",
    })!;
    const firstNewKeys = idsOf(t1.resolve([sl("shared-img"), sl("shared-img")]));
    expect(new Set(firstNewKeys).size).toBe(2);
    expectIDs(t1.resolve([sl("shared-img")]), [firstNewKeys[0]!]);
    const clonedNewLive = sd([sl("shared-img"), sl("shared-img")]);
    expectIDs(t1.resolve(clonedNewLive.references), firstNewKeys);
    const applied1 = sd([sl("shared-img", "first_frame"), sl("shared-img", "last_frame")]);
    t1.sync(applied1, planned1.nextEntries, clonedNewLive);
    expectIDs(planned1.nextEntries, firstNewKeys);
    expectIDs(t1.resolve(applied1.references), firstNewKeys);

    // 验证中间渲染仅保留第二个重复槽位时顺序不漂移
    const t2 = createDraftReferenceSlotTracker();
    const first = sl("shared-img", "first_frame");
    const second = sl("shared-img", "last_frame");
    const [k1, k2] = idsOf(t2.resolve([first, second]));
    plan(t2, [sl("shared-img"), sl("shared-img")], {
      kind: "set_role",
      id: k1!,
      role: "first_frame",
    });
    expectIDs(t2.resolve([sl("shared-img"), sl("shared-img")]), [k1!, k2!]);
    expectIDs(t2.resolve([second]), [k2!]);
    const clonedTwo = sd([sl("shared-img"), sl("shared-img")]);
    expectIDs(t2.resolve(clonedTwo.references), [k1!, k2!]);
    expect(
      plan(t2, clonedTwo.references, { kind: "remove_slot", id: k2! })?.request.slot_index,
    ).toBe(1);

    // 长度一致但身份不一致时拒绝同步到 live 或 applied
    const t3 = createDraftReferenceSlotTracker();
    const initial = [sl("img-a"), sl("img-b")];
    const [kA, kB] = idsOf(t3.resolve(initial));
    const planned3 = plan(t3, initial, { kind: "set_role", id: kA!, role: "first_frame" })!;
    const applied3 = sd(structuredClone(initial));
    const divergedLive = sd([sl("img-c"), sl("img-a")]);
    t3.sync(applied3, planned3.nextEntries, divergedLive);
    expectIDs(t3.resolve(applied3.references), [kA!, kB!]);
    const liveResolved = t3.resolve(divergedLive.references);
    expect(liveResolved[1]!.id).toBe(kA);
    expect([liveResolved[0]!.id === kA, liveResolved[0]!.id === kB]).toEqual([false, false]);

    const t4 = createDraftReferenceSlotTracker();
    const [t4A, t4B] = idsOf(t4.resolve(initial));
    t4.sync(sd([sl("img-b"), sl("img-a")]), planned3.nextEntries);
    expectIDs(t4.resolve(initial), [t4A!, t4B!]);
  });

  test("keeps linked node_reference identity stable when upstream switches asset_id", () => {
    const tracker = createDraftReferenceSlotTracker();
    const v1 = [nodeReferenceSlot("upstream-1", "asset-v1", "first_frame"), sl("img-extra")];
    const [kLinked, kExtra] = idsOf(tracker.resolve(v1));

    const v2 = [nodeReferenceSlot("upstream-1", "asset-v2", "first_frame"), sl("img-extra")];
    expect(idsOf(tracker.resolve(v2))).toEqual([kLinked!, kExtra!]);

    const isMediaRef = (slot: ReferenceSlot) =>
      slot.kind === "node_reference" && slot.source_node_id.startsWith("text-");
    const planMedia = (cmd: ReferenceSlotEditCommand) =>
      tracker.planEdit(sd(structuredClone(v2)), cmd, {
        isTextReference: isMediaRef,
        sourceTypes: { "upstream-1": "image" },
      })!;

    const roleEdit = planMedia({ kind: "set_role", id: kLinked!, role: "last_frame" });
    expect(roleEdit.request).toMatchObject({
      operation: "set_reference_role",
      slot_index: 0,
      role: "last_frame",
    });
    expectIDs(roleEdit.nextEntries, [kLinked!, kExtra!]);

    const reorderEdit = planMedia({
      kind: "reorder",
      fromID: kExtra!,
      toID: kLinked!,
    });
    expect(reorderEdit.request).toMatchObject({
      operation: "reorder_references",
      from_slot_index: 1,
      to_slot_index: 0,
    });
    expectIDs(reorderEdit.nextEntries, [kExtra!, kLinked!]);

    const removeEdit = planMedia({ kind: "remove_slot", id: kLinked! });
    expect(removeEdit.request).toMatchObject({
      operation: "remove_reference",
      slot_index: 0,
    });
    expectIDs(removeEdit.nextEntries, [kExtra!]);
  });
});
