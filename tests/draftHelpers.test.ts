import { describe, expect, test } from "bun:test";
import {
  cloneDraft,
  footerDesiredWidth,
  footerMaxWidth,
  mergeConcurrentDraft,
  mergeConcurrentNodeReferences,
  mergeUndoReferences,
  partitionFooterParameters,
  partitionFooterParametersForViewport,
  referencesDiffer,
} from "@/features/configuration/draftHelpers";
import type {
  InputMode,
  ModelCapabilities,
  NodeDraft,
  Parameter,
  ReferenceSlot,
} from "@/mygo";

function parameter(
  key: string,
  defaultValue: string,
  options = [
    { value: defaultValue, label: defaultValue },
    { value: "alternate", label: "alternate" },
  ],
): Parameter {
  return {
    key,
    label: key,
    kind: "select",
    options,
    default: defaultValue,
    advanced: false,
    dynamic_options: key === "voice_id",
  };
}

function mode(id: string, overrides: InputMode["parameter_overrides"] = {}): InputMode {
  return {
    id,
    label: id,
    roles: { reference: ["text", "image", "video", "audio"] },
    role_rules: {},
    limits: {},
    parameter_overrides: overrides,
  };
}

function model(
  providerID: string,
  providerName: string,
  id: string,
  parameters: Parameter[],
  modes: InputMode[] = [mode("generate")],
): ModelCapabilities {
  return {
    id,
    label: id,
    provider_id: providerID,
    provider_name: providerName,
    preset_id: "",
    protocol: "",
    node_kind: "video",
    supports_cancel: false,
    modes,
    parameters,
    constraints: [],
  };
}

function draft(
  providerID: string,
  modelID: string,
  params: Record<string, string>,
  inputMode = "generate",
): NodeDraft {
  const references: ReferenceSlot[] = [
    {
      kind: "node_reference",
      source_node_id: "source-1",
      asset_id: "asset-1",
      role: "reference",
    },
  ];
  return {
    revision: 4,
    expected_revision: 4,
    provider_id: providerID,
    provider_name: providerID,
    provider_available: true,
    model_id: modelID,
    model_available: true,
    input_mode: inputMode,
    prompt: "保留提示词",
    params,
    param_stash: {},
    references,
    errors: [],
    warnings: [],
  };
}

function nodeReference(sourceNodeID: string, assetID: string): ReferenceSlot {
  return {
    kind: "node_reference",
    source_node_id: sourceNodeID,
    asset_id: assetID,
    role: "reference",
  };
}

function independentReference(assetID: string, role = "reference"): ReferenceSlot {
  return {
    kind: "independent_asset",
    source_node_id: "",
    asset_id: assetID,
    role,
  };
}

