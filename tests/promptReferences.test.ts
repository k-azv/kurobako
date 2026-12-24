import { describe, expect, test } from "bun:test";
import type {
  ConfigReferenceAdmission,
  EvaluatedMode,
  Node,
  PromptToken,
  ReferenceSlot,
} from "@/api/client";
import type { ReferenceAssetChoice } from "@/features/configuration/canvasReferenceChoices";
import { evaluateConfigReadiness } from "@/features/configuration/configFormHelpers";
import {
  buildPromptMentionGroups,
  buildPromptReferences,
  filterPromptReferences,
  firstInvalidPromptRefReason,
  resolvePromptRefState,
} from "@/features/configuration/promptReferences";
import { archivedPromptTokensDisplayText, promptTokensDisplayText, resolveArchivedPromptRef } from "@/lib/promptTokens";
import { setLocaleForTest } from "@/lib/i18n";
import {
  independentReferenceSlot,
  makeConfig,
  makeEvaluatedConfig,
  makeMediaPreview,
  makeNode,
  nodeReferenceSlot,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function makeOmniMode(): EvaluatedMode {
  return {
    id: "omni-reference",
    roles: {
      reference: ["image", "video", "audio", "text"],
    },
    role_meta: {
      reference: { fixed: false },
    },
    role_rules: {},
    limits: { image: 2, video: 1, audio: 1 },
    max_total_media: 2,
  };
}

function makeFirstLastMode(): EvaluatedMode {
  return {
    id: "first-last-frame",
    roles: {
      first_frame: ["image"],
      last_frame: ["image"],
      reference: ["text"],
    },
    role_meta: {
      first_frame: { fixed: true },
      last_frame: { fixed: true },
      reference: { fixed: false },
    },
    role_rules: {
      first_frame: { kinds: ["image"], min: 1, max: 1, exclusive_with: [] },
      last_frame: { kinds: ["image"], min: 0, max: 1, exclusive_with: [] },
    },
    limits: { image: 2 },
    max_total_media: 2,
  };
}

const slotKindFrom = (sources: Record<string, Node>) => (slot: ReferenceSlot) => {
  const mime = slot.media?.mime_type ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return sources[slot.source_node_id]?.type ?? "image";
};

describe("promptReferences model", () => {
  test("lists all mounted media, fixed-role, and text slots with live names and filters by name, role, and kind", () => {
    const mode = makeFirstLastMode();
    const sources: Record<string, Node> = {
      "node-hero": makeNode({
        id: "node-hero",
        type: "image",
        name: "主角正脸",
        current_asset_id: "asset-hero",
      }),
      "node-script": makeNode({
        id: "node-script",
        type: "text",
        name: "分镜脚本",
        current_asset_id: "asset-text",
        text_body: "雨夜霓虹街道慢推镜头",
      }),
    };
    const slots: ReferenceSlot[] = [
      {
        ...nodeReferenceSlot(
          "node-hero",
          "asset-hero",
          "first_frame",
          makeMediaPreview({ media_url: "/hero.png", mime_type: "image/png", name: "hero.png" }),
        ),
        id: "slot-first",
      },
      {
        ...independentReferenceSlot(
          "asset-end",
          "last_frame",
          makeMediaPreview({ media_url: "/end.png", mime_type: "image/png", name: "结尾定格.png" }),
        ),
        id: "slot-last",
      },
      {
        ...nodeReferenceSlot("node-script", "asset-text", "reference"),
        id: "slot-text",
      },
    ];

    const refs = buildPromptReferences(slots, {
      sources,
      slotKind: slotKindFrom(sources),
      mode,
    });

    expect(refs.items.map((item) => item.slotID)).toEqual(["slot-first", "slot-last", "slot-text"]);
    expect(refs.bySlotID.get("slot-first")).toMatchObject({
      displayName: "主角正脸",
      fixedRole: true,
      roleLabel: "首帧",
      valid: true,
    });
    expect(refs.bySlotID.get("slot-last")).toMatchObject({
      displayName: "结尾定格",
      fixedRole: true,
      roleLabel: "尾帧",
      valid: true,
    });
    expect(refs.bySlotID.get("slot-text")).toMatchObject({
      displayName: "分镜脚本",
      kind: "text",
      textBodySummary: "雨夜霓虹街道慢推镜头",
      valid: true,
    });

    expect(filterPromptReferences(refs.items, "主角").map((item) => item.slotID)).toEqual([
      "slot-first",
    ]);
    expect(filterPromptReferences(refs.items, "尾帧").map((item) => item.slotID)).toEqual([
      "slot-last",
    ]);
    expect(filterPromptReferences(refs.items, "文本").map((item) => item.slotID)).toEqual([
      "slot-text",
    ]);
    expect(filterPromptReferences(refs.items, "图片").map((item) => item.slotID)).toEqual([
      "slot-first",
      "slot-last",
    ]);
  });

  test("uses media-only 1-based slot ordinals and separate text ordinals when disambiguating duplicates", () => {
    const mode = makeOmniMode();
    const sources: Record<string, Node> = {
      "node-dup": makeNode({
        id: "node-dup",
        type: "image",
        name: "主角",
        current_asset_id: "asset-a",
      }),
      "node-script": makeNode({
        id: "node-script",
        type: "text",
        name: "脚本",
        current_asset_id: "asset-t",
        text_body: "雨夜镜头说明",
      }),
    };
    const slots: ReferenceSlot[] = [
      {
        ...nodeReferenceSlot(
          "node-dup",
          "asset-a",
          "reference",
          makeMediaPreview({ media_url: "/a.png", mime_type: "image/png", name: "node-hero.png" }),
        ),
        id: "slot-rand-1",
      },
      {
        ...nodeReferenceSlot("node-script", "asset-t", "reference"),
        id: "slot-text-1",
      },
      {
        ...independentReferenceSlot(
          "asset-b",
          "reference",
          makeMediaPreview({ media_url: "/b.png", mime_type: "image/png", name: "主角.png" }),
        ),
        id: "slot-rand-2",
      },
      {
        ...independentReferenceSlot(
          "asset-b",
          "reference",
          makeMediaPreview({ media_url: "/b.png", mime_type: "image/png", name: "主角.png" }),
        ),
        id: "slot-rand-3",
      },
    ];

    const refs = buildPromptReferences(slots, {
      sources,
      slotKind: slotKindFrom(sources),
      mode,
    });

    const first = refs.bySlotID.get("slot-rand-1")!;
    const textItem = refs.bySlotID.get("slot-text-1")!;
    const second = refs.bySlotID.get("slot-rand-2")!;
    const third = refs.bySlotID.get("slot-rand-3")!;

    expect(textItem.positionLabel).toBe("文本 1");
    expect(first.disambiguationDetail).toContain("画布节点");
    expect(first.disambiguationDetail).toContain("node-hero.png");
    expect(second.disambiguationDetail).toContain("独立素材");
    expect(second.disambiguationDetail).toContain("主角.png");
    expect(second.disambiguationDetail).toContain("槽位 2");
    expect(third.disambiguationDetail).toContain("槽位 3");
    expect(second.disambiguationDetail).not.toBe(third.disambiguationDetail);
    for (const item of [first, textItem, second, third]) {
      expect(item.disambiguationDetail).not.toContain(item.slotID);
    }
  });

  test("marks missing, empty-source, and mode-incompatible or over-limit slots as invalid and blocks readiness", () => {
    const mode = makeOmniMode();
    const sources: Record<string, Node> = {
      "node-empty-text": makeNode({
        id: "node-empty-text",
        type: "text",
        name: "空白脚本",
        text_body: "   ",
      }),
      "node-empty-img": makeNode({
        id: "node-empty-img",
        type: "image",
        name: "空白图",
        current_asset_id: "",
      }),
    };
    const slots: ReferenceSlot[] = [
      { ...nodeReferenceSlot("node-empty-text", "", "reference"), id: "slot-empty-text" },
      { ...nodeReferenceSlot("node-empty-img", "", "reference"), id: "slot-empty-img" },
      {
        ...independentReferenceSlot(
          "asset-1",
          "reference",
          makeMediaPreview({ media_url: "/1.png", mime_type: "image/png", name: "图A.png" }),
        ),
        id: "slot-img-1",
      },
      {
        ...independentReferenceSlot(
          "asset-2",
          "reference",
          makeMediaPreview({ media_url: "/2.png", mime_type: "image/png", name: "图B.png" }),
        ),
        id: "slot-img-2",
      },
      {
        ...independentReferenceSlot(
          "asset-3",
          "reference",
          makeMediaPreview({ media_url: "/3.mp4", mime_type: "video/mp4", name: "视频C.mp4" }),
        ),
        id: "slot-vid-1",
      },
    ];

    const refs = buildPromptReferences(slots, {
      sources,
      slotKind: slotKindFrom(sources),
      mode,
      promptSlotIssues: {
        "slot-img-1": {
          severity: "error",
          code: "prompt_ref_invalid",
          field: "prompt",
          params: { reason: "unavailable_in_mode" },
        },
        "slot-vid-1": {
          severity: "error",
          code: "prompt_ref_invalid",
          field: "prompt",
          params: { reason: "unavailable_in_mode" },
        },
      },
    });

    expect(refs.bySlotID.get("slot-empty-text")?.valid).toBe(false);
    expect(refs.bySlotID.get("slot-empty-img")?.valid).toBe(false);
    expect(refs.bySlotID.get("slot-img-1")?.valid).toBe(false);
    expect(refs.bySlotID.get("slot-vid-1")?.valid).toBe(false);

    const missingToken: PromptToken = {
      type: "ref",
      slot_id: "slot-gone",
      fallback_label: "已删素材",
    };
    const missingState = resolvePromptRefState(missingToken, refs.bySlotID);
    expect(missingState.valid).toBe(false);
    expect(missingState.label).toBe("已删素材");
    expect(missingState.reason).not.toBe("");

    const reason = firstInvalidPromptRefReason([missingToken], refs.bySlotID);
    expect(reason).not.toBe("");
    const config = makeConfig({
      input_mode: mode.id,
      prompt: [missingToken],
      evaluated: makeEvaluatedConfig({
        active_mode: mode.id,
        modes: [mode],
        can_submit: true,
      }),
    });
    const readiness = evaluateConfigReadiness({
      config,
      readOnly: false,
      submitting: false,
      hasConfigFailure: false,
      promptEmpty: false,
      textSlotCount: 0,
      invalidPromptRefReason: reason,
    });
    expect(readiness.state).toBe("invalid");
    expect(readiness.disabled).toBe(true);
    expect(readiness.reason).toBe(reason);
  });

  test("resolves archived mechanical asset filenames via humanized fallback_label", () => {
    const inputs = [
      { slot_index: 0, name: "media-123.png", removed: false },
      { slot_index: 1, name: "kurobako-clipboard-999.png", removed: false },
      { slot_index: 2, name: "终稿设定.png", removed: false },
    ];
    const bySlot = new Map(inputs.map((item) => [item.slot_index, item]));

    expect(
      resolveArchivedPromptRef({ type: "ref", slot_index: 0, fallback_label: "图片 1" }, bySlot),
    ).toEqual({ label: "图片 1", valid: true, slotIndex: 0 });
    expect(
      resolveArchivedPromptRef({ type: "ref", slot_index: 1, fallback_label: "图片 2" }, bySlot),
    ).toEqual({ label: "图片 2", valid: true, slotIndex: 1 });
    expect(
      resolveArchivedPromptRef({ type: "ref", slot_index: 2, fallback_label: "旧名" }, bySlot),
    ).toEqual({ label: "终稿设定", valid: true, slotIndex: 2 });

    expect(
      archivedPromptTokensDisplayText(
        [
          { type: "text", text: "参考" },
          { type: "ref", slot_index: 0, fallback_label: "图片 1" },
          { type: "text", text: "与" },
          { type: "ref", slot_index: 2, fallback_label: "旧名" },
        ],
        inputs,
      ),
    ).toBe("参考@图片 1与@终稿设定");
  });

  test("localizes missing and invalid reference fallbacks without changing stored labels", () => {
    const emptyMap = new Map<number, { slot_index: number; name: string; removed?: boolean }>();

    setLocaleForTest("en");
    expect(promptTokensDisplayText([{ type: "ref", slot_id: "s", fallback_label: "" }])).toBe(
      "@Reference",
    );
    expect(resolveArchivedPromptRef({ type: "ref", slot_index: 0, fallback_label: "" }, emptyMap))
      .toEqual({ label: "Invalid reference", valid: false, slotIndex: 0 });
    expect(
      archivedPromptTokensDisplayText([
        { type: "text", text: "see " },
        { type: "ref", slot_index: 0, fallback_label: "" },
      ]),
    ).toBe("see @Invalid reference");

    setLocaleForTest("zh-Hans");
    expect(promptTokensDisplayText([{ type: "ref", slot_id: "s", fallback_label: "" }])).toBe(
      "@参考",
    );
    expect(resolveArchivedPromptRef({ type: "ref", slot_index: 0, fallback_label: "" }, emptyMap))
      .toEqual({ label: "已失效参考", valid: false, slotIndex: 0 });
  });

  test("buildPromptMentionGroups separates attached and canvas nodes, enforces exclusion/admission/ranking, and indexes only selectable options", () => {
    const mode = makeOmniMode();
    const sources: Record<string, Node> = {
      "linked-img": makeNode({
        id: "linked-img",
        type: "image",
        name: "已连线角色",
        current_asset_id: "asset-linked",
      }),
    };
    const attachedRefs = buildPromptReferences(
      [
        {
          ...nodeReferenceSlot(
            "linked-img",
            "asset-linked",
            "reference",
            makeMediaPreview({ name: "linked.png", mime_type: "image/png" }),
          ),
          id: "slot-linked",
        },
      ],
      { sources, slotKind: () => "image", mode },
    );

    const canvasChoices: ReferenceAssetChoice[] = [
      { nodeID: "self-node", assetID: "a-self", kind: "image", name: "自己" },
      { nodeID: "linked-img", assetID: "asset-linked", kind: "image", name: "已连线角色" },
      { nodeID: "empty-img", assetID: "", kind: "image", name: "空图" },
      { nodeID: "blank-txt", assetID: "a-blank", kind: "text", name: "空剧本", textBody: "   \n " },
      {
        nodeID: "canvas-vid-blocked",
        assetID: "a-vid",
        kind: "video",
        name: "雨夜视频",
        assetName: "rain.mp4",
      },
      {
        nodeID: "canvas-img-file-match",
        assetID: "a-file",
        kind: "image",
        name: "分镜甲",
        assetName: "雨夜巷口.png",
      },
      {
        nodeID: "canvas-img-same-name",
        assetID: "a-same",
        kind: "image",
        name: "雨夜",
        assetName: "雨夜",
      },
      {
        nodeID: "canvas-txt",
        assetID: "a-txt",
        kind: "text",
        name: "剧本台词",
        textBody: "雨夜中主角转身走入暗巷",
      },
    ];

    const admission: ConfigReferenceAdmission = {
      ready: true,
      has_media_limit: true,
      media_limit: 2,
      media_used: 1,
      kinds: {
        image: {
          accepted: true,
          has_limit: true,
          limit: 2,
          used: 1,
          role_available: true,
          default_role: "reference",
        },
        video: {
          accepted: false,
          has_limit: false,
          limit: 0,
          used: 0,
          role_available: false,
          default_role: "",
        },
        text: {
          accepted: true,
          has_limit: false,
          limit: 0,
          used: 0,
          role_available: true,
          default_role: "reference",
        },
      },
    };

    // 搜索「雨夜」：可连线项置顶，名称命中（雨夜）排在文件名（雨夜巷口.png）与正文命中（剧本台词）之前；阻断项（雨夜视频）排最末
    const ranked = buildPromptMentionGroups({
      attachedItems: attachedRefs.items,
      canvasChoices,
      query: "雨夜",
      currentNodeID: "self-node",
      referencedNodeIDs: ["linked-img"],
      referenceAdmission: admission,
    });
    expect(ranked.hasCanvasContent).toBe(true);
    expect(ranked.attached).toEqual([]);
    expect(ranked.canvasNodes.map((entry) => entry.nodeID)).toEqual([
      "canvas-img-same-name",
      "canvas-img-file-match",
      "canvas-txt",
      "canvas-vid-blocked",
    ]);
    expect(ranked.canvasNodes[0]?.detail).toBe("");
    expect(ranked.canvasNodes[1]?.detail).toBe("雨夜巷口.png");
    expect(ranked.canvasNodes[2]?.detail).toBe("雨夜中主角转身走入暗巷");
    expect(ranked.canvasNodes[3]?.blockedReason).toBeTruthy();
    expect(ranked.canvasNodes[3]?.selectableIndex).toBeNull();
    expect(ranked.selectableOptions).toHaveLength(3);
    expect(ranked.selectableOptions.map((option) => option.key)).toEqual([
      "canvas:canvas-img-same-name",
      "canvas:canvas-img-file-match",
      "canvas:canvas-txt",
    ]);

    // 预留 1 张在途图片上传占满媒体上限时，图片转为阻断态，但非空文本节点仍可连线
    const reserved = buildPromptMentionGroups({
      attachedItems: attachedRefs.items,
      canvasChoices,
      query: "",
      currentNodeID: "self-node",
      referencedNodeIDs: ["linked-img"],
      referenceAdmission: admission,
      reservedUploadKinds: { image: 1 },
    });
    expect(reserved.attached).toHaveLength(1);
    expect(reserved.attached[0]?.selectableIndex).toBe(0);
    const byNode = new Map(reserved.canvasNodes.map((entry) => [entry.nodeID, entry]));
    expect(byNode.get("canvas-img-same-name")?.blockedReason).toBeTruthy();
    expect(byNode.get("canvas-img-same-name")?.selectableIndex).toBeNull();
    expect(byNode.get("canvas-txt")?.blockedReason).toBe("");
    expect(byNode.get("canvas-txt")?.selectableIndex).toBe(1);
    expect(reserved.selectableOptions.map((option) => option.key)).toEqual([
      "attached:slot-linked",
      "canvas:canvas-txt",
    ]);

    // 模型停用/不可用原因阻断全部未连线画布节点，但已挂载参考仍可插入
    const modelBlocked = buildPromptMentionGroups({
      attachedItems: attachedRefs.items,
      canvasChoices,
      query: "",
      currentNodeID: "self-node",
      referencedNodeIDs: ["linked-img"],
      referenceAdmission: admission,
      modelBlockReason: "当前模型已停用",
    });
    expect(modelBlocked.selectableOptions).toHaveLength(1);
    expect(modelBlocked.canvasNodes.every((entry) => entry.blockedReason === "当前模型已停用")).toBe(
      true,
    );

    // 无其他非空未连线画布节点且非加载中时不显示分组标题
    const noCanvas = buildPromptMentionGroups({
      attachedItems: attachedRefs.items,
      canvasChoices: [],
      query: "",
      currentNodeID: "self-node",
      referencedNodeIDs: ["linked-img"],
      referenceAdmission: admission,
      canvasLoading: false,
    });
    expect(noCanvas.hasCanvasContent).toBe(false);

    // 首次拉取中即使暂无画布候选也显示分组标题与加载态
    const loading = buildPromptMentionGroups({
      attachedItems: attachedRefs.items,
      canvasChoices: [],
      query: "",
      currentNodeID: "self-node",
      referencedNodeIDs: ["linked-img"],
      referenceAdmission: admission,
      canvasLoading: true,
    });
    expect(loading.hasCanvasContent).toBe(true);
  });

  test("disambiguates duplicate design sheets without middle dots or text ordinals and skips invalid attached sheets", () => {
    const mode = makeOmniMode();
    const sources: Record<string, Node> = {
      "node-txt": makeNode({
        id: "node-txt",
        type: "text",
        name: "林夏",
        current_asset_id: "asset-txt",
        text_body: "角色台词",
      }),
    };
    const makeSheetSlot = (id: string, sheetID: string, scope: string, name: string, missing = false): ReferenceSlot => ({
      id,
      kind: "design_sheet",
      source_node_id: "",
      asset_id: "",
      design_sheet_id: sheetID,
      role: "reference",
      design_sheet: {
        id: sheetID,
        scope,
        name,
        description: "",
        missing,
        items: [],
      },
    });
    const slots: ReferenceSlot[] = [
      makeSheetSlot("slot-ds-proj-1", "ds-p1", "project", "林夏"),
      makeSheetSlot("slot-ds-glob", "ds-g1", "global", "林夏"),
      makeSheetSlot("slot-ds-proj-2", "ds-p2", "project", "林夏"),
      makeSheetSlot("slot-ds-invalid", "ds-bad", "project", "失效卡", true),
      { ...nodeReferenceSlot("node-txt", "asset-txt", "reference"), id: "slot-txt" },
    ];
    const refs = buildPromptReferences(slots, {
      sources,
      slotKind: (slot) => (slot.kind === "design_sheet" ? "design_sheet" : slotKindFrom(sources)(slot)),
      mode,
      promptSlotIssues: {
        "slot-ds-invalid": {
          severity: "error",
          code: "prompt_ref_invalid",
          field: "prompt",
          params: { reason: "missing_design_sheet" },
        },
      },
    });

    const proj1 = refs.bySlotID.get("slot-ds-proj-1")!;
    const glob = refs.bySlotID.get("slot-ds-glob")!;
    const proj2 = refs.bySlotID.get("slot-ds-proj-2")!;
    const txt = refs.bySlotID.get("slot-txt")!;

    expect(glob.disambiguationDetail).toBe("全局资源库");
    expect(proj1.disambiguationDetail).toBe("项目资源库 1");
    expect(proj2.disambiguationDetail).toBe("项目资源库 3");
    expect(txt.positionLabel).toBe("文本 1");
    for (const item of [proj1, glob, proj2]) {
      expect(item.disambiguationDetail).not.toContain("·");
      expect(item.disambiguationDetail).not.toContain("文本");
    }

    const groups = buildPromptMentionGroups({ attachedItems: refs.items, query: "" });
    expect(groups.attached.map((entry) => entry.item.slotID)).toEqual([
      "slot-ds-proj-1",
      "slot-ds-glob",
      "slot-ds-proj-2",
      "slot-txt",
      "slot-ds-invalid",
    ]);
    const invalidEntry = groups.attached.at(-1);
    expect(invalidEntry?.item.slotID).toBe("slot-ds-invalid");
    expect(invalidEntry?.displayName).toBe("失效卡");
    expect(invalidEntry?.selectableIndex).toBeNull();
    expect(
      groups.selectableOptions.some(
        (option) => option.source === "attached" && option.item.slotID === "slot-ds-invalid",
      ),
    ).toBe(false);
    expect(groups.selectableOptions).toHaveLength(4);
  });

  test("falls back missing blank-name design sheets to prompt fallback_label or localized default in mention groups without affecting inline pill resolution", () => {
    const mode = makeOmniMode();
    const makeMissingSheetSlot = (id: string, sheetID: string): ReferenceSlot => ({
      id,
      kind: "design_sheet",
      source_node_id: "",
      asset_id: "",
      design_sheet_id: sheetID,
      role: "reference",
      design_sheet: {
        id: sheetID,
        scope: "project",
        name: "",
        description: "",
        missing: true,
        items: [],
      },
    });
    const slots: ReferenceSlot[] = [
      makeMissingSheetSlot("slot-ds-missing-named", "ds-gone-1"),
      makeMissingSheetSlot("slot-ds-missing-unnamed", "ds-gone-2"),
      {
        ...independentReferenceSlot(
          "asset-ok",
          "reference",
          makeMediaPreview({ media_url: "/ok.png", mime_type: "image/png", name: "主角图.png" }),
        ),
        id: "slot-ok",
      },
    ];
    const refs = buildPromptReferences(slots, {
      sources: {},
      slotKind: (slot) => (slot.kind === "design_sheet" ? "design_sheet" : "image"),
      mode,
    });
    const missingDesignSheetFallbackLabels = {
      "slot-ds-missing-named": "林夏旧设定",
    };

    // 行内胶囊解析仍保持既有回退优先级，不受 @ 菜单本地化兜底影响
    expect(refs.bySlotID.get("slot-ds-missing-named")?.displayName).toBe("");
    expect(refs.bySlotID.get("slot-ds-missing-unnamed")?.displayName).toBe("");
    expect(
      resolvePromptRefState(
        { slot_id: "slot-ds-missing-named", fallback_label: "林夏旧设定" },
        refs.bySlotID,
      ).label,
    ).toBe("林夏旧设定");
    expect(
      resolvePromptRefState(
        { slot_id: "slot-ds-missing-unnamed", fallback_label: "" },
        refs.bySlotID,
      ).label,
    ).toBe("参考");

    const groups = buildPromptMentionGroups({
      attachedItems: refs.items,
      query: "",
      missingDesignSheetFallbackLabels,
    });
    expect(groups.attached.map((entry) => entry.item.slotID)).toEqual([
      "slot-ok",
      "slot-ds-missing-named",
      "slot-ds-missing-unnamed",
    ]);
    expect(groups.attached.map((entry) => entry.displayName)).toEqual([
      "主角图",
      "林夏旧设定",
      "设定卡",
    ]);
    expect(groups.attached[0]?.selectableIndex).toBe(0);
    expect(groups.attached[1]?.selectableIndex).toBeNull();
    expect(groups.attached[2]?.selectableIndex).toBeNull();

    const matchedByFallback = buildPromptMentionGroups({
      attachedItems: refs.items,
      query: "林夏旧设定",
      missingDesignSheetFallbackLabels,
    });
    expect(matchedByFallback.attached.map((entry) => entry.item.slotID)).toEqual([
      "slot-ds-missing-named",
    ]);
    expect(matchedByFallback.attached[0]?.displayName).toBe("林夏旧设定");

    const matchedByDefault = buildPromptMentionGroups({
      attachedItems: refs.items,
      query: "设定卡",
      missingDesignSheetFallbackLabels,
    });
    expect(matchedByDefault.attached.map((entry) => entry.item.slotID)).toEqual([
      "slot-ds-missing-named",
      "slot-ds-missing-unnamed",
    ]);
  });
});
