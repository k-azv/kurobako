import { describe, expect, test } from "bun:test";
import { TextSelection } from "@tiptap/pm/state";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { setLocaleForTest } from "@/lib/i18n";
import { promptTokensFromText, promptTokensPlainText } from "@/lib/promptTokens";
import type {
  ConfigReferenceAdmission,
  DesignSheet,
  NodeConfig,
  PromptToken,
  ReferenceDesignSheetPreview,
  ReferenceSlot,
  UndoResult,
} from "@/mygo";
import {
  clickCard,
  feedbackGraphNodes,
  feedbackProject,
  mountFeedbackWorkspace,
  prepareCanvasFeedbackTestEnvironment,
} from "./helpers/canvasConnectionFeedback";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import {
  makeConfig,
  makeEvaluatedConfig,
  makeMediaPreview,
  makeNode,
  nodeReferenceSlot,
} from "./helpers/factories";
import { installFakeClock } from "./helpers/fakeTimers";
import {
  captureViews,
  imageAndTextMode,
  insertAtEnd,
  installMygo,
  mentionItems,
  mountMentionPanel,
  settle,
} from "./helpers/mentionLinkHarness";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();
prepareCanvasFeedbackTestEnvironment();

function makeSheetAdmission(opts?: {
  designSheetAccepted?: boolean;
  imageUsed?: number;
  imageLimit?: number;
  videoAccepted?: boolean;
  audioAccepted?: boolean;
  textAccepted?: boolean;
}): ConfigReferenceAdmission {
  const designSheetAccepted = opts?.designSheetAccepted ?? true;
  const imageUsed = opts?.imageUsed ?? 0;
  const imageLimit = opts?.imageLimit ?? 4;
  const videoAccepted = opts?.videoAccepted ?? false;
  const audioAccepted = opts?.audioAccepted ?? false;
  const textAccepted = opts?.textAccepted ?? true;
  const acceptedKinds: string[] = ["image"];
  if (videoAccepted) acceptedKinds.push("video");
  if (audioAccepted) acceptedKinds.push("audio");
  if (textAccepted) acceptedKinds.push("text");
  return {
    ready: true,
    design_sheet_accepted: designSheetAccepted,
    reference_accepted_kinds: designSheetAccepted ? acceptedKinds : [],
    has_media_limit: true,
    media_limit: imageLimit,
    media_used: imageUsed,
    kinds: {
      image: {
        accepted: true,
        has_limit: true,
        limit: imageLimit,
        used: imageUsed,
        role_available: imageUsed < imageLimit,
        default_role: "reference",
      },
      video: {
        accepted: videoAccepted,
        has_limit: false,
        limit: 0,
        used: 0,
        role_available: videoAccepted,
        default_role: videoAccepted ? "reference" : "",
      },
      audio: {
        accepted: audioAccepted,
        has_limit: false,
        limit: 0,
        used: 0,
        role_available: audioAccepted,
        default_role: audioAccepted ? "reference" : "",
      },
      text: {
        accepted: textAccepted,
        has_limit: false,
        limit: 0,
        used: 0,
        role_available: textAccepted,
        default_role: textAccepted ? "reference" : "",
      },
    },
  };
}

function makeSheet(overrides: Partial<DesignSheet> & { id: string; name: string }): DesignSheet {
  return {
    scope: "project",
    project_id: "project-1",
    folder_id: "",
    description: "",
    created_at: 1,
    updated_at: 1,
    items: [],
    ...overrides,
  };
}

function makeSheetItem(id: string, item_index: number, kind: "image" | "video" | "audio", name: string) {
  const mimeByKind = { image: "image/png", video: "video/mp4", audio: "audio/wav" } as const;
  return {
    id,
    item_index,
    kind,
    name,
    blob_id: `b-${id}`,
    media: makeMediaPreview({ name, mime_type: mimeByKind[kind] }),
  };
}

function previewFromSheet(
  sheet: DesignSheet,
  compatibleKinds: readonly string[] = ["image"],
): ReferenceDesignSheetPreview {
  return {
    id: sheet.id,
    scope: sheet.scope,
    name: sheet.name,
    description: sheet.description,
    missing: false,
    items: sheet.items.map((item) => ({
      ...item,
      compatible: compatibleKinds.includes(item.kind),
    })),
  };
}

function makeSheetSlot(slotID: string, sheet: DesignSheet): ReferenceSlot {
  return {
    id: slotID,
    kind: "design_sheet",
    source_node_id: "",
    asset_id: "",
    design_sheet_id: sheet.id,
    role: "reference",
    design_sheet: previewFromSheet(sheet),
  };
}