describe("draftHelpers draft copies", () => {
  test("clones mutable draft fields without sharing nested values", () => {
    const original = draft("provider-a", "model-a", {
      duration: "5",
    });
    original.param_stash["provider-a|model-a"] = {
      duration: "10",
    };
    original.references[0]!.media = {
      duration_ms: 0,
      fps: 0,
      name: "frame.png",
      mime_type: "image/png",
      media_url: "kurobako://media/frame",
      size_bytes: 3,
      width: 1,
      height: 1,
      has_metadata: true,
    };

    const copy = cloneDraft(original);
    copy.params.duration = "15";
    copy.param_stash["provider-a|model-a"]!.duration = "15";
    copy.references[0]!.role = "first_frame";
    copy.references[0]!.media!.name = "copy.png";

    expect(original.params.duration).toBe("5");
    expect(original.param_stash["provider-a|model-a"]!.duration).toBe("10");
    expect(original.references[0]!.role).toBe("reference");
    expect(original.references[0]!.media!.name).toBe("frame.png");
  });

  test("clones reference admission and omits an undefined admission", () => {
    const original = draft("provider-a", "model-a", {});
    original.reference_admission = {
      ready: true,
      kinds: {
        image: {
          accepted: true,
          used: 1,
          has_limit: true,
          limit: 2,
          role_available: true,
          default_role: "last_frame",
        },
      },
    };

    const copy = cloneDraft(original);
    expect(copy.reference_admission).not.toBe(original.reference_admission);
    copy.reference_admission!.ready = false;
    copy.reference_admission!.kinds.image!.accepted = false;
    copy.reference_admission!.kinds.video = {
      accepted: true,
      used: 0,
      has_limit: false,
      limit: 0,
      role_available: true,
    };

    expect(original.reference_admission.ready).toBe(true);
    expect(original.reference_admission.kinds.image).toEqual({
      accepted: true,
      used: 1,
      has_limit: true,
      limit: 2,
      role_available: true,
      default_role: "last_frame",
    });
    expect(original.reference_admission.kinds.video).toBeUndefined();

    const withoutAdmission = cloneDraft({ ...original, reference_admission: undefined });
    expect(Object.hasOwn(withoutAdmission, "reference_admission")).toBe(false);
  });

  test("compares persistent reference fields and ignores node media views", () => {
    const references: ReferenceSlot[] = [
      {
        kind: "node_reference",
        source_node_id: "source-1",
        asset_id: "asset-1",
        role: "reference",
        media: {
          duration_ms: 0,
          fps: 0,
          name: "frame.png",
          mime_type: "image/png",
          media_url: "kurobako://media/frame",
          size_bytes: 3,
          width: 1,
          height: 1,
          has_metadata: true,
        },
      },
    ];
    const copy = references.map((slot) => ({ ...slot }));
    expect(referencesDiffer(references, copy)).toBe(false);

    copy[0]!.asset_id = "asset-2";
    copy[0]!.media = {
      ...copy[0]!.media!,
      name: "newer-frame.png",
      media_url: "kurobako://media/newer-frame",
    };
    expect(referencesDiffer(references, copy)).toBe(false);

    copy[0]!.role = "first_frame";
    expect(referencesDiffer(references, copy)).toBe(true);

    copy[0]!.role = "reference";
    copy[0]!.source_node_id = "source-2";
    expect(referencesDiffer(references, copy)).toBe(true);

    const independent: ReferenceSlot[] = [
      {
        kind: "independent_asset",
        source_node_id: "",
        asset_id: "asset-2",
        role: "reference",
      },
    ];
    const independentCopy = structuredClone(independent);
    independentCopy[0]!.source_node_id = "ignored";
    expect(referencesDiffer(independent, independentCopy)).toBe(false);

    independentCopy[0]!.asset_id = "asset-3";
    expect(referencesDiffer(independent, independentCopy)).toBe(true);

    independentCopy[0]!.asset_id = "asset-2";
    independentCopy[0]!.role = "first_frame";
    expect(referencesDiffer(independent, independentCopy)).toBe(true);

    independentCopy[0]!.role = "reference";
    independentCopy.push({
      kind: "independent_asset",
      source_node_id: "",
      asset_id: "asset-3",
      role: "reference",
    });
    expect(referencesDiffer(independent, independentCopy)).toBe(true);
  });
});

describe("draftHelpers reference remapping", () => {
  test("restores independent references without breaking live node wires", () => {
    const previous: ReferenceSlot[] = [
      {
        kind: "node_reference",
        source_node_id: "source-a",
        asset_id: "old-a",
        role: "reference",
      },
      {
        kind: "independent_asset",
        source_node_id: "",
        asset_id: "independent-old",
        role: "first_frame",
      },
      {
        kind: "node_reference",
        source_node_id: "source-b",
        asset_id: "old-b",
        role: "reference",
      },
    ];
    const live: ReferenceSlot[] = [
      {
        kind: "node_reference",
        source_node_id: "source-a",
        asset_id: "live-a",
        role: "reference",
      },
      {
        kind: "independent_asset",
        source_node_id: "",
        asset_id: "independent-live",
        role: "first_frame",
      },
      {
        kind: "node_reference",
        source_node_id: "source-c",
        asset_id: "live-c",
        role: "reference",
      },
    ];

    const merged = mergeUndoReferences(previous, live, false);

    expect(merged).toEqual([live[0]!, previous[1]!, live[2]!]);
    expect(merged).not.toBe(previous);
    expect(merged[1]).not.toBe(previous[1]);
    expect(mergeUndoReferences(previous, live, true)).toEqual(previous);
    expect(mergeUndoReferences(previous, live, true)).not.toBe(previous);
  });

  test("keeps duplicate independent images and typed wires stable", () => {
    const previous: ReferenceSlot[] = [
      { ...independentReference("shared"), role: "first_frame" },
      nodeReference("text-1", "text-asset"),
      { ...independentReference("shared"), role: "last_frame" },
      nodeReference("image-1", "old-image"),
    ];

    const live: ReferenceSlot[] = [
      {
        ...nodeReference("image-1", "live-image"),
        role: "reference",
      },
      {
        ...nodeReference("text-1", "live-text"),
        role: "reference",
      },
      independentReference("shared"),
      independentReference("shared"),
      nodeReference("text-2", "later-text"),
    ];
    const merged = mergeUndoReferences(previous, live, false);
    expect(merged).toEqual([previous[0], live[1], previous[2], live[0], live[4]]);
    expect(merged.map((slot) => slot.role)).toEqual([
      "first_frame",
      "reference",
      "last_frame",
      "reference",
      "reference",
    ]);
    expect(merged.filter((slot) => slot.kind === "independent_asset")).toHaveLength(2);
    expect(
      merged.filter((slot) => slot.kind === "independent_asset").map((slot) => slot.asset_id),
    ).toEqual(["shared", "shared"]);
  });
});

