import { describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { setLocaleForTest } from "@/lib/i18n";
import { promptTokensFromText, promptTokensPlainText } from "@/lib/promptTokens";
import type { NodeConfig, PromptToken } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import {
  makeCanvasNode,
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
  makeReadyAdmission,
  mentionItems,
  mountMentionPanel,
  settle,
} from "./helpers/mentionLinkHarness";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

describe("NodeConfiguration @ canvas node search, draft pause, and revision guard", () => {
  test("lazy-loads canvas group on @, caches reopen, updates live rename, skips blocked items, passes Enter/Tab on zero selectable, hides headers when empty, handles disabled model, and switches locales", async () => {
    const views = captureViews();
    const targetID = "target-menu";
    let modelStatus: "available" | "disabled" = "available";
    let canvasGetCalls = 0;
    const canvasGate = Promise.withResolvers<void>();
    const linkedSource = makeNode({
      id: "src-attached",
      type: "image",
      name: "已挂载图",
      current_asset_id: "asset-attached",
    });
    const unlinkedImg = makeNode({
      id: "src-unlinked-img",
      type: "image",
      name: "雨夜主角",
      current_asset_id: "asset-img-2",
      media: makeMediaPreview({ name: "雨夜主角", mime_type: "image/png" }),
    });
    const unlinkedVid = makeNode({
      id: "src-unlinked-vid",
      type: "video",
      name: "雨夜视频",
      current_asset_id: "asset-vid-1",
      media: makeMediaPreview({ name: "rain.mp4", mime_type: "video/mp4" }),
    });
    const unlinkedTxt = makeNode({
      id: "src-unlinked-txt",
      type: "text",
      name: "剧本",
      current_asset_id: "asset-txt-1",
      text_body: "雨夜街头对话",
    });
    const emptyTxt = makeNode({
      id: "src-empty-txt",
      type: "text",
      name: "空剧本",
      current_asset_id: "asset-txt-empty",
      text_body: "   ",
    });
    const nodesByID = new Map(
      [linkedSource, unlinkedImg, unlinkedVid, unlinkedTxt, emptyTxt].map((node) => [
        node.id,
        node,
      ]),
    );
    const config = () =>
      makeConfig({
        revision: 1,
        input_mode: "omni-reference",
        evaluated: makeEvaluatedConfig({
          active_mode: "omni-reference",
          modes: [imageAndTextMode()],
          model_status: modelStatus,
          can_submit: modelStatus === "available",
        }),
        references: [
          {
            ...nodeReferenceSlot(
              linkedSource.id,
              linkedSource.current_asset_id,
              "reference",
              makeMediaPreview({ name: "attached.png", mime_type: "image/png" }),
            ),
            id: "slot-attached",
          },
        ],
        reference_admission: makeReadyAdmission({
          imageUsed: 1,
          imageLimit: 4,
          videoAccepted: false,
        }),
      });

    let closeCount = 0;
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") {
        const id = String(args[0]);
        return nodesByID.get(id) ?? makeNode({ id, type: "video" });
      }
      if (method === "Nodes.GetNodeConfig") return structuredClone(config());
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas") {
        canvasGetCalls += 1;
        await canvasGate.promise;
        return {
          nodes: [
            makeCanvasNode({ node: { id: targetID, type: "video", name: "当前" } }),
            makeCanvasNode({ node: linkedSource }),
            makeCanvasNode({ node: unlinkedVid }),
            makeCanvasNode({ node: { ...unlinkedTxt, text_body: "" } }),
            makeCanvasNode({ node: { ...emptyTxt, text_body: "" } }),
            makeCanvasNode({ node: unlinkedImg }),
            makeCanvasNode({ node: { id: "src-empty-img", type: "image", current_asset_id: "" } }),
          ],
        };
      }
      return [];
    });

    function LiveNameHarness() {
      const [liveNames, setLiveNames] = useState<Record<string, string>>({});
      return (
        <>
          <button
            type="button"
            data-testid="rename-trigger"
            onClick={() => setLiveNames({ [unlinkedImg.id]: "黎明主角" })}
          />
          {mountMentionPanel(targetID, {
            close: () => {
              closeCount += 1;
            },
            nameFor: (id) => liveNames[id],
          })}
        </>
      );
    }

    const rendered = await render(<LiveNameHarness />);
    registerCleanup(settle);
    await waitFor(() => views.size === 1, "editor mounted");
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => dom.getAttribute("aria-disabled") === "false", "config loaded");

    // 未输入 @ 前绝不拉取画布候选
    expect(canvasGetCalls).toBe(0);

    await insertAtEnd(view, "@");
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="prompt-mention-canvas-loading"]')),
      "loading indicator shown",
    );
    expect(canvasGetCalls).toBe(1);
    expect(
      document.querySelector('[data-testid="prompt-mention-group-attached"]')?.textContent,
    ).toBe("已挂载参考");
    expect(
      document.querySelector('[data-testid="prompt-mention-group-canvas"]')?.textContent,
    ).toBe("画布节点");
    expect(mentionItems()).toHaveLength(1);

    // 实时双语切换：加载行与分组标题立即切换
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(
      document.querySelector('[data-testid="prompt-mention-group-attached"]')?.textContent,
    ).toBe("Attached references");
    expect(
      document.querySelector('[data-testid="prompt-mention-group-canvas"]')?.textContent,
    ).toBe("Canvas nodes");
    expect(
      document.querySelector('[data-testid="prompt-mention-canvas-loading"]')?.textContent,
    ).toContain("Loading canvas nodes...");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    await act(async () => {
      canvasGate.resolve();
      await flushMicrotasks(6);
    });
    await waitFor(() => mentionItems().length === 4, "canvas group loaded");

    const items = mentionItems();
    expect(items.map((el) => el.dataset.slotId || el.dataset.nodeId)).toEqual([
      "slot-attached",
      unlinkedTxt.id,
      unlinkedImg.id,
      unlinkedVid.id,
    ]);
    // 媒体名与文件名一致时不重复副行，且无「画布节点」冗余副行
    expect(items[2]?.textContent).not.toContain("画布节点");
    expect(items[3]?.getAttribute("aria-disabled")).toBe("true");
    expect(items[3]?.dataset.blocked).toBe("true");
    expect(items[3]?.textContent).toContain("当前输入模式不接受该媒体类型");
    expect(
      items[3]?.querySelector('span[title="当前输入模式不接受该媒体类型"]'),
    ).not.toBeNull();

    // 键盘上下循环跳过阻断项
    await pressKey(dom, "ArrowDown");
    await pressKey(dom, "ArrowDown");
    expect(items[2]?.dataset.active).toBe("true");
    await pressKey(dom, "ArrowDown");
    expect(items[0]?.dataset.active).toBe("true");

    // 仅命中阻断项（0 可选项）：移除 aria-activedescendant，Tab 不拦截，Enter 放行给编辑器换行而非插入胶囊，Escape 关菜单不关面板
    await insertAtEnd(view, "雨夜视频");
    await waitFor(() => mentionItems().length === 1, "filtered to blocked only");
    expect(dom.getAttribute("aria-activedescendant")).toBeNull();
    const paragraphCountBeforeEnter = view.state.doc.childCount;
    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      dom.dispatchEvent(enterEvent);
      dom.dispatchEvent(tabEvent);
    });
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(view.state.doc.childCount).toBe(paragraphCountBeforeEnter + 1);
    expect(rendered.queryTestID("prompt-ref-pill")).toBeNull();
    // 删掉刚插入的换行回到 @雨夜视频 触发态，验证 Escape 关菜单且不冒泡关面板
    await act(async () => {
      view.dispatch(view.state.tr.delete(view.state.doc.content.size - 3, view.state.doc.content.size - 1));
    });
    await waitFor(() => document.querySelector('[data-testid="prompt-mention-menu"]') !== null, "menu still open");
    await pressKey(dom, "Escape");
    await waitFor(
      () => document.querySelector('[data-testid="prompt-mention-menu"]') === null,
      "menu closed on Escape",
    );
    expect(closeCount).toBe(0);

    // 实时改名同步画布候选且再次打开命中缓存零额外 IPC
    await click(rendered.byTestID("rename-trigger"));
    await act(async () => {
      view.dispatch(view.state.tr.delete(1, view.state.doc.content.size - 1));
      view.dispatch(view.state.tr.insertText("@黎明", 1));
    });
    await waitFor(() => mentionItems().length === 1, "live renamed match");
    expect(mentionItems()[0]?.textContent).toContain("黎明主角");
    expect(canvasGetCalls).toBe(1);

    // 无匹配画布节点时省略分组标题
    await act(async () => {
      view.dispatch(view.state.tr.delete(1, view.state.doc.content.size - 1));
      view.dispatch(view.state.tr.insertText("@已挂载", 1));
    });
    await waitFor(() => mentionItems().length === 1, "attached only match");
    expect(document.querySelector('[data-testid="prompt-mention-group-attached"]')).toBeNull();
    expect(document.querySelector('[data-testid="prompt-mention-group-canvas"]')).toBeNull();

    // 模型停用时：已挂载参考仍可选，未连线画布节点转为阻断态
    modelStatus = "disabled";
    await rendered.unmount();
    const disabledRendered = await render(mountMentionPanel(targetID));
    await waitFor(() => views.size === 2, "second editor mounted");
    const disabledView = [...views][1]!;
    await waitFor(
      () =>
        disabledRendered.byTestID("configuration-prompt-input").getAttribute("aria-disabled") ===
        "false",
      "disabled model config loaded",
    );
    await insertAtEnd(disabledView, "@");
    await waitFor(() => mentionItems().length >= 2, "disabled panel mention opened");
    const disabledItems = mentionItems();
    expect(disabledItems[0]?.getAttribute("aria-disabled")).toBeNull();
    expect(
      disabledItems
        .filter((el) => el.dataset.source === "canvas_node")
        .every((el) => el.getAttribute("aria-disabled") === "true"),
    ).toBe(true);
  });

  test("pauses debounced draft writes past 300ms while link is in flight, preserves concurrent typing via tr.mapping, coexists with queued draft, and recovers auto-save on failure", async () => {
    const clock = installFakeClock();
    const views = captureViews();
    const targetID = "target-inflight";
    const srcImg = makeNode({
      id: "src-hero",
      type: "image",
      name: "角色",
      current_asset_id: "asset-hero",
      media: makeMediaPreview({ name: "hero.png", mime_type: "image/png" }),
    });
    let config = makeConfig({
      revision: 1,
      input_mode: "omni-reference",
      evaluated: makeEvaluatedConfig({
        active_mode: "omni-reference",
        modes: [imageAndTextMode()],
      }),
      reference_admission: makeReadyAdmission(),
    });
    const draftCalls: PromptToken[][] = [];
    const commitCalls: unknown[][] = [];
    const linkCallbacks: Array<{ source: string; target: string }> = [];
    let linkGate = Promise.withResolvers<{ config: NodeConfig; slot_id: string }>();
    let failLink = false;
    let draftGate: PromiseWithResolvers<NodeConfig> | null = null;

    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") {
        const id = String(args[0]);
        return id === srcImg.id ? srcImg : makeNode({ id, type: "video" });
      }
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas") {
        return { nodes: [makeCanvasNode({ node: srcImg })] };
      }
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
      if (method === "Nodes.AddPickerNodeReference") {
        if (failLink) {
          await linkGate.promise;
          throw new Error('kurobako_err:{"code":"source_node_empty"}');
        }
        return linkGate.promise;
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
      return [];
    });

    const rendered = await render(
      mountMentionPanel(targetID, {
        onPromptMentionNodeLinked: (source, target) => linkCallbacks.push({ source, target }),
      }),
    );
    await waitFor(() => views.size === 1, "editor ready");
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => dom.getAttribute("aria-disabled") === "false", "config ready");

    // 先触发前置在途草稿（300ms 到期），再触发 @ 建连验证串行共存与修订号推进
    draftGate = Promise.withResolvers<NodeConfig>();
    await insertAtEnd(view, "前文 @角色");
    await clock.advance(300);
    await flushMicrotasks(3);
    expect(draftCalls).toHaveLength(1);

    await act(async () => {
      await flushMicrotasks(6);
    });
    expect(mentionItems()).toHaveLength(1);
    await click(mentionItems()[0]!);
    await act(async () => {
      await flushMicrotasks(4);
    });
    expect(document.querySelector('[data-testid="prompt-mention-menu"]')).toBeNull();
    expect(dom.getAttribute("aria-readonly")).toBe("false");
    expect(commitCalls).toHaveLength(0);

    // 在途期间继续键入，推进 1000ms 不应触发新草稿保存
    await insertAtEnd(view, "继续键入");
    await clock.advance(1000);
    await flushMicrotasks(3);
    expect(draftCalls).toHaveLength(1);

    // 先释放前置草稿（revision 1 -> 2），再释放建连（revision 2 -> 3）
    const activeDraftGate = draftGate;
    draftGate = null;
    config = {
      ...config,
      revision: 2,
      expected_revision: 2,
      prompt: promptTokensFromText("前文 @角色"),
    };
    await act(async () => {
      activeDraftGate.resolve(structuredClone(config));
      await flushMicrotasks(4);
    });
    config = {
      ...config,
      revision: 3,
      expected_revision: 3,
      references: [
        {
          id: "slot-hero",
          kind: "node_reference",
          source_node_id: srcImg.id,
          asset_id: srcImg.current_asset_id,
          role: "reference",
        },
      ],
    };
    await act(async () => {
      linkGate.resolve({ config: structuredClone(config), slot_id: "slot-hero" });
      await flushMicrotasks(10);
    });

    expect(rendered.queryTestID("prompt-ref-pill")).not.toBeNull();
    expect(rendered.byTestID("prompt-ref-pill").dataset.slotId).toBe("slot-hero");
    expect(view.state.doc.textContent).toBe("前文 继续键入");
    expect(linkCallbacks).toEqual([{ source: srcImg.id, target: targetID }]);
    expect(commitCalls).toHaveLength(0);

    // 建连完成后恢复 300ms 草稿自动保存
    await clock.advance(300);
    await flushMicrotasks(4);
    expect(draftCalls).toHaveLength(2);
    expect(draftCalls[1]).toEqual([
      { type: "text", text: "前文 " },
      { type: "ref", slot_id: "slot-hero", fallback_label: "角色" },
      { type: "text", text: "继续键入" },
    ]);

    // 失败场景：保留 @query、显示错误并恢复空闲草稿保存
    const srcFail = makeNode({
      id: "src-fail",
      type: "text",
      name: "坏剧本",
      current_asset_id: "asset-fail",
      text_body: "稍后被清空",
    });
    await rendered.unmount();
    draftCalls.length = 0;
    linkCallbacks.length = 0;
    failLink = true;
    linkGate = Promise.withResolvers<{ config: NodeConfig; slot_id: string }>();
    config = makeConfig({
      revision: 1,
      input_mode: "omni-reference",
      evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
      reference_admission: makeReadyAdmission(),
    });
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode")
        return String(args[0]) === srcFail.id ? srcFail : makeNode({ id: String(args[0]), type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas")
        return { nodes: [makeCanvasNode({ node: { ...srcFail, text_body: "" } })] };
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as { prompt: PromptToken[] };
        draftCalls.push(patch.prompt);
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: patch.prompt,
        };
        return structuredClone(config);
      }
      if (method === "Nodes.AddPickerNodeReference") {
        await linkGate.promise;
        throw new Error('kurobako_err:{"code":"source_node_empty"}');
      }
      return [];
    });
    const failRendered = await render(
      mountMentionPanel("target-fail", {
        onPromptMentionNodeLinked: (source, target) => linkCallbacks.push({ source, target }),
      }),
    );
    await waitFor(() => views.size === 2, "fail editor mounted");
    const failView = [...views][1]!;
    await waitFor(
      () =>
        failRendered.byTestID("configuration-prompt-input").getAttribute("aria-disabled") ===
        "false",
      "fail config ready",
    );
    await insertAtEnd(failView, "@坏剧本");
    await act(async () => {
      await flushMicrotasks(6);
    });
    expect(mentionItems()).toHaveLength(1);
    await click(mentionItems()[0]!);
    await act(async () => {
      linkGate.resolve({ config, slot_id: "never" });
      await flushMicrotasks(8);
    });
    expect(failRendered.container.querySelector('[role="alert"]')).not.toBeNull();
    expect(failView.state.doc.textContent).toBe("@坏剧本");
    expect(failRendered.queryTestID("prompt-ref-pill")).toBeNull();
    expect(linkCallbacks).toEqual([]);
    await clock.advance(300);
    await flushMicrotasks(4);
    expect(draftCalls).toHaveLength(1);
    expect(promptTokensPlainText(draftCalls[0]!)).toBe("@坏剧本");
  });

  test("keeps target panel open with @query, undo history, draft recovery, and live locale error switch on source_node_not_found", async () => {
    const clock = installFakeClock();
    const views = captureViews();
    const targetID = "target-missing-source";
    const srcMissing = makeNode({
      id: "src-deleted",
      type: "image",
      name: "失联角色",
      current_asset_id: "asset-deleted",
    });
    let config = makeConfig({
      revision: 1,
      prompt: "前文 ",
      input_mode: "omni-reference",
      evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
      reference_admission: makeReadyAdmission(),
    });
    const draftCalls: PromptToken[][] = [];
    const linkGate = Promise.withResolvers<void>();
    let closeCount = 0;

    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode")
        return String(args[0]) === srcMissing.id
          ? srcMissing
          : makeNode({ id: String(args[0]), type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas") return { nodes: [makeCanvasNode({ node: srcMissing })] };
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as { prompt: PromptToken[] };
        draftCalls.push(patch.prompt);
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: patch.prompt,
        };
        return structuredClone(config);
      }
      if (method === "Nodes.AddPickerNodeReference") {
        await linkGate.promise;
        throw new Error('kurobako_err:{"code":"source_node_not_found"}');
      }
      return [];
    });

    const rendered = await render(
      mountMentionPanel(targetID, {
        close: () => {
          closeCount += 1;
        },
      }),
    );
    await waitFor(() => views.size === 1, "missing-source editor ready");
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => view.state.doc.textContent === "前文 ", "baseline loaded");

    await insertAtEnd(view, "@失联角色");
    await act(async () => {
      await flushMicrotasks(6);
    });
    expect(mentionItems()).toHaveLength(1);
    await click(mentionItems()[0]!);
    await act(async () => {
      linkGate.resolve();
      await flushMicrotasks(8);
    });

    expect(closeCount).toBe(0);
    expect(rendered.queryTestID("prompt-ref-pill")).toBeNull();
    expect(view.state.doc.textContent).toBe("前文 @失联角色");
    expect(rendered.container.querySelector('[role="alert"]')?.textContent).toContain(
      "来源节点不存在",
    );

    // 在线切换界面语言：已展示的建连报错立即切换为英文
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(rendered.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Source node not found",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    // 局部撤销历史完好保留
    await pressKey(dom, "z", { ctrlKey: true });
    expect(view.state.doc.textContent).toBe("前文 ");
    await pressKey(dom, "z", { ctrlKey: true, shiftKey: true });
    expect(view.state.doc.textContent).toBe("前文 @失联角色");

    // 恢复 300ms 防抖草稿自动保存
    await clock.advance(300);
    await flushMicrotasks(4);
    expect(draftCalls).toHaveLength(1);
    expect(promptTokensPlainText(draftCalls[0]!)).toBe("前文 @失联角色");
  });

  test("suppresses @ menu reopening and lets Enter insert newline while canvas link is in flight", async () => {
    const views = captureViews();
    const targetID = "target-typing-inflight";
    const srcPrimary = makeNode({
      id: "src-role",
      type: "image",
      name: "角色",
      current_asset_id: "asset-role",
    });
    const srcSecondary = makeNode({
      id: "src-role-2",
      type: "image",
      name: "角色二",
      current_asset_id: "asset-role-2",
    });
    let config = makeConfig({
      revision: 1,
      input_mode: "omni-reference",
      evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
      reference_admission: makeReadyAdmission(),
    });
    const linkGate = Promise.withResolvers<{ config: NodeConfig; slot_id: string }>();
    const linkCalls: string[] = [];

    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") {
        const id = String(args[0]);
        if (id === srcPrimary.id) return srcPrimary;
        if (id === srcSecondary.id) return srcSecondary;
        return makeNode({ id, type: "video" });
      }
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas") {
        return { nodes: [makeCanvasNode({ node: srcPrimary }), makeCanvasNode({ node: srcSecondary })] };
      }
      if (method === "Nodes.AddPickerNodeReference") {
        linkCalls.push(String(args[0]));
        return linkGate.promise;
      }
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as { prompt: PromptToken[] };
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: patch.prompt,
        };
        return structuredClone(config);
      }
      return [];
    });

    const rendered = await render(mountMentionPanel(targetID));
    await waitFor(() => views.size === 1, "typing-inflight editor ready");
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => dom.getAttribute("aria-disabled") === "false", "config ready");

    await insertAtEnd(view, "@角色");
    await waitFor(() => mentionItems().length === 2, "two matching candidates");
    await click(mentionItems()[0]!);
    await waitFor(() => linkCalls.length === 1, "link in flight");
    expect(document.querySelector('[data-testid="prompt-mention-menu"]')).toBeNull();

    // 在途期间继续键入匹配字符「二」使 @角色二 仍命中候选，菜单须保持关闭且 Enter 正常换行
    await insertAtEnd(view, "二");
    await act(async () => {
      await flushMicrotasks(4);
    });
    expect(document.querySelector('[data-testid="prompt-mention-menu"]')).toBeNull();

    const paragraphsBefore = view.state.doc.childCount;
    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      dom.dispatchEvent(enterEvent);
      dom.dispatchEvent(tabEvent);
    });
    // ProseMirror 自身 splitBlock 会 preventDefault；这里核验 @ 菜单未吞掉 Enter/Tab 且已插入新段落
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(view.state.doc.childCount).toBe(paragraphsBefore + 1);
    await insertAtEnd(view, "换行后");
    expect(document.querySelector('[data-testid="prompt-mention-menu"]')).toBeNull();

    config = {
      ...config,
      revision: 2,
      expected_revision: 2,
      references: [
        {
          id: "slot-role",
          kind: "node_reference",
          source_node_id: srcPrimary.id,
          asset_id: srcPrimary.current_asset_id,
          role: "reference",
        },
      ],
    };
    await act(async () => {
      linkGate.resolve({ config: structuredClone(config), slot_id: "slot-role" });
      await flushMicrotasks(10);
    });

    expect(linkCalls).toEqual([srcPrimary.id]);
    expect(rendered.byTestID("prompt-ref-pill").dataset.slotId).toBe("slot-role");
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.doc.child(0).textContent).toBe("二");
    expect(view.state.doc.child(0).firstChild?.type.name).toBe("promptRef");
    expect(view.state.doc.child(0).firstChild?.attrs.slotId).toBe("slot-role");
    expect(view.state.doc.child(1).textContent).toBe("换行后");
  });

  test("reuses existing slot on node_already_referenced without callback and preserves revision conflict guard on external rewrite", async () => {
    for (const scenario of [
      {
        name: "already referenced matching prompt advances revision without link callback",
        nodeID: "target-reuse-ok",
        duplicate: true,
        externalPrompt: null as string | null,
        wantExpectedRevision: 2,
        wantConflict: false,
        wantCallbackCount: 0,
      },
      {
        name: "normal link with external rewrite keeps old revision for conflict guard",
        nodeID: "target-conflict-normal",
        duplicate: false,
        externalPrompt: "外部改动",
        wantExpectedRevision: 1,
        wantConflict: true,
        wantCallbackCount: 1,
      },
      {
        name: "already referenced with external rewrite keeps old revision for conflict guard",
        nodeID: "target-conflict-reuse",
        duplicate: true,
        externalPrompt: "外部改动",
        wantExpectedRevision: 1,
        wantConflict: true,
        wantCallbackCount: 0,
      },
    ]) {
      const views = captureViews();
      const srcImg = makeNode({
        id: `src-${scenario.nodeID}`,
        type: "image",
        name: "主角",
        current_asset_id: "asset-1",
      });
      let config = makeConfig({
        revision: 1,
        prompt: "基线",
        input_mode: "omni-reference",
        evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
        reference_admission: makeReadyAdmission(),
      });
      const callbacks: Array<{ source: string; target: string }> = [];
      const commitCalls: unknown[][] = [];

      installMygo(async (method, ...args) => {
        if (method === "Nodes.GetNode")
          return String(args[0]) === srcImg.id ? srcImg : makeNode({ id: String(args[0]), type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Generation.ListModels") return [];
        if (method === "Projects.GetCanvas") return { nodes: [makeCanvasNode({ node: srcImg })] };
        if (method === "Nodes.AddPickerNodeReference") {
          config = {
            ...config,
            revision: 2,
            expected_revision: 2,
            prompt: scenario.externalPrompt
              ? promptTokensFromText(scenario.externalPrompt)
              : config.prompt,
            references: [
              {
                id: "slot-existing",
                kind: "node_reference",
                source_node_id: srcImg.id,
                asset_id: "asset-1",
                role: "reference",
              },
            ],
          };
          if (scenario.duplicate) {
            throw new Error('kurobako_err:{"code":"node_already_referenced"}');
          }
          return { config: structuredClone(config), slot_id: "slot-existing" };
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

      const rendered = await render(
        mountMentionPanel(scenario.nodeID, {
          onPromptMentionNodeLinked: (source, target) => callbacks.push({ source, target }),
        }),
      );
      await waitFor(() => views.size === 1, `${scenario.name}: editor ready`);
      const view = [...views][0]!;
      const dom = rendered.byTestID("configuration-prompt-input");
      await waitFor(() => view.state.doc.textContent === "基线", `${scenario.name}: loaded`);
      await insertAtEnd(view, " @主角");
      await waitFor(() => mentionItems().length === 1, `${scenario.name}: candidate`);
      await click(mentionItems()[0]!);
      await waitFor(() => Boolean(rendered.queryTestID("prompt-ref-pill")), `${scenario.name}: pill`);
      expect(rendered.byTestID("prompt-ref-pill").dataset.slotId).toBe("slot-existing");
      expect(callbacks).toHaveLength(scenario.wantCallbackCount);

      await act(async () => {
        dom.dispatchEvent(new FocusEvent("blur"));
        await flushMicrotasks(6);
      });
      await waitFor(() => commitCalls.length >= 1, `${scenario.name}: commit called`);
      expect(commitCalls).toHaveLength(1);
      expect(commitCalls[0]![1]).toBe(scenario.wantExpectedRevision);
      if (scenario.wantConflict) {
        await waitFor(
          () => Boolean(rendered.queryTestID("retry-config-save")),
          `${scenario.name}: conflict retry`,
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
