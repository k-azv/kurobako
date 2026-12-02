import { describe, expect, test } from "bun:test";
import { DraftReferenceSlotTracker } from "@/features/configuration/draftReferenceSlots";
import type { NodeDraft, ReferenceSlot } from "@/mygo";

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
    const [keyFirst, keyText, keySecond] = resolved.map((entry) => entry.id);
    expect(new Set([keyFirst, keyText, keySecond]).size).toBe(3);

    const baseDraft = makeDraft(structuredClone(initial));
    const command = {
      kind: "reorder" as const,
      fromID: keySecond!,
      toID: keyFirst!,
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
    expect(planned!.nextEntries.map((entry) => entry.id)).toEqual([keySecond!, keyText!, keyFirst!]);

    const applied = makeDraft([
      assetSlot("shared-img", "first_frame"),
      textNodeSlot("text-1"),
      assetSlot("shared-img", "last_frame"),
    ]);
    tracker.sync(applied, planned!.nextEntries);
    expect(tracker.resolve(applied.references).map((entry) => entry.id)).toEqual([
      keySecond!,
      keyText!,
      keyFirst!,
    ]);
  });

  test("removes one duplicate slot or a text reference while preserving remaining keys", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [
      assetSlot("shared-img", "first_frame"),
      textNodeSlot("text-1"),
      assetSlot("shared-img", "last_frame"),
    ];
    const [keyFirst, keyText, keySecond] = tracker.resolve(initial).map((entry) => entry.id);

    const removeFirst = tracker.planEdit(
      makeDraft(structuredClone(initial)),
      { kind: "remove_slot", id: keyFirst! },
      { isTextReference, sourceTypes: { "text-1": "text" } },
    );
    expect(removeFirst!.request.operation).toBe("remove_reference");
    expect(removeFirst!.request.slot_index).toBe(0);
    expect(removeFirst!.nextEntries.map((entry) => entry.id)).toEqual([keyText!, keySecond!]);

    const removeText = tracker.planEdit(
      makeDraft(structuredClone(initial)),
      { kind: "remove_text", sourceNodeID: "text-1" },
      { isTextReference, sourceTypes: { "text-1": "text" } },
    );
    expect(removeText!.request.operation).toBe("remove_reference");
    expect(removeText!.request.slot_index).toBe(1);
    expect(removeText!.nextEntries.map((entry) => entry.id)).toEqual([keyFirst!, keySecond!]);
  });

  test("plans role edits and leaves entries unpolluted when checks fail or targets are missing", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference"), assetSlot("img-b", "reference")];
    const [keyA, keyB] = tracker.resolve(initial).map((entry) => entry.id);

    const roleEdit = tracker.planEdit(
      makeDraft(structuredClone(initial)),
      { kind: "set_role", id: keyB!, role: "first_frame" },
      { isTextReference, sourceTypes: {} },
    );
    expect(roleEdit!.request).toMatchObject({
      operation: "set_reference_role",
      slot_index: 1,
      role: "first_frame",
    });
    expect(roleEdit!.nextEntries.map((entry) => entry.id)).toEqual([keyA!, keyB!]);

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

    // 含新增未见槽位的预检失败不应污染已提交映射或后续解析键
    const withExtra = [initial[0]!, initial[1]!, assetSlot("img-c", "reference")];
    expect(
      tracker.canApply(
        makeDraft(withExtra),
        { kind: "remove_slot", id: "missing" },
        isTextReference,
      ),
    ).toBe(false);
    expect(
      tracker.planEdit(
        makeDraft(withExtra),
        { kind: "remove_slot", id: "missing" },
        { isTextReference, sourceTypes: {} },
      ),
    ).toBeUndefined();
    expect(tracker.resolve(initial).map((entry) => entry.id)).toEqual([keyA!, keyB!]);
  });
});