describe("draftHelpers footer partitioning", () => {
  function footerFixture() {
    const option = (value: string) => [{ value, label: value }];
    const parameters: Parameter[] = [
      parameter("h1", "a", option("a")),
      parameter("h2", "c", option("c")),
      {
        ...parameter("emotion", "calm", option("calm")),
        advanced: true,
      },
      parameter("h3", "d", option("d")),
      parameter("h4", "f", option("f")),
      parameter("gone", "x", option("x")),
    ];
    const target = model("minimax", "MiniMax", "video", parameters, [
      {
        ...mode("text-to-video"),
        parameter_overrides: {
          h2: {
            disabled: false,
            options: [
              { value: "x", label: "选项 X" },
              { value: "y", label: "选项 Y" },
            ],
            default: "y",
          },
          h3: {
            disabled: false,
            options: [],
            default: "z",
          },
          gone: {
            disabled: true,
            options: [],
            default: "",
          },
        },
      },
    ]);
    return target;
  }

  test("keeps every regular parameter inline within the expanded width", () => {
    const target = footerFixture();
    const { inlineParams, moreParams } = partitionFooterParameters(target, target.modes[0]!, 760);
    expect(inlineParams.map((value) => value.key)).toEqual(["h1", "h2", "h3", "h4"]);
    expect(inlineParams[1]?.default).toBe("y");
    expect(inlineParams[1]?.options.map((option) => option.value)).toEqual(["x", "y"]);
    expect(inlineParams[2]?.default).toBe("z");
    expect(moreParams.map((value) => value.key)).toEqual(["emotion"]);
  });

  test("keeps advanced parameters in more when the footer has room", () => {
    const target = footerFixture();
    const { inlineParams, moreParams } = partitionFooterParameters(target, target.modes[0]!, 620);
    expect(inlineParams.map((value) => value.key)).toEqual(["h1", "h2", "h3", "h4"]);
    expect(moreParams.map((value) => value.key)).toEqual(["emotion"]);
  });

  test("moves regular overflow into more on narrow footers", () => {
    const target = footerFixture();
    const { inlineParams, moreParams } = partitionFooterParameters(target, target.modes[0]!, 380);
    expect(inlineParams.map((value) => value.key)).toEqual(["h1"]);
    expect(moreParams.map((value) => value.key)).toEqual(["h2", "emotion", "h3", "h4"]);
  });

  test("expands past 760px for long model and provider names", () => {
    const target = footerFixture();
    target.label = "manual-model-with-a-long-readable-name";
    target.provider_name = "跨区域低延迟文本服务商长名称";
    const desiredWidth = footerDesiredWidth(target, target.modes[0]!);
    expect(desiredWidth).toBeGreaterThan(760);
    expect(desiredWidth).toBeLessThanOrEqual(footerMaxWidth(1280));

    const { inlineParams, moreParams } = partitionFooterParametersForViewport(
      target,
      target.modes[0]!,
      1280,
    );
    expect(inlineParams.map((value) => value.key)).toEqual(["h1", "h2", "h3", "h4"]);
    expect(moreParams.map((value) => value.key)).toEqual(["emotion"]);
  });

  test("uses the viewport width below the footer minimum", () => {
    expect(footerMaxWidth(500)).toBe(468);
    expect(footerMaxWidth(20, 16)).toBe(1);
  });

  test("uses the compact shell and gap at the 760px breakpoint", () => {
    const target = footerFixture();
    target.provider_name = "跨区域低延迟文本服务商完整名称验收账号";

    const compact = partitionFooterParametersForViewport(target, target.modes[0]!, 760);
    expect(compact.inlineParams.map((value) => value.key)).toEqual(["h1", "h2", "h3", "h4"]);
    expect(compact.moreParams.map((value) => value.key)).toEqual(["emotion"]);

    const regular = partitionFooterParametersForViewport(target, target.modes[0]!, 761);
    expect(regular.inlineParams.map((value) => value.key)).toEqual(["h1", "h2", "h3"]);
    expect(regular.moreParams.map((value) => value.key)).toEqual(["emotion", "h4"]);
  });

  test("uses the compact shell and gap below the 588px shrink point", () => {
    const target = footerFixture();
    target.provider_name = "跨区域低延迟文本服务商长名称账";
    const { inlineParams, moreParams } = partitionFooterParametersForViewport(
      target,
      target.modes[0]!,
      587,
    );
    expect(inlineParams.map((value) => value.key)).toEqual(["h1"]);
    expect(moreParams.map((value) => value.key)).toEqual(["h2", "emotion", "h3", "h4"]);
  });

  test("keeps regular parameters inline for long narrow ASCII names", () => {
    const target = footerFixture();
    target.label = "manual-e2e-model-with-a-deliberately-long-identifier-for-footer";
    target.provider_name = "iiiiiiiiii llllllllll";
    const { inlineParams, moreParams } = partitionFooterParametersForViewport(
      target,
      target.modes[0]!,
      1000,
    );
    expect(inlineParams.map((value) => value.key)).toEqual(["h1", "h2", "h3", "h4"]);
    expect(moreParams.map((value) => value.key)).toEqual(["emotion"]);

    const wide = footerFixture();
    wide.label = "M".repeat(target.label.length);
    wide.provider_name = "W".repeat(target.provider_name.length);
    expect(footerDesiredWidth(wide, wide.modes[0]!)).toBeGreaterThan(
      footerDesiredWidth(target, target.modes[0]!),
    );
  });
});

