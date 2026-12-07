import { describe, expect, test } from "bun:test";
import {
  cloneDraft,
  footerBaseWidth,
  footerDockWidth,
  footerMaxWidth,
  mergeConcurrentDraft,
  mergeConcurrentNodeReferences,
  mergeUndoReferences,
  partitionFooterParameters,
  partitionFooterParametersForViewport,
  referencesDiffer,
} from "@/features/configuration/draftHelpers";
import type { ModelCapabilities, Parameter, ReferenceSlot } from "@/mygo";
import {
  independentReferenceSlot as ir,
  makeDraft,
  makeInputMode,
  makeMediaPreview,
  nodeReferenceSlot as nr,
} from "./helpers/factories";

const opt = (value: string) => [{ value, label: value }];
const param = (key: string, def: string, extra?: Partial<Parameter>): Parameter => ({
  key,
  label: key,
  kind: "select",
  options: [opt(def)[0]!, opt("alternate")[0]!],
  default: def,
  advanced: false,
  dynamic_options: key === "voice_id",
  ...extra,
});
const footerModel = (): ModelCapabilities => ({
  id: "video",
  label: "video",
  provider_id: "minimax",
  provider_name: "MiniMax",
  preset_id: "",
  protocol: "",
  node_kind: "video",
  supports_cancel: false,
  modes: [
    makeInputMode({
      id: "text-to-video",
      label: "text-to-video",
      roles: { reference: ["text", "image", "video", "audio"] },
      parameter_overrides: {
        h2: {
          disabled: false,
          options: [
            { value: "x", label: "选项 X" },
            { value: "y", label: "选项 Y" },
          ],
          default: "y",
        },
        h3: { disabled: false, options: [], default: "z" },
        gone: { disabled: true, options: [], default: "" },
      },
    }),
  ],
  parameters: [
    param("h1", "a", { options: opt("a") }),
    param("h2", "c", { options: opt("c") }),
    param("emotion", "calm", { options: opt("calm"), advanced: true, group: "表达与优化" }),
    param("h3", "d", { options: opt("d") }),
    param("h4", "f", { options: opt("f") }),
    param("format", "mp3", { options: opt("mp3"), advanced: true, group: "输出规格" }),
    param("gone", "x", { options: opt("x") }),
  ],
  constraints: [],
});
const groupKeys = ({ moreGroups }: ReturnType<typeof partitionFooterParameters>) =>
  moreGroups.map((group) => [group.label, group.parameters.map((value) => value.key)] as const);

