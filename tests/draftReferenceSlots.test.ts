import { describe, expect, test } from "bun:test";
import { DraftReferenceSlotTracker } from "../src/draftReferenceSlots";
import type { NodeDraft, ReferenceSlot } from "../src/mygo";

function makeDraft(references: ReferenceSlot[]): NodeDraft {
  return {
    revision: 1,
    expected_revision: 1,
    provider_id: "minimax",
    provider_name: "MiniMax",
    provider_available: true,
    model_id: "MiniMax-H3",
    model_available: true,
    input_mode: "first-last-frame",
    prompt: "",
    params: {},
    param_stash: {},
    references,
    errors: [],
    warnings: [],
  };
}

function assetSlot(assetID: string, role = "reference"): ReferenceSlot {
  return {
    kind: "independent_asset",
    source_node_id: "",
    asset_id: assetID,
    role,
    media: {
      name: `${assetID}.png`,
      mime_type: "image/png",
      media_url: "",
      size_bytes: 1,
      width: 1,
      height: 1,
      duration_ms: 0,
      fps: 0,
    },
  };
}

function textNodeSlot(sourceNodeID: string): ReferenceSlot {
  return {
    kind: "node_reference",
    source_node_id: sourceNodeID,
    asset_id: "",
    role: "reference",
  };
}

const isTextReference = (slot: ReferenceSlot): boolean => slot.kind === "node_reference";

