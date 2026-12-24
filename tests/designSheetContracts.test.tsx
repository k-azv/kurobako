import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConfigOverwriteDialog } from "@/components/shared/ConfigOverwriteDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConfigurationReferences } from "@/features/configuration/configurationReferences";
import {
  collectDesignSheetItemsFromNodes,
  collectDesignSheetItemsFromSlots,
} from "@/components/shared/designSheetDraft";
import {
  evaluateConfigReadiness,
  resolveReferenceSlotKind,
  shouldRefreshForChange,
} from "@/features/configuration/configFormHelpers";
import { evaluateDesignSheetAdmission } from "@/features/configuration/designSheetAdmission";
import {
  buildPromptReferences,
  resolvePromptRefState,
} from "@/features/configuration/promptReferences";
import { resolveReferenceDisplayNames } from "@/features/configuration/referenceDisplayName";
import { toConfigOverwriteDialogPreview } from "@/lib/configOverwrite";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type {
  ConfigOverwritePreviewResult,
  ConfigReferenceAdmission,
  DesignSheet,
  ReferenceSlot,
} from "@/mygo";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { flushMicrotasks, render } from "./helpers/dom";
import {
  makeConfig,
  makeEvaluatedConfig,
  makeMediaPreview,
  makeNode,
} from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(() => {
  resetLocaleForTest();
});

function makeAdmission(
  overrides: Partial<ConfigReferenceAdmission> = {},
): ConfigReferenceAdmission {
  return {
    ready: true,
    design_sheet_accepted: true,
    reference_accepted_kinds: ["image", "text"],
    kinds: {
      image: {
        accepted: true,
        used: 0,
        has_limit: true,
        limit: 4,
        role_available: true,
        default_role: "reference",
      },
      video: {
        accepted: false,
        used: 0,
        has_limit: false,
        limit: 0,
        role_available: false,
      },
      audio: {
        accepted: false,
        used: 0,
        has_limit: false,
        limit: 0,
        role_available: false,
      },
      text: {
        accepted: true,
        used: 0,
        has_limit: false,
        limit: 0,
        role_available: true,
        default_role: "reference",
      },
    },
    ...overrides,
  };
}

function makeSheet(overrides: Partial<DesignSheet> = {}): DesignSheet {
  return {
    id: "ds-1",
    scope: "project",
    project_id: "project",
    folder_id: "",
    name: "林夏",
    description: "银发红瞳，深蓝水手服",
    created_at: 0,
    updated_at: 0,
    items: [
      {
        id: "dsi-1",
        item_index: 0,
        kind: "image",
        name: "正视图.png",
        blob_id: "blob-img-1",
        media: makeMediaPreview({ name: "正视图.png", media_url: "http://media/1.png" }),
      },
      {
        id: "dsi-2",
        item_index: 1,
        kind: "video",
        name: "步态.mp4",
        blob_id: "blob-vid-1",
        media: makeMediaPreview({
          name: "步态.mp4",
          mime_type: "video/mp4",
          media_url: "http://media/1.mp4",
        }),
      },
    ],
    ...overrides,
  };
}

describe("design sheet readiness and implicit prompt content", () => {
  test("treats empty prompt as ready when evaluated.has_implicit_prompt_content is true", () => {
    const config = makeConfig({
      prompt: [],
      evaluated: makeEvaluatedConfig({
        can_submit: true,
        submit_errors: [],
        has_implicit_prompt_content: true,
      }),
    });
    const result = evaluateConfigReadiness({
      config,
      readOnly: false,
      submitting: false,
      hasConfigFailure: false,
      promptEmpty: true,
      textSlotCount: 0,
    });
    expect(result.state).toBe("ready");
    expect(result.disabled).toBe(false);
    expect(result.reason).toBe("");
  });

  test("refreshes on library events only when node has design_sheet slots", () => {
    expect(
      shouldRefreshForChange(
        { resource: "library", kind: "updated" },
        "n1",
        new Set(),
        new Set(),
        false,
      ),
    ).toBe(false);
    expect(
      shouldRefreshForChange(
        { resource: "library", kind: "updated" },
        "n1",
        new Set(),
        new Set(),
        true,
      ),
    ).toBe(true);
  });
});