describe("NodeConfiguration @ three-group design sheet menu", () => {
  test("lazy-loads and invalidates on library event, orders 3 groups, excludes attached sheet, ranks name > description > blocked, skips disabled on keyboard, omits empty heading, and has zero middle dots", async () => {
    const views = captureViews();
    const targetID = "target-3group";
    let listCalls = 0;
    const sheetsGate = Promise.withResolvers<void>();

    const attachedNode = makeNode({
      id: "src-attached-node",
      type: "image",
      name: "已挂载节点图",
      current_asset_id: "asset-attached-node",
    });
    const unlinkedNode = makeNode({
      id: "src-unlinked-node",
      type: "image",
      name: "星辰背景",
      current_asset_id: "asset-bg",
      media: makeMediaPreview({ name: "星辰背景", mime_type: "image/png" }),
    });
    const attachedSheet = makeSheet({
      id: "ds-attached",
      name: "已挂林夏",
      description: "银发红瞳",
      items: [makeSheetItem("i-a1", 0, "image", "正视图.png"), makeSheetItem("i-a2", 1, "video", "步态.mp4")],
    });
    const nameMatchSheet = makeSheet({
      id: "ds-name",
      name: "星辰主角",
      description: "黑色长袍",
      items: [makeSheetItem("i-n1", 0, "image", "三视图.png"), makeSheetItem("i-n2", 1, "video", "转身.mp4")],
    });
    const descMatchSheet = makeSheet({
      id: "ds-desc",
      name: "配角甲",
      description: "星辰徽章刺绣披风",
      items: [makeSheetItem("i-d1", 0, "image", "披风.png")],
    });
    const blockedSheet = makeSheet({
      id: "ds-blocked",
      name: "星辰音频卡",
      description: "",
      items: [makeSheetItem("i-b1", 0, "audio", "声线.wav")],
    });
    let sheetCatalog: DesignSheet[] = [attachedSheet, descMatchSheet, blockedSheet, nameMatchSheet];

    const config = makeConfig({
      revision: 1,
      input_mode: "omni-reference",
      evaluated: makeEvaluatedConfig({
        active_mode: "omni-reference",
        modes: [imageAndTextMode()],
      }),
      references: [
        {
          ...nodeReferenceSlot(
            attachedNode.id,
            attachedNode.current_asset_id,
            "reference",
            makeMediaPreview({ name: "attached.png", mime_type: "image/png" }),
          ),
          id: "slot-attached-node",
        },
        makeSheetSlot("slot-attached-ds", attachedSheet),
      ],
      reference_admission: makeSheetAdmission({ imageUsed: 1, imageLimit: 4 }),
    });

    const bus = installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") {
        const id = String(args[0]);
        return id === attachedNode.id ? attachedNode : makeNode({ id, type: "video" });
      }
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas") {
        return { nodes: [makeCanvasNodeFrom(targetID), makeCanvasNodeFromNode(attachedNode), makeCanvasNodeFromNode(unlinkedNode)] };
      }
      if (method === "Library.ListDesignSheets") {
        listCalls += 1;
        await sheetsGate.promise;
        return structuredClone(sheetCatalog);
      }
      return [];
    });

    const rendered = await render(mountMentionPanel(targetID));
    registerCleanup(settle);
    await waitFor(() => views.size === 1, "editor mounted");
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => dom.getAttribute("aria-disabled") === "false", "config ready");

    // Do not fetch design sheets before `@`
    expect(listCalls).toBe(0);

    await insertAtEnd(view, "@");
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="prompt-mention-design-sheets-loading"]')),
      "design sheets loading row visible",
    );
    expect(listCalls).toBe(1);
    expect(
      document.querySelector('[data-testid="prompt-mention-group-attached"]')?.textContent,
    ).toBe("已挂载参考");
    expect(
      document.querySelector('[data-testid="prompt-mention-group-canvas"]')?.textContent,
    ).toBe("画布节点");
    expect(
      document.querySelector('[data-testid="prompt-mention-group-design-sheets"]')?.textContent,
    ).toBe("设定卡");

    // Live locale switch updates design sheet group header and loading label
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(
      document.querySelector('[data-testid="prompt-mention-group-design-sheets"]')?.textContent,
    ).toBe("Design sheets");
    expect(
      document.querySelector('[data-testid="prompt-mention-design-sheets-loading"]')?.textContent,
    ).toContain("Loading design sheets...");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    await act(async () => {
      sheetsGate.resolve();
      await flushMicrotasks(8);
    });
    await waitFor(() => mentionItems().length === 6, "3 groups populated");

    const allItems = mentionItems();
    // Group order: attached (node, attached sheet) -> canvas_node (unlinkedNode) -> design_sheet (desc, name, blocked)
    expect(allItems.map((el) => el.dataset.source)).toEqual([
      "attached",
      "attached",
      "canvas_node",
      "design_sheet",
      "design_sheet",
      "design_sheet",
    ]);
    // Attached design sheet is NOT repeated in group 3
    expect(
      allItems.filter((el) => el.dataset.source === "design_sheet").map((el) => el.dataset.designSheetId),
    ).toEqual(["ds-desc", "ds-name", "ds-blocked"]);

    // Attached design sheet row & group 3 rows contain zero middle dots and render dimmed incompatible counts
    const attachedSheetRow = allItems[1]!;
    expect(attachedSheetRow.textContent).not.toContain("·");
    expect(
      attachedSheetRow.querySelector('[data-media-kind="video"]')?.getAttribute("data-incompatible"),
    ).toBe("true");
    const nameRow = allItems[4]!;
    expect(nameRow.textContent).not.toContain("·");
    expect(nameRow.textContent).not.toContain("视频");
    expect(
      nameRow.querySelector('[data-media-kind="video"]')?.getAttribute("data-incompatible"),
    ).toBe("true");

    // Filter by "星辰": name match ("星辰主角") ranks before description match ("配角甲"), blocked ("星辰音频卡") is last
    await insertAtEnd(view, "星辰");
    await waitFor(() => mentionItems().length === 4, "filtered to 星辰");
    const filtered = mentionItems();
    expect(filtered.map((el) => el.dataset.designSheetId || el.dataset.nodeId)).toEqual([
      unlinkedNode.id,
      "ds-name",
      "ds-desc",
      "ds-blocked",
    ]);
    expect(filtered[3]?.getAttribute("aria-disabled")).toBe("true");
    expect(filtered[3]?.dataset.blocked).toBe("true");
    expect(filtered[3]?.textContent).toContain("该设定卡在当前输入模式下无兼容媒体或可用特征描述");

    // Keyboard wraps skipping blocked design sheet item
    await pressKey(dom, "ArrowDown");
    await pressKey(dom, "ArrowDown");
    expect(filtered[2]?.dataset.active).toBe("true");
    await pressKey(dom, "ArrowDown");
    expect(filtered[0]?.dataset.active).toBe("true");

    // Filtering to attached-only hides design sheet heading
    await act(async () => {
      view.dispatch(view.state.tr.delete(1, view.state.doc.content.size - 1));
      view.dispatch(view.state.tr.insertText("@已挂载节点", 1));
    });
    await waitFor(() => mentionItems().length === 1, "attached-only match");
    expect(document.querySelector('[data-testid="prompt-mention-group-design-sheets"]')).toBeNull();
    expect(document.querySelector('[data-testid="prompt-mention-group-canvas"]')).toBeNull();

    // Reopen without library event hits cache (still 1 IPC call)
    await act(async () => {
      view.dispatch(view.state.tr.delete(1, view.state.doc.content.size - 1));
      view.dispatch(view.state.tr.insertText("@星辰", 1));
    });
    await waitFor(() => mentionItems().length === 4, "reopened from cache");
    expect(listCalls).toBe(1);

    // Library event invalidates cache and refreshes menu live
    sheetCatalog = [
      attachedSheet,
      { ...nameMatchSheet, name: "新星辰主角" },
      descMatchSheet,
      blockedSheet,
    ];
    await act(async () => {
      bus.emit("resourceChanged", { resource: "library", kind: "updated", id: "ds-name" });
      await flushMicrotasks(8);
    });
    await waitFor(
      () =>
        mentionItems().some(
          (el) => el.dataset.designSheetId === "ds-name" && el.textContent?.includes("新星辰主角"),
        ),
      "refetched after library event",
    );
    expect(listCalls).toBe(2);
  });

  test("pauses draft auto-save during in-flight @ design sheet attach, preserves concurrent typing, awaits generate barrier, and isolates unmount/A->B->A", async () => {
    // 1. Draft pause + concurrent typing + failure recovery
    const clock = installFakeClock();
    const views = captureViews();
    const sheet = makeSheet({
      id: "ds-hero",
      name: "林夏",
      description: "银发红瞳",
      items: [makeSheetItem("i-1", 0, "image", "正视图.png")],
    });
    let config = makeConfig({
      revision: 1,
      input_mode: "omni-reference",
      evaluated: makeEvaluatedConfig({
        active_mode: "omni-reference",
        modes: [imageAndTextMode()],
        can_submit: true,
      }),
      reference_admission: makeSheetAdmission(),
    });
    const draftCalls: PromptToken[][] = [];
    const commitCalls: unknown[][] = [];
    let draftGate: PromiseWithResolvers<NodeConfig> | null = null;
    let attachGate = Promise.withResolvers<{ config: NodeConfig; slot_id: string }>();
    let attachExpectedRevisions: number[] = [];
    let submitCount = 0;

    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas") return { nodes: [] };
      if (method === "Library.ListDesignSheets") return [structuredClone(sheet)];
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as { prompt: PromptToken[]; expected_revision: number };
        draftCalls.push(patch.prompt);
        if (draftGate) return draftGate.promise;
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: patch.prompt,
        };
        return structuredClone(config);
      }
      if (method === "Nodes.AddConfigDesignSheetReference") {
        attachExpectedRevisions.push(Number(args[2]));
        return attachGate.promise;
      }
      if (method === "Nodes.CommitPromptEdit") {
        commitCalls.push(args);
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: args[3] as PromptToken[],
        };
        return structuredClone(config);
      }
      if (method === "Nodes.SubmitNodeTask") {
        submitCount += 1;
        return {};
      }
      return [];
    });

    const rendered = await render(mountMentionPanel("target-ds-inflight"));
    await waitFor(() => views.size === 1, "editor ready");
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => dom.getAttribute("aria-disabled") === "false", "config ready");

    // Queue draft auto-save (rev 1 -> 2), then trigger @林夏 attach (must receive expectedRevision 2!)
    draftGate = Promise.withResolvers<NodeConfig>();
    await insertAtEnd(view, "前文 @林夏");
    await clock.advance(300);
    await flushMicrotasks(3);
    expect(draftCalls).toHaveLength(1);

    await waitFor(() => mentionItems().length === 1, "sheet candidate visible");
    await click(mentionItems()[0]!);
    await act(async () => {
      await flushMicrotasks(4);
    });
    expect(commitCalls).toHaveLength(0);

    // Concurrent typing past 1000ms must NOT fire another draft save while attach is in flight
    await insertAtEnd(view, "微笑");
    await clock.advance(1000);
    await flushMicrotasks(3);
    expect(draftCalls).toHaveLength(1);

    // Generate button waits for attach before readOnly lock or submit
    await click(rendered.byTestID("configuration-generate"));
    await act(async () => {
      await flushMicrotasks(2);
    });
    expect(dom.getAttribute("aria-readonly")).toBe("false");
    expect(submitCount).toBe(0);

    const activeDraftGate = draftGate;
    draftGate = null;
    config = {
      ...config,
      revision: 2,
      expected_revision: 2,
      prompt: promptTokensFromText("前文 @林夏"),
    };
    await act(async () => {
      activeDraftGate.resolve(structuredClone(config));
      await flushMicrotasks(4);
    });
    expect(attachExpectedRevisions).toEqual([2]);

    config = {
      ...config,
      revision: 3,
      expected_revision: 3,
      references: [makeSheetSlot("slot-ds-1", sheet)],
    };
    await act(async () => {
      attachGate.resolve({ config: structuredClone(config), slot_id: "slot-ds-1" });
      await flushMicrotasks(12);
    });

    await waitFor(() => submitCount === 1, "submitted after attach barrier");
    expect(rendered.byTestID("prompt-ref-pill").dataset.slotId).toBe("slot-ds-1");
    expect(view.state.doc.textContent).toBe("前文 微笑");
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0]![3]).toEqual([
      { type: "text", text: "前文 " },
      { type: "ref", slot_id: "slot-ds-1", fallback_label: "林夏" },
      { type: "text", text: "微笑" },
    ]);
    await rendered.unmount();

    // 2. Rapid A -> B -> A during in-flight @ design sheet attach commits detached pill on A without leaking to B
    const configs: Record<string, NodeConfig> = {
      "node-a": makeConfig({
        revision: 1,
        prompt: "甲",
        input_mode: "omni-reference",
        evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
        reference_admission: makeSheetAdmission(),
      }),
      "node-b": makeConfig({
        revision: 1,
        prompt: "乙",
        input_mode: "omni-reference",
        evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
        reference_admission: makeSheetAdmission(),
      }),
    };
    attachGate = Promise.withResolvers<{ config: NodeConfig; slot_id: string }>();
    let attachStarted = false;
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(configs[String(args[0])]!);
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas") return { nodes: [] };
      if (method === "Library.ListDesignSheets") return [structuredClone(sheet)];
      if (method === "Nodes.AddConfigDesignSheetReference") {
        attachStarted = true;
        await attachGate.promise;
        const targetID = String(args[0]);
        configs[targetID] = {
          ...configs[targetID]!,
          revision: configs[targetID]!.revision + 1,
          expected_revision: configs[targetID]!.revision + 1,
          references: [makeSheetSlot("slot-ds-ab", sheet)],
        };
        return { config: structuredClone(configs[targetID]!), slot_id: "slot-ds-ab" };
      }
      if (method === "Nodes.CommitPromptEdit") {
        const targetID = String(args[0]);
        if (Number(args[1]) !== configs[targetID]!.revision) {
          throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        }
        configs[targetID] = {
          ...configs[targetID]!,
          revision: configs[targetID]!.revision + 1,
          expected_revision: configs[targetID]!.revision + 1,
          prompt: args[3] as PromptToken[],
        };
        return structuredClone(configs[targetID]!);
      }
      return [];
    });

    const abRendered = await render(mountMentionPanel("node-a"));
    await waitFor(() => views.size === 2, "ab editor ready");
    const abView = [...views][1]!;
    await waitFor(() => abView.state.doc.textContent === "甲", "node-a loaded");
    await insertAtEnd(abView, " @林夏");
    await waitFor(() => mentionItems().length === 1, "ab candidate ready");
    await click(mentionItems()[0]!);
    await waitFor(() => attachStarted, "ab attach started");
    await abRendered.rerender(mountMentionPanel("node-b"));
    await waitFor(() => abView.state.doc.textContent === "乙", "node-b loaded");
    await abRendered.rerender(mountMentionPanel("node-a"));
    await act(async () => {
      attachGate.resolve({ config: configs["node-a"]!, slot_id: "unused" });
      await flushAllEntityWriters();
      await flushMicrotasks(10);
    });
    await waitFor(
      () => abRendered.queryTestID("prompt-ref-pill")?.dataset.slotId === "slot-ds-ab",
      "node-a reloaded with design sheet pill",
    );
    expect(configs["node-a"]!.prompt).toEqual([
      { type: "text", text: "甲 " },
      { type: "ref", slot_id: "slot-ds-ab", fallback_label: "林夏" },
    ]);
    expect(configs["node-b"]!.prompt).toEqual([{ type: "text", text: "乙" }]);
    await abRendered.unmount();
  });

  test("reuses existing slot only when acceptServerRevision returns true and target sheet exists, keeping conflict guard otherwise", async () => {
    const sheet = makeSheet({
      id: "ds-race",
      name: "林夏",
      items: [makeSheetItem("i-1", 0, "image", "正视图.png")],
    });

    const scenarios = [
      {
        name: "design_sheet_already_referenced with matching prompt reuses slot",
        errorCode: "design_sheet_already_referenced",
        hasTargetSlot: true,
        externalPrompt: null as string | null,
        priorConflict: false,
        wantPill: true,
        wantExpectedRevision: 2,
        wantConflictAfterBlur: false,
      },
      {
        name: "config_revision_conflict with matching prompt and target slot reuses slot",
        errorCode: "config_revision_conflict",
        hasTargetSlot: true,
        externalPrompt: null as string | null,
        priorConflict: false,
        wantPill: true,
        wantExpectedRevision: 2,
        wantConflictAfterBlur: false,
      },
      {
        name: "config_revision_conflict with external prompt rewrite and target slot keeps conflict guard",
        errorCode: "config_revision_conflict",
        hasTargetSlot: true,
        externalPrompt: "外部改动",
        priorConflict: false,
        wantPill: false,
        wantExpectedRevision: 1,
        wantConflictAfterBlur: true,
      },
      {
        name: "config_revision_conflict with matching prompt but missing target slot keeps conflict guard",
        errorCode: "config_revision_conflict",
        hasTargetSlot: false,
        externalPrompt: null as string | null,
        priorConflict: false,
        wantPill: false,
        wantExpectedRevision: 1,
        wantConflictAfterBlur: true,
      },
      {
        name: "design_sheet_already_referenced when session already in revisionConflict keeps conflict guard",
        errorCode: "design_sheet_already_referenced",
        hasTargetSlot: true,
        externalPrompt: null as string | null,
        priorConflict: true,
        wantPill: false,
        wantExpectedRevision: 1,
        wantConflictAfterBlur: true,
      },
    ];

    for (const [index, scenario] of scenarios.entries()) {
      const views = captureViews();
      const nodeID = `target-race-${index}`;
      let config = makeConfig({
        revision: 1,
        prompt: "基线",
        input_mode: "omni-reference",
        evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
        reference_admission: makeSheetAdmission(),
      });
      const commitCalls: unknown[][] = [];
      let failFirstDraft = scenario.priorConflict;

      installMygo(async (method, ...args) => {
        if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Generation.ListModels") return [];
        if (method === "Projects.GetCanvas") return { nodes: [] };
        if (method === "Library.ListDesignSheets") return [structuredClone(sheet)];
        if (method === "Nodes.UpdateNodeConfig") {
          if (failFirstDraft) {
            failFirstDraft = false;
            throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
          }
          const patch = args[1] as { prompt: PromptToken[] };
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: patch.prompt,
          };
          return structuredClone(config);
        }
        if (method === "Nodes.AddConfigDesignSheetReference") {
          config = {
            ...config,
            revision: 2,
            expected_revision: 2,
            prompt: scenario.externalPrompt
              ? promptTokensFromText(scenario.externalPrompt)
              : config.prompt,
            references: scenario.hasTargetSlot ? [makeSheetSlot("slot-existing-ds", sheet)] : [],
          };
          throw new Error(`kurobako_err:{"code":"${scenario.errorCode}"}`);
        }
        if (method === "Nodes.CommitPromptEdit") {
          commitCalls.push(args);
          if (Number(args[1]) !== config.revision) {
            throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
          }
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: args[3] as PromptToken[],
          };
          return structuredClone(config);
        }
        return [];
      });

      const clock = scenario.priorConflict ? installFakeClock() : null;
      const rendered = await render(mountMentionPanel(nodeID));
      await waitFor(() => views.size === 1, `${scenario.name}: editor ready`);
      const view = [...views][0]!;
      const dom = rendered.byTestID("configuration-prompt-input");
      await waitFor(() => view.state.doc.textContent === "基线", `${scenario.name}: loaded`);

      if (scenario.priorConflict && clock) {
        await insertAtEnd(view, " 冲突");
        await clock.advance(300);
        await waitFor(
          () => Boolean(rendered.queryTestID("retry-config-save")),
          `${scenario.name}: prior conflict recorded`,
        );
      }

      await insertAtEnd(view, " @林夏");
      await waitFor(() => mentionItems().length === 1, `${scenario.name}: candidate ready`);
      await click(mentionItems()[0]!);

      if (scenario.wantPill) {
        await waitFor(
          () => rendered.queryTestID("prompt-ref-pill")?.dataset.slotId === "slot-existing-ds",
          `${scenario.name}: pill reused`,
        );
      } else {
        await waitFor(
          () => Boolean(rendered.container.querySelector('[role="alert"]')),
          `${scenario.name}: conflict alert shown`,
        );
        expect(rendered.queryTestID("prompt-ref-pill")).toBeNull();
        expect(view.state.doc.textContent).toContain("@林夏");
      }

      await act(async () => {
        dom.dispatchEvent(new FocusEvent("blur"));
        await flushMicrotasks(8);
      });
      await waitFor(() => commitCalls.length >= 1, `${scenario.name}: commit called`);
      expect(commitCalls[0]![1]).toBe(scenario.wantExpectedRevision);
      if (scenario.wantConflictAfterBlur) {
        await waitFor(
          () => Boolean(rendered.queryTestID("retry-config-save")),
          `${scenario.name}: conflict retry kept`,
        );
      } else {
        await waitFor(
          () => rendered.byTestID("node-configuration-dock").dataset.configDirty === "false",
          `${scenario.name}: clean commit`,
        );
      }
      await rendered.unmount();
    }
  });
});