describe("DraftReferenceSlotTracker", () => {
  test("reorders duplicate asset slots across text references while keeping distinct keys", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [
      assetSlot("shared-img", "first_frame"),
      textNodeSlot("text-1"),
      assetSlot("shared-img", "last_frame"),
    ];
    const resolved = tracker.resolve(initial);
    expect(resolved.map((entry) => entry.id)).toEqual([
      "reference-slot-1",
      "reference-slot-2",
      "reference-slot-3",
    ]);

    const baseDraft = makeDraft(structuredClone(initial));
    const command = {
      kind: "reorder" as const,
      fromID: "reference-slot-3",
      toID: "reference-slot-1",
    };
    expect(tracker.canApply(baseDraft, command, isTextReference)).toBe(true);

    const planned = tracker.planEdit(baseDraft, command, {
      isTextReference,
      sourceTypes: { "text-1": "text" },
    });
    expect(planned).toBeDefined();
    expect(planned!.request).toEqual({
      operation: "reorder_references",
      draft: baseDraft,
      source_types: { "text-1": "text" },
      from_slot_index: 2,
      to_slot_index: 0,
    });
    expect(planned!.nextEntries.map((entry) => entry.id)).toEqual([
      "reference-slot-3",
      "reference-slot-2",
      "reference-slot-1",
    ]);

    const applied = makeDraft([
      assetSlot("shared-img", "first_frame"),
      textNodeSlot("text-1"),
      assetSlot("shared-img", "last_frame"),
    ]);
    tracker.sync(applied, planned!.nextEntries);
    expect(tracker.resolve(applied.references).map((entry) => entry.id)).toEqual([
      "reference-slot-3",
      "reference-slot-2",
      "reference-slot-1",
    ]);
  });

  test("removes one duplicate slot or a text reference while preserving remaining keys", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [
      assetSlot("shared-img", "first_frame"),
      textNodeSlot("text-1"),
      assetSlot("shared-img", "last_frame"),
    ];
    tracker.resolve(initial);

    const removeFirst = tracker.planEdit(
      makeDraft(structuredClone(initial)),
      { kind: "remove_slot", id: "reference-slot-1" },
      { isTextReference, sourceTypes: { "text-1": "text" } },
    );
    expect(removeFirst!.request.operation).toBe("remove_reference");
    expect(removeFirst!.request.slot_index).toBe(0);
    expect(removeFirst!.nextEntries.map((entry) => entry.id)).toEqual([
      "reference-slot-2",
      "reference-slot-3",
    ]);

    const removeText = tracker.planEdit(
      makeDraft(structuredClone(initial)),
      { kind: "remove_text", sourceNodeID: "text-1" },
      { isTextReference, sourceTypes: { "text-1": "text" } },
    );
    expect(removeText!.request.operation).toBe("remove_reference");
    expect(removeText!.request.slot_index).toBe(1);
    expect(removeText!.nextEntries.map((entry) => entry.id)).toEqual([
      "reference-slot-1",
      "reference-slot-3",
    ]);
  });

  test("plans role edits and leaves entries unpolluted when checks fail or targets are missing", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference"), assetSlot("img-b", "reference")];
    tracker.resolve(initial);

    const roleEdit = tracker.planEdit(
      makeDraft(structuredClone(initial)),
      { kind: "set_role", id: "reference-slot-2", role: "first_frame" },
      { isTextReference, sourceTypes: {} },
    );
    expect(roleEdit!.request).toMatchObject({
      operation: "set_reference_role",
      slot_index: 1,
      role: "first_frame",
    });
    expect(roleEdit!.nextEntries.map((entry) => entry.id)).toEqual([
      "reference-slot-1",
      "reference-slot-2",
    ]);

    expect(
      tracker.canApply(
        makeDraft(structuredClone(initial)),
        { kind: "remove_slot", id: "missing" },
        isTextReference,
      ),
    ).toBe(false);
    expect(
      tracker.planEdit(
        makeDraft(structuredClone(initial)),
        { kind: "remove_slot", id: "missing" },
        { isTextReference, sourceTypes: {} },
      ),
    ).toBeUndefined();

    // Uncommitted peek with a new concurrent slot must not rewrite committed entries
    const withExtra = [initial[0]!, initial[1]!, assetSlot("img-c", "reference")];
    expect(
      tracker.canApply(
        makeDraft(withExtra),
        { kind: "remove_slot", id: "missing" },
        isTextReference,
      ),
    ).toBe(false);
    expect(tracker.resolve(initial).map((entry) => entry.id)).toEqual([
      "reference-slot-1",
      "reference-slot-2",
    ]);
  });

  test("avoids key collisions when a concurrently added slot is synced after planEdit", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference")];
    tracker.resolve(initial);

    const withConcurrentSlot = [assetSlot("img-a", "reference"), assetSlot("img-b", "reference")];
    const planned = tracker.planEdit(
      makeDraft(withConcurrentSlot),
      { kind: "set_role", id: "reference-slot-1", role: "first_frame" },
      { isTextReference, sourceTypes: {} },
    );
    expect(planned).toBeDefined();
    expect(planned!.nextEntries.map((entry) => entry.id)).toEqual([
      "reference-slot-1",
      "reference-slot-2",
    ]);

    const applied = makeDraft(structuredClone(withConcurrentSlot));
    tracker.sync(applied, planned!.nextEntries);

    const afterThirdAdded = tracker.resolve([
      ...applied.references,
      assetSlot("img-c", "reference"),
    ]);
    const ids = afterThirdAdded.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids.slice(0, 2)).toEqual(["reference-slot-1", "reference-slot-2"]);
  });

  test("does not consume key sequence counters during canApply inspection", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference")];
    expect(tracker.resolve(initial).map((entry) => entry.id)).toEqual(["reference-slot-1"]);

    const withUnseen = [assetSlot("img-a", "reference"), assetSlot("img-unseen", "reference")];
    expect(
      tracker.canApply(
        makeDraft(withUnseen),
        { kind: "remove_slot", id: "reference-slot-1" },
        isTextReference,
      ),
    ).toBe(true);
    expect(
      tracker.canApply(
        makeDraft(withUnseen),
        { kind: "reorder", fromID: "reference-slot-1", toID: "reference-slot-2" },
        isTextReference,
      ),
    ).toBe(false);

    // canApply 不应推进 next 计数器，首次 resolve 新槽位仍紧邻分配 reference-slot-2
    expect(tracker.resolve(withUnseen).map((entry) => entry.id)).toEqual([
      "reference-slot-1",
      "reference-slot-2",
    ]);
  });

  test("refuses to sync keys onto applied or live drafts whose slot identities diverge despite matching length", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference"), assetSlot("img-b", "reference")];
    tracker.resolve(initial);

    const planned = tracker.planEdit(
      makeDraft(structuredClone(initial)),
      { kind: "set_role", id: "reference-slot-1", role: "first_frame" },
      { isTextReference, sourceTypes: {} },
    );
    expect(planned).toBeDefined();

    // applied 顺序一致而 live 已被并发改写为等长不同身份列表：只绑定 applied，不绑错 live
    const applied = makeDraft(structuredClone(initial));
    const divergedLive = makeDraft([
      assetSlot("img-c", "reference"),
      assetSlot("img-a", "reference"),
    ]);
    tracker.sync(applied, planned!.nextEntries, divergedLive);

    expect(tracker.resolve(applied.references).map((entry) => entry.id)).toEqual([
      "reference-slot-1",
      "reference-slot-2",
    ]);
    const liveResolved = tracker.resolve(divergedLive.references);
    expect(liveResolved[1]!.id).toBe("reference-slot-1");
    expect(liveResolved[0]!.id).toBe("reference-slot-3");

    // applied 本身与 entries 身份不匹配时，sync 直接跳过且不覆盖原 entries
    const trackerTwo = new DraftReferenceSlotTracker();
    trackerTwo.resolve(initial);
    const mismatchedApplied = makeDraft([
      assetSlot("img-b", "reference"),
      assetSlot("img-a", "reference"),
    ]);
    trackerTwo.sync(mismatchedApplied, planned!.nextEntries);
    expect(trackerTwo.resolve(initial).map((entry) => entry.id)).toEqual([
      "reference-slot-1",
      "reference-slot-2",
    ]);
  });
});
