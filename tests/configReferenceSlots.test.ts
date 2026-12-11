import { describe, expect, test } from "bun:test";
import {
  applyOptimisticReorders,
  keyReferenceSlots,
  planReferenceSlotEdit,
} from "@/features/configuration/referenceSlotOrdering";
import type { ReferenceSlot } from "@/mygo";
import { independentReferenceSlot, makeConfig, makeMediaPreview, nodeReferenceSlot } from "./helpers/factories";

const sd = (references: ReferenceSlot[]) =>
  makeConfig({
    provider_id: "minimax",
    provider_name: "MiniMax",
    model_id: "MiniMax-H3",
    input_mode: "first-last-frame",
    references,
  });
const sl = (
  id: string,
  assetID: string,
  role = "reference",
  media = makeMediaPreview({ name: `${assetID}.png` }),
): ReferenceSlot => ({ ...independentReferenceSlot(assetID, role, media), id });
const wire = (id: string, sourceNodeID: string, role = "reference"): ReferenceSlot => ({
  ...nodeReferenceSlot(sourceNodeID, "", role),
  id,
});
const isText = (slot: ReferenceSlot) => slot.kind === "node_reference";
const context = (sourceTypes: Record<string, string> = {}) => ({
  isTextReference: isText,
  sourceTypes,
});