describe("evaluateDesignSheetAdmission", () => {
  test("filters compatible items, checks quotas atomically, and allows pure description fallback", () => {
    const multi = makeSheet();
    // H3-Image reference accepts image + text: video item is incompatible and does not consume quota
    const imageMode = evaluateDesignSheetAdmission({
      sheet: multi,
      admission: makeAdmission(),
    });
    expect(imageMode.allowed).toBe(true);
    expect(imageMode.compatibleCounts).toEqual({ image: 1, video: 0, audio: 0 });
    expect(imageMode.itemCompatibility).toEqual([true, false]);

    // Already referenced blocks attachment
    const dup = evaluateDesignSheetAdmission({
      sheet: multi,
      admission: makeAdmission(),
      attachedDesignSheetIDs: new Set(["ds-1"]),
    });
    expect(dup.allowed).toBe(false);
    expect(dup.alreadyReferenced).toBe(true);
    expect(dup.reason).toBe("已引用");

    // Per-kind quota overflow blocks whole sheet
    const overflow = evaluateDesignSheetAdmission({
      sheet: makeSheet({
        items: [
          { id: "a", item_index: 0, kind: "image", name: "1.png", blob_id: "b1" },
          { id: "b", item_index: 1, kind: "image", name: "2.png", blob_id: "b2" },
        ],
      }),
      admission: makeAdmission({
        kinds: {
          ...makeAdmission().kinds,
          image: {
            accepted: true,
            used: 3,
            has_limit: true,
            limit: 4,
            role_available: true,
            default_role: "reference",
          },
        },
      }),
    });
    expect(overflow.allowed).toBe(false);
    expect(overflow.reasonCode).toBe("kind_limit_reached");
    expect(overflow.reason).toContain("4");

    // Total media limit blocks when combined with reserved uploads
    const totalFull = evaluateDesignSheetAdmission({
      sheet: multi,
      admission: makeAdmission({
        has_media_limit: true,
        media_limit: 2,
        media_used: 1,
      }),
      reservedKinds: { image: 1 },
    });
    expect(totalFull.allowed).toBe(false);
    expect(totalFull.reasonCode).toBe("media_limit_reached");

    // Fixed role mode blocks even when description is non-empty
    const fixedMode = evaluateDesignSheetAdmission({
      sheet: multi,
      admission: makeAdmission({
        design_sheet_accepted: false,
        reference_accepted_kinds: [],
      }),
    });
    expect(fixedMode.allowed).toBe(false);
    expect(fixedMode.reasonCode).toBe("design_sheet_unavailable_in_mode");

    // Pure-description card allowed when reference accepts text
    const descOnly = evaluateDesignSheetAdmission({
      sheet: makeSheet({ items: [], description: "冷白光影" }),
      admission: makeAdmission(),
    });
    expect(descOnly.allowed).toBe(true);
    expect(descOnly.promptOnly).toBe(true);

    // Video-only card with empty description in image-only mode has no compatible inputs
    const noCompat = evaluateDesignSheetAdmission({
      sheet: makeSheet({
        description: "   ",
        items: [{ id: "v", item_index: 0, kind: "video", name: "v.mp4", blob_id: "bv" }],
      }),
      admission: makeAdmission(),
    });
    expect(noCompat.allowed).toBe(false);
    expect(noCompat.reasonCode).toBe("design_sheet_no_compatible_inputs");
  });
});