describe("canvas two-layer undo/redo for @ design sheet attach", () => {
  test("local Ctrl+Z/Ctrl+Shift+Z isolates text and pill keeping mounted slot; project Ctrl+Z/Ctrl+Shift+Z/Ctrl+Y round-trip symmetrically with original slot ID", async () => {
    const views = captureViews();
    const sheet = makeSheet({
      id: "ds-linxia",
      name: "林夏",
      description: "银发红瞳",
      items: [makeSheetItem("i-1", 0, "image", "正视图.png")],
    });
    const nodes = feedbackGraphNodes();
    nodes.find((entry) => entry.node.id === "node-d")!.node.type = "image";
    let config = makeConfig({
      revision: 1,
      prompt: "前文 ",
      input_mode: "omni-reference",
      evaluated: makeEvaluatedConfig({
        active_mode: "omni-reference",
        modes: [imageAndTextMode()],
        can_submit: true,
      }),
      reference_admission: makeSheetAdmission(),
    });

    interface StackEntry {
      kind: "edit_config";
      undo: () => UndoResult;
      redo: () => UndoResult;
    }
    const undoStack: StackEntry[] = [];
    const redoStack: StackEntry[] = [];
    const stackState = () => ({
      project_id: feedbackProject.id,
      can_undo: undoStack.length > 0,
      depth: undoStack.length,
      next_kind: undoStack.at(-1)?.kind,
      can_redo: redoStack.length > 0,
      redo_depth: redoStack.length,
      next_redo_kind: redoStack.at(-1)?.kind,
    });

    const { view: workspace, backend } = await mountFeedbackWorkspace({
      nodes,
      config,
      handleOverride: (method, args) => {
        if (method === "Nodes.GetNodeConfig" && String(args[0]) === "node-d") {
          return { value: structuredClone(config) };
        }
        if (method === "Library.ListDesignSheets") {
          return { value: [structuredClone(sheet)] };
        }
        if (method === "Nodes.AddConfigDesignSheetReference") {
          const targetID = String(args[0]);
          const slotID = "slot-ds-roundtrip";
          const addedSlot = makeSheetSlot(slotID, sheet);
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            references: [...config.references, addedSlot],
          };
          redoStack.length = 0;
          undoStack.push({
            kind: "edit_config",
            undo: () => {
              config = {
                ...config,
                revision: config.revision + 1,
                expected_revision: config.revision + 1,
                references: config.references.filter((slot) => slot.id !== slotID),
              };
              backend.emit("resourceChanged", {
                resource: "node",
                id: targetID,
                kind: "updated",
                revision: config.revision,
              });
              return {
                applied: true,
                kind: "edit_config",
                target_node_id: targetID,
                opens_config: true,
                state: stackState(),
              };
            },
            redo: () => {
              config = {
                ...config,
                revision: config.revision + 1,
                expected_revision: config.revision + 1,
                references: [...config.references, structuredClone(addedSlot)],
              };
              backend.emit("resourceChanged", {
                resource: "node",
                id: targetID,
                kind: "updated",
                revision: config.revision,
              });
              return {
                applied: true,
                kind: "edit_config",
                target_node_id: targetID,
                opens_config: true,
                state: stackState(),
              };
            },
          });
          return { value: { config: structuredClone(config), slot_id: slotID } };
        }
        if (method === "Nodes.CommitPromptEdit") {
          const targetID = String(args[0]);
          const beforePrompt = structuredClone(args[2] as PromptToken[]);
          const afterPrompt = structuredClone(args[3] as PromptToken[]);
          const expectedSheets = new Map(
            config.references
              .filter((slot) => slot.kind === "design_sheet")
              .map((slot) => [slot.id, slot.design_sheet_id]),
          );
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: afterPrompt,
          };
          if (JSON.stringify(beforePrompt) !== JSON.stringify(afterPrompt)) {
            redoStack.length = 0;
            undoStack.push({
              kind: "edit_config",
              undo: () => {
                config = {
                  ...config,
                  revision: config.revision + 1,
                  expected_revision: config.revision + 1,
                  prompt: structuredClone(beforePrompt),
                };
                backend.emit("resourceChanged", {
                  resource: "node",
                  id: targetID,
                  kind: "updated",
                  revision: config.revision,
                });
                return {
                  applied: true,
                  kind: "edit_config",
                  target_node_id: targetID,
                  opens_config: true,
                  state: stackState(),
                };
              },
              redo: () => {
                for (const token of afterPrompt) {
                  if (token.type !== "ref" || !token.slot_id) continue;
                  const match = config.references.find((slot) => slot.id === token.slot_id);
                  if (!match || match.design_sheet_id !== expectedSheets.get(token.slot_id)) {
                    throw new Error("prompt ref design sheet source mismatch on redo");
                  }
                }
                config = {
                  ...config,
                  revision: config.revision + 1,
                  expected_revision: config.revision + 1,
                  prompt: structuredClone(afterPrompt),
                };
                backend.emit("resourceChanged", {
                  resource: "node",
                  id: targetID,
                  kind: "updated",
                  revision: config.revision,
                });
                return {
                  applied: true,
                  kind: "edit_config",
                  target_node_id: targetID,
                  opens_config: true,
                  state: stackState(),
                };
              },
            });
          }
          return { value: structuredClone(config) };
        }
        if (method === "Undo.Undo") {
          const entry = undoStack.pop();
          if (!entry) return { value: { applied: false, state: stackState() } };
          redoStack.push(entry);
          return { value: entry.undo() };
        }
        if (method === "Undo.Redo") {
          const entry = redoStack.pop();
          if (!entry) return { value: { applied: false, state: stackState() } };
          undoStack.push(entry);
          return { value: entry.redo() };
        }
        return undefined;
      },
    });
    registerCleanup(async () => {
      await act(async () => {
        await flushAllEntityWriters().catch(() => {});
      });
    });

    await clickCard("node-d");
    await waitFor(
      () => workspace.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-d",
      "dock open",
    );
    await waitFor(() => views.size >= 1, "editor ready");
    const editor = Array.from(views).at(-1)!;
    const promptDOM = workspace.byTestID("configuration-prompt-input");
    await waitFor(() => editor.state.doc.textContent === "前文 ", "baseline loaded");

    await act(async () => {
      editor.focus();
      const tr = editor.state.tr.insertText("@林夏", editor.state.doc.content.size - 1);
      tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
      editor.dispatch(tr);
    });
    await waitFor(
      () =>
        Boolean(
          document.querySelector(
            '[data-testid="prompt-mention-item"][data-source="design_sheet"][data-design-sheet-id="ds-linxia"]',
          ),
        ),
      "design sheet candidate",
    );
    await click(
      document.querySelector<HTMLButtonElement>(
        '[data-testid="prompt-mention-item"][data-source="design_sheet"][data-design-sheet-id="ds-linxia"]',
      )!,
    );
    await waitFor(
      () => workspace.queryTestID("prompt-ref-pill")?.dataset.slotId === "slot-ds-roundtrip",
      "valid design sheet pill inserted",
    );
    await act(async () => {
      editor.dispatch(editor.state.tr.insertText("微笑", editor.state.doc.content.size - 1));
    });
    expect(editor.state.doc.textContent).toBe("前文 微笑");

    // Local Ctrl+Z inside focused editor: trailing text -> pill (slot stays!) -> @query; never hits project stack
    await pressKey(promptDOM, "z", { ctrlKey: true });
    expect(workspace.queryTestID("prompt-ref-pill")?.dataset.slotId).toBe("slot-ds-roundtrip");
    expect(editor.state.doc.textContent).toBe("前文 ");
    await pressKey(promptDOM, "z", { ctrlKey: true });
    expect(workspace.queryTestID("prompt-ref-pill")).toBeNull();
    expect(editor.state.doc.textContent).toBe("前文 @林夏");
    expect(document.querySelector('[data-slot-id="slot-ds-roundtrip"]')).not.toBeNull();
    expect(undoStack).toHaveLength(1);
    await pressKey(promptDOM, "z", { ctrlKey: true });
    expect(editor.state.doc.textContent).toBe("前文 ");
    expect(undoStack).toHaveLength(1);

    // Local Ctrl+Shift+Z restores @query -> valid pill -> trailing text
    await pressKey(promptDOM, "z", { ctrlKey: true, shiftKey: true });
    await pressKey(promptDOM, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(
      () => workspace.queryTestID("prompt-ref-pill")?.dataset.valid === "true",
      "local redo restored valid pill",
    );
    await pressKey(promptDOM, "z", { ctrlKey: true, shiftKey: true });
    expect(editor.state.doc.textContent).toBe("前文 微笑");

    // Blur to dock -> project undo stack records mount -> prompt edit
    const dock = workspace.byTestID("node-configuration-dock");
    await act(async () => {
      promptDOM.dispatchEvent(new FocusEvent("blur"));
      dock.focus();
      await flushAllEntityWriters();
      await flushMicrotasks(6);
    });
    expect(undoStack).toHaveLength(2);

    // Project Ctrl+Z step 1: revert prompt edit, keep aggregate slot
    await pressKey(dock, "z", { ctrlKey: true });
    await waitFor(
      () => promptTokensPlainText(config.prompt) === "前文 ",
      "project undo step 1 reverted prompt",
    );
    await waitFor(() => !workspace.queryTestID("prompt-ref-pill"), "pill removed");
    expect(document.querySelector('[data-slot-id="slot-ds-roundtrip"]')).not.toBeNull();

    // Project Ctrl+Z step 2: unmount design sheet slot
    await pressKey(dock, "z", { ctrlKey: true });
    await waitFor(
      () => !config.references.some((slot) => slot.id === "slot-ds-roundtrip"),
      "project undo step 2 removed slot",
    );

    // Project Ctrl+Shift+Z step 1: restore aggregate slot with original slot_id
    await pressKey(dock, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(
      () => config.references.some((slot) => slot.id === "slot-ds-roundtrip"),
      "project redo step 1 restored slot",
    );
    expect(workspace.queryTestID("prompt-ref-pill")).toBeNull();

    // Project Ctrl+Y step 2: restore prompt edit with valid capsule bound to original slot_id
    await pressKey(dock, "y", { ctrlKey: true });
    await waitFor(
      () =>
        workspace.queryTestID("prompt-ref-pill")?.dataset.slotId === "slot-ds-roundtrip" &&
        workspace.queryTestID("prompt-ref-pill")?.dataset.valid === "true",
      "project redo Ctrl+Y restored valid pill",
    );
  });
});

function makeCanvasNodeFrom(nodeID: string) {
  return makeCanvasNodeFromNode(makeNode({ id: nodeID, type: "video", name: "当前" }));
}

function makeCanvasNodeFromNode(node: ReturnType<typeof makeNode>) {
  return {
    node,
    x: 0,
    y: 0,
    width: 224,
    height: 126,
    z_index: 1,
    version_count: 0,
    version_previews: [],
  };
}