describe("draftHelpers draft copies & comparisons", () => {
  test("clones mutable draft fields and reference_admission without sharing", () => {
    const media = makeMediaPreview({
      name: "frame.png",
      media_url: "kurobako://media/frame",
      size_bytes: 3,
    });
    const imgKind = {
      accepted: true,
      used: 1,
      has_limit: true,
      limit: 2,
      role_available: true,
      default_role: "last_frame",
    };
    const original = makeDraft({
      revision: 4,
      provider_id: "provider-a",
      provider_name: "provider-a",
      model_id: "model-a",
      params: { duration: "5" },
      param_stash: { "provider-a|model-a": { duration: "10" } },
      references: [nr("source-1", "asset-1", "reference", media)],
      reference_admission: { ready: true, kinds: { image: imgKind } },
    });
    const copy = cloneDraft(original);
    copy.params.duration = "15";
    copy.param_stash["provider-a|model-a"]!.duration = "15";
    copy.references[0]!.role = "first_frame";
    copy.references[0]!.media!.name = "copy.png";
    copy.reference_admission!.ready = false;
    copy.reference_admission!.kinds.image!.accepted = false;
    copy.reference_admission!.kinds.video = {
      accepted: true,
      used: 0,
      has_limit: false,
      limit: 0,
      role_available: true,
    };

    expect(original.params.duration).toBe("5");
    expect(original.param_stash["provider-a|model-a"]!.duration).toBe("10");
    expect(original.references[0]!.role).toBe("reference");
    expect(original.references[0]!.media!.name).toBe("frame.png");
    expect(original.reference_admission!.ready).toBe(true);
    expect(original.reference_admission!.kinds.image).toEqual(imgKind);
    expect(original.reference_admission!.kinds.video).toBeUndefined();
    expect(
      Object.hasOwn(
        cloneDraft({ ...original, reference_admission: undefined }),
        "reference_admission",
      ),
    ).toBe(false);
  });

  test("compares persistent reference fields and ignores node media views", () => {
    const media = makeMediaPreview({
      name: "frame.png",
      media_url: "kurobako://media/frame",
      size_bytes: 3,
    });
    const baseNode = [nr("source-1", "asset-1", "reference", media)];
    const newerMedia = makeMediaPreview({ name: "newer.png", media_url: "kurobako://media/newer" });
    expect(referencesDiffer(baseNode, [{ ...baseNode[0]! }])).toBe(false);
    expect(
      referencesDiffer(baseNode, [{ ...baseNode[0]!, asset_id: "asset-2", media: newerMedia }]),
    ).toBe(false);
    expect(referencesDiffer(baseNode, [{ ...baseNode[0]!, role: "first_frame" }])).toBe(true);
    expect(referencesDiffer(baseNode, [{ ...baseNode[0]!, source_node_id: "source-2" }])).toBe(
      true,
    );

    const ind = [ir("asset-2")];
    expect(referencesDiffer(ind, [{ ...ind[0]!, source_node_id: "ignored" }])).toBe(false);
    expect(referencesDiffer(ind, [{ ...ind[0]!, asset_id: "asset-3" }])).toBe(true);
    expect(referencesDiffer(ind, [{ ...ind[0]!, role: "first_frame" }])).toBe(true);
    expect(referencesDiffer(ind, [...ind, ir("asset-3")])).toBe(true);
  });
});

describe("draftHelpers reference remapping", () => {
  test("restores independent references and duplicate slots while keeping live node wires", () => {
    const prev1: ReferenceSlot[] = [
      nr("source-a", "old-a"),
      ir("independent-old", "first_frame"),
      nr("source-b", "old-b"),
    ];
    const live1: ReferenceSlot[] = [
      nr("source-a", "live-a"),
      ir("independent-live", "first_frame"),
      nr("source-c", "live-c"),
    ];
    const merged1 = mergeUndoReferences(prev1, live1, false);
    expect(merged1).toEqual([live1[0]!, prev1[1]!, live1[2]!]);
    expect(merged1).not.toBe(prev1);
    expect(merged1[1]).not.toBe(prev1[1]);
    expect(mergeUndoReferences(prev1, live1, true)).toEqual(prev1);
    expect(mergeUndoReferences(prev1, live1, true)).not.toBe(prev1);

    const prev2: ReferenceSlot[] = [
      ir("shared", "first_frame"),
      nr("text-1", "text-asset"),
      ir("shared", "last_frame"),
      nr("image-1", "old-image"),
    ];
    const live2: ReferenceSlot[] = [
      nr("image-1", "live-image"),
      nr("text-1", "live-text"),
      ir("shared"),
      ir("shared"),
      nr("text-2", "later-text"),
    ];
    const merged2 = mergeUndoReferences(prev2, live2, false);
    expect(merged2).toEqual([prev2[0], live2[1], prev2[2], live2[0], live2[4]]);
    expect(merged2.map((slot) => slot.role)).toEqual([
      "first_frame",
      "reference",
      "last_frame",
      "reference",
      "reference",
    ]);
    expect(
      merged2.filter((slot) => slot.kind === "independent_asset").map((slot) => slot.asset_id),
    ).toEqual(["shared", "shared"]);
  });
});