describe("design sheet display names, prompt refs, and overwrite preview", () => {
  test("resolves live design_sheet name, keeps missing prompt ref fallback_label, and never flags design_sheet as empty", () => {
    const liveSlot: ReferenceSlot = {
      id: "slot-live",
      kind: "design_sheet",
      source_node_id: "",
      asset_id: "",
      design_sheet_id: "ds-1",
      role: "reference",
      design_sheet: {
        id: "ds-1",
        scope: "project",
        name: "林夏-定妆",
        description: "银发红瞳",
        missing: false,
        items: [],
      },
    };
    const missingSlot: ReferenceSlot = {
      id: "slot-missing",
      kind: "design_sheet",
      source_node_id: "",
      asset_id: "",
      design_sheet_id: "ds-gone",
      role: "reference",
      design_sheet: {
        id: "ds-gone",
        scope: "",
        name: "",
        description: "",
        missing: true,
        items: [],
      },
    };
    const slotKind = (slot: ReferenceSlot) => resolveReferenceSlotKind(slot, {});
    expect(slotKind(liveSlot)).toBe("design_sheet");

    const names = resolveReferenceDisplayNames([liveSlot, missingSlot], { slotKind });
    expect(names).toEqual(["林夏-定妆", ""]);

    const catalog = buildPromptReferences([liveSlot, missingSlot], {
      slotKind,
      promptSlotIssues: {
        "slot-missing": {
          severity: "error",
          code: "prompt_ref_invalid",
          field: "prompt",
          params: { reason: "missing_design_sheet" },
        },
      },
    });
    expect(catalog.bySlotID.get("slot-live")?.valid).toBe(true);
    expect(catalog.bySlotID.get("slot-live")?.displayName).toBe("林夏-定妆");
    expect(catalog.bySlotID.get("slot-missing")?.valid).toBe(false);

    const missingResolved = resolvePromptRefState(
      { slot_id: "slot-missing", fallback_label: "林夏旧名" },
      catalog.bySlotID,
    );
    expect(missingResolved.valid).toBe(false);
    expect(missingResolved.label).toBe("林夏旧名");
    expect(missingResolved.reason).toContain("设定卡");
  });

  test("renders replaced live and deleted design_sheet items in ConfigOverwriteDialog", async () => {
    const result: ConfigOverwritePreviewResult = {
      needs_confirm: true,
      basis: { revision: 3, wire_signature: "[]" },
      source_kind: "saved_prompt",
      source_name: "夜景模板",
      before_model: {
        provider_id: "p1",
        provider_name: "P1",
        model_id: "m1",
        model_display_name: "M1",
        model_status: "available",
        input_mode: "reference",
      },
      after_model: {
        provider_id: "p1",
        provider_name: "P1",
        model_id: "m1",
        model_display_name: "M1",
        model_status: "available",
        input_mode: "reference",
      },
      model_changed: false,
      prompt_before: [],
      prompt_after: [],
      prompt_changed: false,
      changed_parameter_keys: [],
      preserved_wire_count: 1,
      replaced: [
        {
          key: "design_sheet:0:ds-alive",
          asset_id: "",
          blob_id: "",
          name: "林夏",
          kind: "design_sheet",
          role: "reference",
        },
        {
          key: "design_sheet:1:ds-gone",
          asset_id: "",
          blob_id: "",
          name: "",
          kind: "design_sheet",
          role: "reference",
          reason: "missing_design_sheet",
        },
      ],
      added: [],
      skipped: [],
    };
    const preview = toConfigOverwriteDialogPreview(result);
    expect(preview.replaced[0]?.kind).toBe("design_sheet");
    expect(preview.replaced[1]?.name).toBe("已删除设定卡");
    expect(preview.replaced[1]?.reason).toBe("missing_design_sheet");

    const view = await render(
      <ConfigOverwriteDialog preview={preview} onCancel={() => {}} onConfirm={() => {}} />,
    );
    await flushMicrotasks(2);
    const text = view.byTestID("config-overwrite-dialog").textContent ?? "";
    expect(text).toContain("林夏");
    expect(text).toContain("设定卡");
    expect(text).toContain("已删除设定卡");
    expect(text).toContain("已删除");
    expect(text).not.toContain("·");
  });
});