describe("DraftReferenceSlotTracker", () => {

  test("avoids key collisions when a concurrently added slot is synced after planEdit", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference")];
    const [keyA] = tracker.resolve(initial).map((entry) => entry.id);

    const withConcurrentSlot = [assetSlot("img-a", "reference"), assetSlot("img-b", "reference")];
    const planned = tracker.planEdit(
      makeDraft(withConcurrentSlot),
      { kind: "set_role", id: keyA!, role: "first_frame" },
      { isTextReference, sourceTypes: {} },
    );
    expect(planned).toBeDefined();
    const [plannedA, plannedB] = planned!.nextEntries.map((entry) => entry.id);
    expect(plannedA).toBe(keyA);
    expect(plannedB).toBeTruthy();
    expect(plannedB).not.toBe(keyA);

    const applied = makeDraft(structuredClone(withConcurrentSlot));
    tracker.sync(applied, planned!.nextEntries);

    const afterThirdAdded = tracker.resolve([
      ...applied.references,
      assetSlot("img-c", "reference"),
    ]);
    const ids = afterThirdAdded.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids.slice(0, 2)).toEqual([keyA!, plannedB!]);
  });

  test("does not consume key sequence counters during canApply inspection", () => {
    const inspected = new DraftReferenceSlotTracker();
    const baseline = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference")];
    const [keyA] = inspected.resolve(initial).map((entry) => entry.id);
    baseline.resolve(initial);

    const withUnseen = [assetSlot("img-a", "reference"), assetSlot("img-unseen", "reference")];
    expect(
      inspected.canApply(
        makeDraft(withUnseen),
        { kind: "remove_slot", id: keyA! },
        isTextReference,
      ),
    ).toBe(true);
    expect(
      inspected.canApply(
        makeDraft(withUnseen),
        { kind: "reorder", fromID: keyA!, toID: "unseen-placeholder" },
        isTextReference,
      ),
    ).toBe(false);

    // canApply 不应消耗键序列号，预检后的首次 resolve 应与基线分配完全一致的键
    expect(inspected.resolve(withUnseen).map((entry) => entry.id)).toEqual(
      baseline.resolve(withUnseen).map((entry) => entry.id),
    );
  });

  test("keeps a newly added unrendered slot key stable when rendered during an in-flight planEdit", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference")];
    const [keyA] = tracker.resolve(initial).map((entry) => entry.id);

    // 推演基于刚加入草稿但尚未触发 React 渲染的新槽位 img-b
    const baseWithUnrendered = makeDraft([
      assetSlot("img-a", "reference"),
      assetSlot("img-b", "reference"),
    ]);
    const planned = tracker.planEdit(
      baseWithUnrendered,
      { kind: "set_role", id: keyA!, role: "first_frame" },
      { isTextReference, sourceTypes: {} },
    );
    expect(planned).toBeDefined();

    // 异步推演在途时 React 首次渲染 [img-a, img-b]
    const liveDuringFlight = makeDraft([
      assetSlot("img-a", "reference"),
      assetSlot("img-b", "reference"),
    ]);
    const renderedKeyB = tracker.resolve(liveDuringFlight.references)[1]!.id;

    // 推演完成并调用 sync 后，img-b 在同步草稿与后续渲染中均应沿用同一个键
    const applied = makeDraft([
      assetSlot("img-a", "first_frame"),
      assetSlot("img-b", "reference"),
    ]);
    tracker.sync(applied, planned!.nextEntries, liveDuringFlight);
    expect(tracker.resolve(applied.references)[1]!.id).toBe(renderedKeyB);
    expect(planned!.nextEntries[1]!.id).toBe(renderedKeyB);
  });

  test("keeps an unrendered slot key stable even when the dock re-renders an older draft before rendering a cloned new draft", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference")];
    const [keyA] = tracker.resolve(initial).map((entry) => entry.id);

    // 新槽位 img-b 刚加入有效草稿尚未触发 React 渲染即发起槽位编辑推演
    const baseWithUnrendered = makeDraft([
      assetSlot("img-a", "reference"),
      assetSlot("img-b", "reference"),
    ]);
    const planned = tracker.planEdit(
      baseWithUnrendered,
      { kind: "set_role", id: keyA!, role: "first_frame" },
      { isTextReference, sourceTypes: {} },
    );
    expect(planned).toBeDefined();

    // 推演在途时先用旧草稿（仅 img-a）重新渲染，随后才用独立克隆的新草稿渲染 [img-a, img-b]
    expect(tracker.resolve([assetSlot("img-a", "reference")]).map((entry) => entry.id)).toEqual([
      keyA!,
    ]);
    const clonedNewLive = makeDraft([
      assetSlot("img-a", "reference"),
      assetSlot("img-b", "reference"),
    ]);
    const renderedKeyB = tracker.resolve(clonedNewLive.references)[1]!.id;

    // 推演完成 sync 后，img-b 键必须与首次渲染的 renderedKeyB 一致，避免重新挂载
    const applied = makeDraft([
      assetSlot("img-a", "first_frame"),
      assetSlot("img-b", "reference"),
    ]);
    tracker.sync(applied, planned!.nextEntries, clonedNewLive);
    expect(planned!.nextEntries[1]!.id).toBe(renderedKeyB);
    expect(tracker.resolve(applied.references)[1]!.id).toBe(renderedKeyB);
  });
});