describe("mergeConcurrentNodeReferences", () => {
  test("preserves server wire additions/deletions while merging concurrent local wires", () => {
    const merged = mergeConcurrentNodeReferences(
      [nodeReference("node-b", "asset-b")],
      [nodeReference("node-a", "asset-a")],
      [nodeReference("node-a", "asset-a"), nodeReference("node-c", "asset-c")],
    );
    expect(merged.map((slot) => slot.source_node_id)).toEqual(["node-b", "node-c"]);
  });

  test("drops locally disconnected wires and keeps server independent assets", () => {
    const serverIndependent: ReferenceSlot = {
      kind: "independent_asset",
      source_node_id: "",
      asset_id: "original-img",
      role: "reference",
    };
    const versionIndependent: ReferenceSlot = {
      kind: "independent_asset",
      source_node_id: "",
      asset_id: "version-img",
      role: "reference",
    };
    const merged = mergeConcurrentNodeReferences(
      [serverIndependent, nodeReference("node-a", "asset-a")],
      [versionIndependent, nodeReference("node-a", "asset-a")],
      [versionIndependent, nodeReference("node-d", "asset-d")],
    );
    expect(merged).toEqual([serverIndependent, nodeReference("node-d", "asset-d")]);
  });
});

describe("mergeConcurrentDraft", () => {
  function baseDraft(revision: number, prompt: string, references: ReferenceSlot[]): NodeDraft {
    return {
      revision,
      expected_revision: revision,
      provider_id: "provider",
      provider_name: "服务商",
      provider_available: true,
      model_id: "model",
      model_available: true,
      input_mode: "generate",
      prompt,
      params: {},
      param_stash: {},
      references,
      errors: [],
      warnings: [],
    };
  }

  test("keeps server prompt when only wires were edited concurrently", () => {
    const baseRefs = [nodeReference("node-a", "asset-a")];
    const server = baseDraft(5, "服务端最新提示词", [nodeReference("node-b", "asset-b")]);
    const live = baseDraft(1, "旧本地提示词", [
      nodeReference("node-a", "asset-a"),
      nodeReference("node-c", "asset-c"),
    ]);
    const merged = mergeConcurrentDraft(server, baseRefs, live, {
      promptEdited: false,
      referencesEdited: true,
    });
    expect(merged.prompt).toBe("服务端最新提示词");
    expect(merged.references.map((slot) => slot.source_node_id)).toEqual(["node-b", "node-c"]);
  });

  test("keeps server references when only prompt was edited concurrently", () => {
    const baseRefs = [nodeReference("node-a", "asset-a")];
    const server = baseDraft(5, "服务端提示词", [nodeReference("node-b", "asset-b")]);
    const live = baseDraft(1, "并发编辑提示词", [nodeReference("node-c", "asset-c")]);
    const merged = mergeConcurrentDraft(server, baseRefs, live, {
      promptEdited: true,
      referencesEdited: false,
    });
    expect(merged.prompt).toBe("并发编辑提示词");
    expect(merged.references.map((slot) => slot.source_node_id)).toEqual(["node-b"]);
  });

  test("preserves both concurrent prompt and concurrent wire edits", () => {
    const baseRefs = [nodeReference("node-a", "asset-a")];
    const server = baseDraft(5, "服务端提示词", [nodeReference("node-b", "asset-b")]);
    const live = baseDraft(1, "本地新提示词", [
      nodeReference("node-a", "asset-a"),
      nodeReference("node-c", "asset-c"),
    ]);
    const merged = mergeConcurrentDraft(server, baseRefs, live, {
      promptEdited: true,
      referencesEdited: true,
    });
    expect(merged.prompt).toBe("本地新提示词");
    expect(merged.references.map((slot) => slot.source_node_id)).toEqual(["node-b", "node-c"]);
  });
});