describe("design sheet draft collectors", () => {
  test("collects and deduplicates valid non-empty media items from nodes and slots", () => {
    const nodes = [
      {
        id: "n-img-1",
        type: "image",
        position: { x: 0, y: 0 },
        data: {
          name: "图1",
          currentAssetID: "asset-a",
          media: makeMediaPreview({ name: "a.png", mime_type: "image/png" }),
        },
      },
      {
        id: "n-img-dup",
        type: "image",
        position: { x: 0, y: 0 },
        data: {
          name: "图1重复",
          currentAssetID: "asset-a",
          media: makeMediaPreview({ name: "a.png", mime_type: "image/png" }),
        },
      },
      {
        id: "n-empty",
        type: "video",
        position: { x: 0, y: 0 },
        data: { name: "空视频", currentAssetID: "" },
      },
      {
        id: "n-text",
        type: "text",
        position: { x: 0, y: 0 },
        data: { name: "文本", currentAssetID: "asset-t", textBody: "hello" },
      },
    ] as unknown as CanvasFlowNode[];

    const fromNodes = collectDesignSheetItemsFromNodes(nodes);
    expect(fromNodes).toHaveLength(1);
    expect(fromNodes[0]).toMatchObject({
      kind: "image",
      name: "a.png",
      source: { type: "project_asset", projectAssetID: "asset-a" },
    });

    const slots: ReferenceSlot[] = [
      {
        id: "s1",
        kind: "independent_asset",
        source_node_id: "",
        asset_id: "asset-a",
        role: "reference",
        media: makeMediaPreview({ name: "a.png", mime_type: "image/png" }),
      },
      {
        id: "s2",
        kind: "node_reference",
        source_node_id: "src-vid",
        asset_id: "",
        role: "reference",
      },
      {
        id: "s3",
        kind: "design_sheet",
        source_node_id: "",
        asset_id: "",
        design_sheet_id: "ds-1",
        role: "reference",
        design_sheet: {
          id: "ds-1",
          scope: "project",
          name: "林夏",
          description: "",
          missing: false,
          items: [
            {
              id: "i1",
              item_index: 0,
              kind: "audio",
              name: "voice.wav",
              blob_id: "blob-voice",
              media: makeMediaPreview({ name: "voice.wav", mime_type: "audio/wav" }),
              compatible: true,
            },
            {
              id: "i2",
              item_index: 1,
              kind: "audio",
              name: "voice-dup.wav",
              blob_id: "blob-voice",
              media: makeMediaPreview({ name: "voice.wav", mime_type: "audio/wav" }),
              compatible: true,
            },
          ],
        },
      },
    ];
    const sources = {
      "src-vid": makeNode({
        id: "src-vid",
        type: "video",
        current_asset_id: "asset-v",
        media: makeMediaPreview({ name: "clip.mp4", mime_type: "video/mp4" }),
      }),
    };
    const fromSlots = collectDesignSheetItemsFromSlots(
      slots,
      sources,
      (slot) => resolveReferenceSlotKind(slot, { "src-vid": "video" }),
    );
    expect(fromSlots).toHaveLength(3);
    expect(fromSlots.map((item) => item.kind)).toEqual(["image", "video", "audio"]);

    // Cross-source dedupe: project image A and design sheet containing same media_url keep only 1 copy
    const crossSourceSlots: ReferenceSlot[] = [
      {
        id: "s-asset",
        kind: "independent_asset",
        source_node_id: "",
        asset_id: "asset-shared",
        role: "reference",
        media: makeMediaPreview({
          name: "shared.png",
          mime_type: "image/png",
          media_url: "http://127.0.0.1:8080/media/blobs/shared.png?token=a",
        }),
      },
      {
        id: "s-sheet",
        kind: "design_sheet",
        source_node_id: "",
        asset_id: "",
        design_sheet_id: "ds-shared",
        role: "reference",
        design_sheet: {
          id: "ds-shared",
          scope: "project",
          name: "含同图卡",
          description: "",
          missing: false,
          items: [
            {
              id: "si-shared",
              item_index: 0,
              kind: "image",
              name: "shared.png",
              blob_id: "blob-shared",
              media: makeMediaPreview({
                name: "shared.png",
                mime_type: "image/png",
                media_url: "http://127.0.0.1:8080/media/blobs/shared.png?token=b",
              }),
              compatible: true,
            },
          ],
        },
      },
    ];
    const deduped = collectDesignSheetItemsFromSlots(crossSourceSlots, {}, (slot) =>
      resolveReferenceSlotKind(slot, {}),
    );
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.name).toBe("shared.png");
  });

  test("missing design sheet slot falls back to prompt fallback_label and keeps remove button visible at rest", async () => {
    const missingSlot: ReferenceSlot = {
      id: "slot-missing",
      kind: "design_sheet",
      source_node_id: "",
      asset_id: "",
      design_sheet_id: "ds-deleted",
      role: "reference",
      design_sheet: {
        id: "ds-deleted",
        scope: "project",
        name: "",
        description: "",
        missing: true,
        items: [],
      },
    };
    const noop = () => {};
    const view = await render(
      <TooltipProvider>
        <ConfigurationReferences
          dropHover={false}
          readOnly={false}
          setDropHover={noop}
          addBrowserFile={async () => {}}
          addLocalPath={async () => {}}
          active={{ current: true }}
          nodeDeleted={{ current: false }}
          setError={noop}
          setPickerOpen={noop}
          mediaSlots={[{ id: "slot-missing", index: 0, slot: missingSlot }]}
          sensors={[]}
          dragStart={noop}
          dragEnd={noop}
          setActiveSlot={noop}
          slotKind={() => "design_sheet"}
          suspended={false}
          roles={["reference"]}
          roleKinds={{ reference: ["image"] }}
          missingDesignSheetFallbackLabels={{ "slot-missing": "林夏旧名" }}
          orderedImageMode={false}
          changeReferenceRole={noop}
          removeReferenceSlot={noop}
          activeSlotValue={undefined}
        />
      </TooltipProvider>,
    );
    await flushMicrotasks(2);
    expect(view.byTestID("reference-slot-1").textContent).toContain("林夏旧名");
    const removeButton = view.byTestID("reference-slot-remove-1");
    expect(removeButton.className).toContain("opacity-100");
    expect(removeButton.className).toContain("pointer-events-auto");
  });
});