describe("DraftReferenceSlotTracker", () => {

  test("keeps duplicate slot keys stable across new, old, and cloned-new renders during an in-flight planEdit", () => {
    const tracker = new DraftReferenceSlotTracker();
    const [initialKey] = tracker.resolve([assetSlot("shared-img")]).map((entry) => entry.id);

    const planned = tracker.planEdit(
      makeDraft([assetSlot("shared-img", "first_frame"), assetSlot("shared-img", "last_frame")]),
      { kind: "set_role", id: initialKey!, role: "first_frame" },
      { isTextReference, sourceTypes: {} },
    );
    expect(planned).toBeDefined();

    // 推演在途期间依次渲染：首次新草稿 -> 旧草稿 -> 独立克隆的新草稿
    const firstNewKeys = tracker
      .resolve([assetSlot("shared-img"), assetSlot("shared-img")])
      .map((entry) => entry.id);
    expect(new Set(firstNewKeys).size).toBe(2);

    expect(tracker.resolve([assetSlot("shared-img")]).map((entry) => entry.id)).toEqual([
      firstNewKeys[0]!,
    ]);

    const clonedNewLive = makeDraft([assetSlot("shared-img"), assetSlot("shared-img")]);
    const clonedNewKeys = tracker.resolve(clonedNewLive.references).map((entry) => entry.id);
    expect(clonedNewKeys).toEqual(firstNewKeys);

    const applied = makeDraft([
      assetSlot("shared-img", "first_frame"),
      assetSlot("shared-img", "last_frame"),
    ]);
    tracker.sync(applied, planned!.nextEntries, clonedNewLive);
    expect(planned!.nextEntries.map((entry) => entry.id)).toEqual(firstNewKeys);
    expect(tracker.resolve(applied.references).map((entry) => entry.id)).toEqual(firstNewKeys);
  });

  test("preserves duplicate slot order when an intermediate render shows only the second duplicate slot", () => {
    const tracker = new DraftReferenceSlotTracker();
    const first = assetSlot("shared-img", "first_frame");
    const second = assetSlot("shared-img", "last_frame");
    const [key1, key2] = tracker.resolve([first, second]).map((entry) => entry.id);

    const planned = tracker.planEdit(
      makeDraft([assetSlot("shared-img"), assetSlot("shared-img")]),
      { kind: "set_role", id: key1!, role: "first_frame" },
      { isTextReference, sourceTypes: {} },
    );
    expect(planned).toBeDefined();

    // 推演在途：先渲染两槽 -> 再渲染仅保留第二个槽位的旧草稿 -> 再渲染两槽独立克隆
    expect(
      tracker
        .resolve([assetSlot("shared-img"), assetSlot("shared-img")])
        .map((entry) => entry.id),
    ).toEqual([key1!, key2!]);
    expect(tracker.resolve([second]).map((entry) => entry.id)).toEqual([key2!]);

    const clonedTwo = makeDraft([assetSlot("shared-img"), assetSlot("shared-img")]);
    expect(tracker.resolve(clonedTwo.references).map((entry) => entry.id)).toEqual([
      key1!,
      key2!,
    ]);

    const removeSecond = tracker.planEdit(
      clonedTwo,
      { kind: "remove_slot", id: key2! },
      { isTextReference, sourceTypes: {} },
    );
    expect(removeSecond?.request.slot_index).toBe(1);
  });

  test("refuses to sync keys onto applied or live drafts whose slot identities diverge despite matching length", () => {
    const tracker = new DraftReferenceSlotTracker();
    const initial = [assetSlot("img-a", "reference"), assetSlot("img-b", "reference")];
    const [keyA, keyB] = tracker.resolve(initial).map((entry) => entry.id);

    const planned = tracker.planEdit(
      makeDraft(structuredClone(initial)),
      { kind: "set_role", id: keyA!, role: "first_frame" },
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

    expect(tracker.resolve(applied.references).map((entry) => entry.id)).toEqual([keyA!, keyB!]);
    const liveResolved = tracker.resolve(divergedLive.references);
    expect(liveResolved[1]!.id).toBe(keyA);
    expect(liveResolved[0]!.id).not.toBe(keyA);
    expect(liveResolved[0]!.id).not.toBe(keyB);

    // applied 本身与 entries 身份不匹配时，sync 直接跳过且不覆盖原 entries
    const trackerTwo = new DraftReferenceSlotTracker();
    const [twoA, twoB] = trackerTwo.resolve(initial).map((entry) => entry.id);
    const mismatchedApplied = makeDraft([
      assetSlot("img-b", "reference"),
      assetSlot("img-a", "reference"),
    ]);
    trackerTwo.sync(mismatchedApplied, planned!.nextEntries);
    expect(trackerTwo.resolve(initial).map((entry) => entry.id)).toEqual([twoA!, twoB!]);
  });
});