describe("draftHelpers footer partitioning", () => {
  const gExpr = ["表达与优化", ["emotion"]] as const;
  const gFmt = ["输出规格", ["format"]] as const;
  const gCom = ["常用参数", ["h1", "h2", "h3", "h4"]] as const;
  test.each([
    [761, ["h1", "h2", "h3", "h4"], [gExpr, gFmt]],
    [760, [], [gCom, gExpr, gFmt]],
  ] as const)("partitions parameters at %ipx", (width, expectedInline, expectedGroups) => {
    const target = footerModel();
    const result = partitionFooterParametersForViewport(target, target.modes[0]!, width);
    expect(result.inlineParams.map((value) => value.key)).toEqual([...expectedInline]);
    expect(groupKeys(result)).toEqual(
      expectedGroups.map(([label, keys]) => [label, [...keys]] as const),
    );
    const h2 = result.inlineParams[1] ?? result.moreGroups[0]?.parameters[1];
    expect(h2?.default).toBe("y");
    expect(h2?.options.map((option) => option.value)).toEqual(["x", "y"]);
    if (width > 760) expect(result.inlineParams[2]?.default).toBe("z");
  });

  test("falls back to common group for ungrouped advanced params and keeps dock widths independent", () => {
    const target = footerModel();
    target.parameters.push(param("temperature", "0.7", { advanced: true }));
    const result = partitionFooterParameters(target, target.modes[0]!, false);
    expect(result.inlineParams.map((value) => value.key)).toEqual(["h1", "h2", "h3", "h4"]);
    expect(groupKeys(result)).toEqual([gExpr, gFmt, ["常用参数", ["temperature"]]]);
  });

  test.each([
    [1280, undefined, footerBaseWidth, 1248],
    [761, undefined, footerBaseWidth, undefined],
    [760, undefined, footerBaseWidth, undefined],
    [640, undefined, 608, undefined],
    [500, undefined, 468, 468],
    [20, 16, 1, 1],
  ] as const)("computes viewport-independent dock widths (%i)", (viewport, margin, dock, max) => {
    expect(footerDockWidth(viewport, margin)).toBe(dock);
    if (max !== undefined) expect(footerMaxWidth(viewport, margin)).toBe(max);
  });
});

describe("mergeConcurrentNodeReferences & mergeConcurrentDraft", () => {
  const [na, nb, nc, nd] = [
    nr("node-a", "asset-a"),
    nr("node-b", "asset-b"),
    nr("node-c", "asset-c"),
    nr("node-d", "asset-d"),
  ];
  test("preserves server wire additions/deletions and independent assets while merging local wires", () => {
    const merged = mergeConcurrentNodeReferences([nb], [na], [na, nc]);
    expect(merged.map((slot) => slot.source_node_id)).toEqual(["node-b", "node-c"]);
    const [serverInd, versionInd] = [ir("original-img"), ir("version-img")];
    expect(
      mergeConcurrentNodeReferences([serverInd, na], [versionInd, na], [versionInd, nd]),
    ).toEqual([serverInd, nd]);
  });

  const concurrentCases: Array<
    [string, boolean, boolean, string, ReferenceSlot[], string, string[]]
  > = [
    ["wires only", false, true, "旧本地提示词", [na, nc], "服务端提示词", ["node-b", "node-c"]],
    ["prompt only", true, false, "并发编辑提示词", [nc], "并发编辑提示词", ["node-b"]],
    ["both", true, true, "本地新提示词", [na, nc], "本地新提示词", ["node-b", "node-c"]],
  ];
  test.each(concurrentCases)(
    "merges concurrent draft (%s)",
    (_l, promptEdited, referencesEdited, livePrompt, liveRefs, expectedPrompt, expectedSources) => {
      const server = makeDraft({ revision: 5, prompt: "服务端提示词", references: [nb] });
      const live = makeDraft({ revision: 1, prompt: livePrompt, references: [...liveRefs] });
      const merged = mergeConcurrentDraft(server, [na], live, { promptEdited, referencesEdited });
      expect(merged.prompt).toBe(expectedPrompt);
      expect(merged.references.map((slot) => slot.source_node_id)).toEqual(expectedSources);
    },
  );
});