describe("planReferenceSlotEdit", () => {
  test("resolves reorder, role, removal, and text removal by persistent slot id", () => {
    const refs = [
      sl("slot-shared-a", "shared-img", "first_frame"),
      wire("slot-text", "text-1"),
      sl("slot-shared-b", "shared-img", "last_frame"),
    ];
    const base = sd(structuredClone(refs));

    expect(
      planReferenceSlotEdit(
        base,
        { kind: "reorder", fromID: "slot-shared-b", toID: "slot-shared-a" },
        context({ "text-1": "text" }),
      ),
    ).toEqual({
      operation: "reorder_references",
      config: base,
      source_types: { "text-1": "text" },
      from_slot_index: 2,
      to_slot_index: 0,
    });

    expect(
      planReferenceSlotEdit(
        base,
        { kind: "set_role", id: "slot-shared-b", role: "reference" },
        context(),
      ),
    ).toMatchObject({
      operation: "set_reference_role",
      slot_index: 2,
      role: "reference",
    });

    expect(
      planReferenceSlotEdit(base, { kind: "remove_slot", id: "slot-shared-a" }, context()),
    ).toMatchObject({
      operation: "remove_reference",
      slot_index: 0,
    });

    expect(
      planReferenceSlotEdit(base, { kind: "remove_text", sourceNodeID: "text-1" }, context()),
    ).toMatchObject({
      operation: "remove_reference",
      slot_index: 1,
    });
  });

  test("refuses unknown ids without falling back to asset or position guessing", () => {
    const refs = [sl("slot-a", "shared-img"), sl("slot-b", "shared-img"), wire("slot-wire", "up")];
    const base = sd(structuredClone(refs));

    expect(
      planReferenceSlotEdit(base, { kind: "remove_slot", id: "missing" }, context()),
    ).toBeUndefined();
    expect(
      planReferenceSlotEdit(base, { kind: "set_role", id: "", role: "first_frame" }, context()),
    ).toBeUndefined();
    expect(
      planReferenceSlotEdit(base, { kind: "remove_text", sourceNodeID: "missing" }, context()),
    ).toBeUndefined();
    expect(
      planReferenceSlotEdit(
        base,
        { kind: "reorder", fromID: "slot-a", toID: "slot-wire" },
        context(),
      ),
    ).toBeUndefined();
  });

  test("resolves indices against the latest config after a concurrent reorder", () => {
    const latest = sd([
      sl("slot-b", "img-b"),
      sl("slot-a", "img-a"),
      wire("slot-text", "text-1"),
    ]);
    expect(
      planReferenceSlotEdit(
        latest,
        { kind: "set_role", id: "slot-a", role: "first_frame" },
        context(),
      ),
    ).toMatchObject({ slot_index: 1, role: "first_frame" });
    expect(
      planReferenceSlotEdit(
        latest,
        { kind: "reorder", fromID: "slot-b", toID: "slot-a" },
        context(),
      ),
    ).toMatchObject({ from_slot_index: 0, to_slot_index: 1 });
  });

  test("keys duplicate asset slots by distinct persistent ids", () => {
    const entries = keyReferenceSlots([
      sl("slot-1", "shared-img"),
      sl("slot-2", "shared-img"),
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(["slot-1", "slot-2"]);
    expect(entries.map((entry) => entry.index)).toEqual([0, 1]);
  });
});

describe("applyOptimisticReorders", () => {
  const slotKind = (slot: ReferenceSlot): string => {
    if (slot.kind === "node_reference" && slot.source_node_id.startsWith("text-")) return "text";
    const mime = slot.media?.mime_type ?? "";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
    return "image";
  };

  test("returns the exact reference when pendingReorders is empty or all items are no-ops", () => {
    const keyed = keyReferenceSlots([
      sl("slot-a", "img-a", "first_frame"),
      sl("slot-b", "img-b", "last_frame"),
    ]);

    expect(
      applyOptimisticReorders(keyed, [], {
        isTextReference: isText,
        slotKind,
        orderedImageMode: true,
      }),
    ).toBe(keyed);

    expect(
      applyOptimisticReorders(
        keyed,
        [
          { seq: 1, fromID: "slot-a", toID: "slot-a" },
          { seq: 2, fromID: "missing-id", toID: "slot-b" },
          { seq: 3, fromID: "slot-a", toID: "missing-id" },
        ],
        {
          isTextReference: isText,
          slotKind,
          orderedImageMode: true,
        },
      ),
    ).toBe(keyed);
  });

  test("replays cross-text reorders, consecutive steps, and duplicate assets while skipping invalid steps", () => {
    const initial = [
      sl("slot-img-1", "shared-img"),
      wire("slot-text", "text-1"),
      sl("slot-img-2", "shared-img"),
      {
        ...independentReferenceSlot(
          "vid-1",
          "reference",
          makeMediaPreview({ name: "vid.mp4", mime_type: "video/mp4" }),
        ),
        id: "slot-vid",
      },
    ];
    const keyed = keyReferenceSlots(initial);

    const projected = applyOptimisticReorders(
      keyed,
      [
        { seq: 1, fromID: "missing", toID: "slot-vid" },
        { seq: 2, fromID: "slot-img-1", toID: "slot-vid" },
        { seq: 3, fromID: "slot-vid", toID: "slot-img-1" },
      ],
      {
        isTextReference: isText,
        slotKind,
        orderedImageMode: false,
      },
    );

    expect(projected.map((entry) => entry.id)).toEqual([
      "slot-img-2",
      "slot-text",
      "slot-img-1",
      "slot-vid",
    ]);
    expect(projected.map((entry) => entry.index)).toEqual([0, 1, 2, 3]);
    expect(projected[1]!.slot).toBe(initial[1]!);
    expect(keyed.map((entry) => entry.id)).toEqual([
      "slot-img-1",
      "slot-text",
      "slot-img-2",
      "slot-vid",
    ]);
  });

  test("maps server authoritative image role sequence on orderedImageMode without mutating server slots", () => {
    const flfInitial = [sl("slot-1", "img-1", "first_frame"), sl("slot-2", "img-2", "last_frame")];
    const flfKeyed = keyReferenceSlots(flfInitial);

    const swapped = applyOptimisticReorders(
      flfKeyed,
      [{ seq: 1, fromID: "slot-1", toID: "slot-2" }],
      {
        isTextReference: isText,
        slotKind,
        orderedImageMode: true,
      },
    );
    expect(swapped.map((entry) => [entry.slot.asset_id, entry.slot.role])).toEqual([
      ["img-2", "first_frame"],
      ["img-1", "last_frame"],
    ]);
    // 权威输入槽位保持不变
    expect(flfInitial.map((slot) => slot.role)).toEqual(["first_frame", "last_frame"]);

    const multiInitial = [
      wire("slot-text", "text-1"),
      sl("slot-a", "img-a", "first_frame"),
      {
        ...independentReferenceSlot(
          "aud-1",
          "audio_ref",
          makeMediaPreview({ name: "bgm.wav", mime_type: "audio/wav" }),
        ),
        id: "slot-aud",
      },
      sl("slot-b", "img-b", "last_frame"),
      sl("slot-c", "img-c", "Alpha"),
      sl("slot-d", "img-d", "reference"),
    ];
    const multiKeyed = keyReferenceSlots(multiInitial);

    const multiProjected = applyOptimisticReorders(
      multiKeyed,
      [{ seq: 1, fromID: "slot-d", toID: "slot-a" }],
      {
        isTextReference: isText,
        slotKind,
        orderedImageMode: true,
      },
    );
    expect(
      multiProjected.map((entry) => [
        entry.slot.asset_id || entry.slot.source_node_id,
        entry.slot.role,
      ]),
    ).toEqual([
      ["text-1", "reference"],
      ["img-d", "first_frame"],
      ["img-a", "last_frame"],
      ["aud-1", "audio_ref"],
      ["img-b", "Alpha"],
      ["img-c", "reference"],
    ]);

    // orderedImageMode 为 false 时保留各自原有角色而不按位置重映射
    const preserved = applyOptimisticReorders(
      flfKeyed,
      [{ seq: 1, fromID: "slot-1", toID: "slot-2" }],
      {
        isTextReference: isText,
        slotKind,
        orderedImageMode: false,
      },
    );
    expect(preserved.map((entry) => [entry.slot.asset_id, entry.slot.role])).toEqual([
      ["img-2", "last_frame"],
      ["img-1", "first_frame"],
    ]);
  });
});
