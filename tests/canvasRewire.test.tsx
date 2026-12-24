import { act } from "react";
import { describe, expect, test } from "bun:test";
import type { CanvasNode, RewireNodeReferencesResult, RewirePreview } from "@/mygo";
import { registerEntityFlusher } from "@/api/useEntityWriter";
import { canvasStore } from "@/features/canvas/canvasStore";
import { createDeferred } from "@/lib/asyncQueue";
import { setLocaleForTest } from "@/lib/i18n";
import {
  cardElement,
  chooseVisibility,
  clickCard,
  dispatchMouse,
  edgeClasses,
  edgeElement,
  flushResizeObservers,
  handleElement,
  mockReducedMotion,
  prepareCanvasFeedbackTestEnvironment,
  renderedEdgeIDs,
} from "./helpers/canvasConnectionFeedback";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { dispatchPointer, flushMicrotasks, setInput, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeConfig, makeProject } from "./helpers/factories";
import { installFakeClock } from "./helpers/fakeTimers";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
prepareCanvasFeedbackTestEnvironment();
const project = makeProject({ name: "批量改接" });

type Rect = { left: number; top: number; width: number; height: number };

const LAYOUT: Record<string, Rect> = {
  "node-a": { left: 60, top: 120, width: 224, height: 126 },
  "node-b": { left: 60, top: 360, width: 224, height: 126 },
  "node-v": { left: 360, top: 480, width: 224, height: 126 },
  "node-idle": { left: 360, top: 620, width: 224, height: 126 },
  "node-t1": { left: 560, top: 80, width: 224, height: 126 },
  "node-t2": { left: 560, top: 260, width: 224, height: 126 },
};
const HANDLE_SIZE = 9;
let pointerSeq = 100;

function asDOMRect(rect: Rect): DOMRect {
  return {
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  } as DOMRect;
}

function contains(rect: Rect, clientX: number, clientY: number): boolean {
  return (
    clientX >= rect.left &&
    clientX <= rect.left + rect.width &&
    clientY >= rect.top &&
    clientY <= rect.top + rect.height
  );
}

function handleRect(nodeID: string, handleType: "source" | "target"): Rect {
  const rect = LAYOUT[nodeID]!;
  const centerX = handleType === "source" ? rect.left + rect.width : rect.left;
  const centerY = rect.top + rect.height / 2;
  return {
    left: centerX - HANDLE_SIZE / 2,
    top: centerY - HANDLE_SIZE / 2,
    width: HANDLE_SIZE,
    height: HANDLE_SIZE,
  };
}

function cardCenter(nodeID: string): { clientX: number; clientY: number } {
  const rect = LAYOUT[nodeID]!;
  return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
}

function handleCenter(
  nodeID: string,
  handleType: "source" | "target",
): { clientX: number; clientY: number } {
  const rect = handleRect(nodeID, handleType);
  return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
}

function installCanvasGeometry(): void {
  const root = document.querySelector<HTMLElement>(".react-flow")!;
  const pane = document.querySelector<HTMLElement>(".react-flow__pane")!;
  root.getBoundingClientRect = () => asDOMRect({ left: 0, top: 0, width: 1200, height: 860 });
  pane.getBoundingClientRect = () => asDOMRect({ left: 0, top: 0, width: 1200, height: 860 });

  const hitList: Array<{ element: Element; rect: Rect; priority: number }> = [
    { element: root, rect: { left: 0, top: 0, width: 1200, height: 860 }, priority: -2 },
    { element: pane, rect: { left: 0, top: 0, width: 1200, height: 860 }, priority: -1 },
  ];
  for (const [nodeID, rect] of Object.entries(LAYOUT)) {
    const nodeEl = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"]`);
    if (!nodeEl) continue;
    const card = cardElement(nodeID);
    const source = handleElement(nodeID, "source");
    const target = handleElement(nodeID, "target");
    nodeEl.getBoundingClientRect = () => asDOMRect(rect);
    card.getBoundingClientRect = () => asDOMRect(rect);
    const sourceRect = handleRect(nodeID, "source");
    const targetRect = handleRect(nodeID, "target");
    source.getBoundingClientRect = () => asDOMRect(sourceRect);
    target.getBoundingClientRect = () => asDOMRect(targetRect);
    hitList.push(
      { element: nodeEl, rect, priority: 1 },
      { element: card, rect, priority: 2 },
      { element: source, rect: sourceRect, priority: 3 },
      { element: target, rect: targetRect, priority: 3 },
    );
  }
  hitList.sort((lhs, rhs) => rhs.priority - lhs.priority);
  document.elementsFromPoint = (clientX, clientY) =>
    hitList.filter(({ rect }) => contains(rect, clientX, clientY)).map(({ element }) => element);
  document.elementFromPoint = (clientX, clientY) =>
    hitList.find(({ rect }) => contains(rect, clientX, clientY))?.element ?? null;
}

function buildGraphNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: { id: "node-a", name: "角色图A", type: "image" },
      x: 60,
      y: 120,
      z_index: 1,
    }),
    makeCanvasNode({
      node: {
        id: "node-b",
        name: "角色图B",
        type: "image",
        node_references: [{ source_node_id: "node-a", source_type: "image", current_asset_id: "" }],
      },
      x: 60,
      y: 360,
      z_index: 2,
    }),
    makeCanvasNode({
      node: { id: "node-v", name: "参考视频V", type: "video" },
      x: 360,
      y: 480,
      z_index: 3,
    }),
    makeCanvasNode({
      node: { id: "node-idle", name: "空闲图", type: "image" },
      x: 360,
      y: 620,
      z_index: 4,
    }),
    makeCanvasNode({
      node: {
        id: "node-t1",
        name: "镜头1",
        type: "image",
        node_references: [{ source_node_id: "node-a", source_type: "image", current_asset_id: "" }],
      },
      x: 560,
      y: 80,
      z_index: 5,
    }),
    makeCanvasNode({
      node: {
        id: "node-t2",
        name: "镜头2",
        type: "image",
        node_references: [
          { source_node_id: "node-a", source_type: "image", current_asset_id: "" },
          { source_node_id: "node-b", source_type: "image", current_asset_id: "" },
        ],
      },
      x: 560,
      y: 260,
      z_index: 6,
    }),
  ];
}

function defaultPreview(): RewirePreview {
  return {
    from_source_id: "node-a",
    from_source_type: "image",
    outgoing_target_ids: ["node-b", "node-t1", "node-t2"],
    compatible_target_ids_by_kind: {
      text: [],
      image: ["node-b", "node-t1", "node-t2"],
      video: ["node-t1"],
      audio: [],
    },
  };
}

async function mountRewireWorkspace(
  override?: (
    method: string,
    args: unknown[],
    state: {
      getNodes: () => CanvasNode[];
      setNodes: (next: CanvasNode[]) => void;
    },
  ) => unknown | Promise<unknown>,
) {
  let nodes = buildGraphNodes();
  const state = {
    getNodes: () => nodes,
    setNodes: (next: CanvasNode[]) => {
      nodes = next;
    },
  };
  let undoSnapshot: CanvasNode[] | null = null;
  let redoSnapshot: CanvasNode[] | null = null;
  const backend = createWorkspaceBackend({
    project,
    nodes,
    handle: async (method, args) => {
      const custom = await override?.(method, args, state);
      if (custom !== undefined) {
        return typeof custom === "object" && custom !== null && "value" in custom
          ? (custom as { value: unknown }).value
          : custom;
      }
      if (method === "Projects.GetCanvas") {
        return { project, nodes: structuredClone(nodes) };
      }
      if (method === "Nodes.ListNodeVersions") return [];
      if (method === "Nodes.GetNodeConfig" || method === "Nodes.UpdateNodeConfig" || method === "Nodes.CommitPromptEdit") {
        return makeConfig();
      }
      if (method === "Nodes.PreviewRewireNodeReferences") return defaultPreview();
      if (method === "Nodes.RewireNodeReferences") {
        const [fromID, toID] = args as [string, string];
        undoSnapshot = structuredClone(nodes);
        const rewired: string[] = [];
        const skipped: Array<{ target_node_id: string; reason: string }> = [];
        nodes = nodes.map((entry) => {
          const refs = entry.node.node_references ?? [];
          if (!refs.some((ref) => ref.source_node_id === fromID)) return entry;
          if (entry.node.id === toID) {
            skipped.push({ target_node_id: entry.node.id, reason: "self_target" });
            return entry;
          }
          if (refs.some((ref) => ref.source_node_id === toID)) {
            skipped.push({ target_node_id: entry.node.id, reason: "already_connected" });
            return entry;
          }
          rewired.push(entry.node.id);
          return {
            ...entry,
            node: {
              ...entry.node,
              node_references: refs.map((ref) =>
                ref.source_node_id === fromID ? { ...ref, source_node_id: toID } : ref,
              ),
            },
          };
        });
        redoSnapshot = structuredClone(nodes);
        return {
          from_source_id: fromID,
          to_source_id: toID,
          rewired_target_ids: rewired,
          skipped_targets: skipped,
        } satisfies RewireNodeReferencesResult;
      }
      if (method === "Undo.Undo" && undoSnapshot) {
        nodes = structuredClone(undoSnapshot);
        return {
          applied: true,
          kind: "rewire_references",
          target_node_id: "node-a",
          opens_config: false,
          state: { project_id: project.id, can_undo: false, depth: 0, can_redo: true, redo_depth: 1 },
        };
      }
      if (method === "Undo.Redo" && redoSnapshot) {
        nodes = structuredClone(redoSnapshot);
        return {
          applied: true,
          kind: "rewire_references",
          target_node_id: "node-b",
          opens_config: false,
          state: { project_id: project.id, can_undo: true, depth: 1, can_redo: false, redo_depth: 0 },
        };
      }
      return undefined;
    },
  });
  const view = await mountWorkspace({ mygo: backend.mygo, project });
  await waitFor(() => Boolean(document.querySelector('[data-id="node-t2"]')), "canvas mounted");
  installCanvasGeometry();
  await flushResizeObservers();
  await waitFor(() => Boolean(edgeElement("node-a->node-t1")), "edges mounted");
  return { backend, view, state };
}

async function clickConnect(sourceID: string, targetID: string): Promise<void> {
  const source = handleElement(sourceID, "source");
  const target = handleElement(targetID, "target");
  const start = handleCenter(sourceID, "source");
  const end = handleCenter(targetID, "target");
  await dispatchPointer(source, "pointerdown", { button: 0, buttons: 1, pointerId: pointerSeq++, ...start });
  await dispatchPointer(window, "pointerup", { button: 0, ...start });
  await dispatchMouse(source, "click", { x: start.clientX, y: start.clientY }, { button: 0 });
  await dispatchMouse(target, "click", { x: end.clientX, y: end.clientY }, { button: 0 });
}

async function beginShiftRewire(nodeID: string) {
  const handle = handleElement(nodeID, "source");
  const start = handleCenter(nodeID, "source");
  const pointerId = pointerSeq++;
  await dispatchPointer(handle, "pointerdown", {
    button: 0,
    buttons: 1,
    shiftKey: true,
    pointerId,
    ...start,
  });
  return { handle, start, pointerId };
}

describe("canvas Shift batch rewire integration", () => {
  test("same-type rewire previews immediately, keeps panel/selection, re-renders partial skip notice across locales, and supports Undo/Redo", async () => {
    const previewGate = createDeferred<RewirePreview>();
    const { backend, view } = await mountRewireWorkspace(async (method) => {
      if (method === "Nodes.PreviewRewireNodeReferences") {
        return { value: await previewGate.promise };
      }
      return undefined;
    });

    await clickCard("node-t1");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-t1",
      "node-t1 dock open",
    );

    const { pointerId } = await beginShiftRewire("node-a");
    await waitFor(() => Boolean(view.queryTestID("canvas-rewire-wire")), "rewire overlay visible");
    expect(view.queryTestID("canvas-rewire-pill")?.textContent).toBe("3");
    expect(edgeClasses("node-a->node-b")).toContain("is-rewire-source-dimmed");
    expect(edgeClasses("node-a->node-t1")).toContain("is-rewire-source-dimmed");
    expect(edgeClasses("node-a->node-t2")).toContain("is-rewire-source-dimmed");

    // 拖拽途中松开 Shift 仍保持改接态，同类目标 node-b 无需等待预览即刻高亮并展示 1/3
    const bCenter = cardCenter("node-b");
    await dispatchPointer(window, "pointermove", { buttons: 1, shiftKey: false, pointerId, ...bCenter });
    await waitFor(
      () => cardElement("node-b").getAttribute("data-connection-target") === "true",
      "same-type instant highlight",
    );
    expect(handleElement("node-b", "source").getAttribute("data-connection-snap")).toBe("true");
    expect(view.queryTestID("canvas-rewire-pill")?.getAttribute("data-snap")).toBe("true");
    expect(view.queryTestID("canvas-rewire-pill")?.textContent).toBe("1/3");
    expect(document.querySelectorAll('[data-testid="canvas-rewire-wire-path"]')).toHaveLength(1);
    expect(edgeClasses("node-a->node-t1")).toContain("is-rewire-source-dimmed");
    expect(edgeClasses("node-a->node-b")).not.toContain("is-rewire-source-dimmed");
    expect(edgeClasses("node-a->node-t2")).not.toContain("is-rewire-source-dimmed");

    await dispatchPointer(window, "pointerup", { button: 0, shiftKey: false, pointerId, ...bCenter });
    previewGate.resolve(defaultPreview());

    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences"),
      "rewire IPC called",
    );
    expect(backend.calls.find((call) => call.method === "Nodes.RewireNodeReferences")?.args).toEqual([
      "node-a",
      "node-b",
    ]);
    await waitFor(
      () => (view.queryTestID("canvas-notice")?.textContent ?? "").includes("已改接 1 条连线，保留 2 条原连线"),
      "partial skip zh notice",
    );
    expect(view.queryTestID("node-configuration-dock")?.dataset.nodeId).toBe("node-t1");
    expect(view.queryTestID("canvas-error")).toBeNull();

    // 轻提示存续期间切换语言实时重渲染
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.queryTestID("canvas-notice")?.textContent).toContain(
      "Rewired 1 link; kept 2 original links",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    // 关闭面板后执行一步撤销 / 重做
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(
      () => (view.queryTestID("canvas-notice")?.textContent ?? "").includes("已撤销：角色图A · 批量改接连线"),
      "undo rewire notice",
    );
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      () => (view.queryTestID("canvas-notice")?.textContent ?? "").includes("已重做：角色图B · 批量改接连线"),
      "redo rewire notice",
    );
  });

  test("cross-type preview upgrades pending hover when resolved and degrades to backend authority when preview fails", async () => {
    const previewGate = createDeferred<RewirePreview>();
    let failPreview = false;
    const { view, backend } = await mountRewireWorkspace(async (method, args) => {
      if (method === "Nodes.PreviewRewireNodeReferences") {
        if (failPreview) throw new Error("preview failed");
        return { value: await previewGate.promise };
      }
      if (method === "Nodes.RewireNodeReferences" && failPreview) {
        const [fromID, toID] = args as [string, string];
        return {
          value: {
            from_source_id: fromID,
            to_source_id: toID,
            rewired_target_ids: [],
            skipped_targets: [
              { target_node_id: "node-t1", reason: "incompatible_slot" },
              { target_node_id: "node-t2", reason: "incompatible_slot" },
            ],
          } satisfies RewireNodeReferencesResult,
        };
      }
      return undefined;
    });

    // 预览尚在途：悬停跨类型 node-v 不提前磁吸高亮或虚报数量
    const first = await beginShiftRewire("node-a");
    const vCenter = cardCenter("node-v");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: first.pointerId, ...vCenter });
    await waitFor(() => Boolean(view.queryTestID("canvas-rewire-wire")), "pending rewire overlay");
    expect(cardElement("node-v").getAttribute("data-connection-target")).toBeNull();
    expect(handleElement("node-v", "source").getAttribute("data-connection-snap")).toBeNull();
    expect(view.queryTestID("canvas-rewire-pill")?.textContent).toBe("3");

    // 预览返回后立即升为 ready 并贴合高亮
    await act(async () => {
      previewGate.resolve(defaultPreview());
    });
    await waitFor(
      () => cardElement("node-v").getAttribute("data-connection-target") === "true",
      "cross-type upgraded after preview",
    );
    expect(view.queryTestID("canvas-rewire-pill")?.textContent).toBe("1/3");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await waitFor(() => !view.queryTestID("canvas-rewire-wire"), "cancelled first drag");

    // 预览失败降级态：不弹红错、悬停不高亮，松手直交后端裁决并展示动态双语零改接原因轻提示
    failPreview = true;
    const second = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: second.pointerId, ...vCenter });
    await flushMicrotasks(4);
    expect(view.queryTestID("canvas-error")).toBeNull();
    expect(cardElement("node-v").getAttribute("data-connection-target")).toBeNull();
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: second.pointerId, ...vCenter });
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences"),
      "fallback backend call",
    );
    await waitFor(
      () => (view.queryTestID("canvas-notice")?.textContent ?? "").includes("未改接连线：下游节点均不兼容该源类型"),
      "zero rewire notice",
    );
    expect(view.queryTestID("canvas-error")).toBeNull();
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.queryTestID("canvas-notice")?.textContent).toContain(
      "No links rewired: no downstream node accepts this source type",
    );
  });

  test("flushes uncommitted config across latest outgoing targets before rewiring and aborts when flush fails", async () => {
    const order: string[] = [];
    let failFlush = false;
    const previewGate = createDeferred<RewirePreview>();
    const { backend, view } = await mountRewireWorkspace(async (method) => {
      if (method === "Nodes.PreviewRewireNodeReferences") {
        return { value: await previewGate.promise };
      }
      if (method === "Nodes.CommitPromptEdit") {
        order.push("CommitPromptEdit");
        if (failFlush) throw new Error("提示词写入失败");
        return { value: makeConfig() };
      }
      if (method === "Nodes.RewireNodeReferences") {
        order.push("RewireNodeReferences");
        return undefined;
      }
      return undefined;
    });

    await clickCard("node-t1");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-t1",
      "node-t1 dock open",
    );
    const promptInput = view.byTestID<
      HTMLElement & {
        editor?: { commands: { setContent: (doc: unknown, options: { emitUpdate: boolean }) => void } };
      }
    >("configuration-prompt-input");
    await act(async () => {
      promptInput.editor!.commands.setContent(
        { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "未保存草稿" }] }] },
        { emitUpdate: true },
      );
    });

    // 预览仍在途时直接松手到 node-v：必须先冲刷候选目标配置再提交改接；冲刷失败须中止
    failFlush = true;
    const dragFail = await beginShiftRewire("node-a");
    const vCenter = cardCenter("node-v");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: dragFail.pointerId, ...vCenter });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: dragFail.pointerId, ...vCenter });
    await waitFor(() => Boolean(view.queryTestID("canvas-error")), "flush failure surfaced");
    expect(backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences")).toBe(false);

    // 冲刷恢复后再次提交：严格先 CommitPromptEdit 再 RewireNodeReferences
    order.length = 0;
    failFlush = false;
    const dragOk = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: dragOk.pointerId, ...vCenter });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: dragOk.pointerId, ...vCenter });
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences"),
      "rewire committed after flush",
    );
    expect(order).toEqual(["CommitPromptEdit", "RewireNodeReferences"]);
    previewGate.resolve(defaultPreview());
  });

  test("gesture mutex suppresses synthetic handle clicks on tap and post-Escape release, while leaving ordinary click-connect and zero-edge drag intact", async () => {
    const { backend, view } = await mountRewireWorkspace();

    // 1. Shift 轻点（位移 <= 5px）及紧随合成 click 不触发 connectOnClick 或创建菜单
    const tap = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: tap.pointerId, ...tap.start });
    await dispatchMouse(tap.handle, "click", { x: tap.start.clientX, y: tap.start.clientY }, { button: 0 });
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-wire-create-menu")).toBeNull();
    expect(backend.calls.some((call) => call.method === "Nodes.AddNodeReference")).toBe(false);
    expect(backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences")).toBe(false);

    // 2. Escape 取消后移回原端口松手并派发合成 click 同样被抑制，面板与选区保持不变
    await clickCard("node-t1");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-t1",
      "dock open before escape",
    );
    const escaped = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: escaped.pointerId, clientX: 400, clientY: 200 });
    await waitFor(() => Boolean(view.queryTestID("canvas-rewire-wire")), "rewire started");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await waitFor(() => !view.queryTestID("canvas-rewire-wire"), "rewire cancelled by Escape");
    expect(view.queryTestID("node-configuration-dock")?.dataset.nodeId).toBe("node-t1");
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: escaped.pointerId, ...escaped.start });
    await dispatchMouse(escaped.handle, "click", { x: escaped.start.clientX, y: escaped.start.clientY }, { button: 0 });

    // 3. 紧接着不按 Shift 的普通点击连线立即可用
    await clickConnect("node-idle", "node-v");
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.AddNodeReference"),
      "ordinary click-connect works immediately",
    );

    // 4. 0 出边节点按住 Shift 起拖不进入批量改接
    const zeroEdge = await beginShiftRewire("node-t1");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: zeroEdge.pointerId, clientX: 700, clientY: 400 });
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-rewire-wire")).toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });

    // 5. Space（保持 Shift 按下）取消改接并激活临时抓手；blank 释放不弹建节点菜单
    const spaceDrag = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, shiftKey: true, pointerId: spaceDrag.pointerId, clientX: 400, clientY: 200 });
    await waitFor(() => Boolean(view.queryTestID("canvas-rewire-wire")), "rewire active before Space");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", shiftKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => !view.queryTestID("canvas-rewire-wire"), "rewire cancelled by Space");
    expect(canvasStore.getState().spacePanActive).toBe(true);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true }));
    });
    expect(canvasStore.getState().spacePanActive).toBe(false);

    const blankDrag = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: blankDrag.pointerId, clientX: 900, clientY: 700 });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: blankDrag.pointerId, clientX: 900, clientY: 700 });
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-wire-create-menu")).toBeNull();

    // 6. pointercancel 与 window blur 均无痕清理且零写入
    const cancelDrag = await beginShiftRewire("node-a");
    await waitFor(() => Boolean(view.queryTestID("canvas-rewire-wire")), "rewire active before pointercancel");
    await dispatchPointer(window, "pointercancel", { pointerId: cancelDrag.pointerId });
    await waitFor(() => !view.queryTestID("canvas-rewire-wire"), "rewire cancelled by pointercancel");

    await beginShiftRewire("node-a");
    await waitFor(() => Boolean(view.queryTestID("canvas-rewire-wire")), "rewire active before blur");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => !view.queryTestID("canvas-rewire-wire"), "rewire cancelled by blur");
    expect(backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences")).toBe(false);
  });

  test("full success finishes silently and ignores stale preview responses from cancelled drags", async () => {
    const stalePreview = createDeferred<RewirePreview>();
    let previewCallCount = 0;
    const { backend, view } = await mountRewireWorkspace(async (method, args) => {
      if (method === "Nodes.PreviewRewireNodeReferences") {
        previewCallCount += 1;
        if (previewCallCount === 1) return { value: await stalePreview.promise };
        return {
          value: {
            ...defaultPreview(),
            compatible_target_ids_by_kind: {
              text: [],
              image: ["node-b", "node-t1", "node-t2"],
              video: ["node-b", "node-t1", "node-t2"],
              audio: [],
            },
          },
        };
      }
      if (method === "Nodes.RewireNodeReferences") {
        const [fromID, toID] = args as [string, string];
        return {
          value: {
            from_source_id: fromID,
            to_source_id: toID,
            rewired_target_ids: ["node-b", "node-t1", "node-t2"],
            skipped_targets: [],
          } satisfies RewireNodeReferencesResult,
        };
      }
      return undefined;
    });

    const first = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: first.pointerId, ...cardCenter("node-v") });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await waitFor(() => !view.queryTestID("canvas-rewire-wire"), "first drag cancelled");

    const second = await beginShiftRewire("node-a");
    const vCenter = cardCenter("node-v");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: second.pointerId, ...vCenter });
    await waitFor(
      () => cardElement("node-v").getAttribute("data-connection-target") === "true",
      "second preview loaded",
    );
    expect(view.queryTestID("canvas-rewire-pill")?.textContent).toBe("3");
    // 旧请求迟到返回 video: ["node-t1"]，不得覆盖当前拖线的 3 条兼容结果
    await act(async () => {
      stalePreview.resolve(defaultPreview());
    });
    await flushMicrotasks(4);
    expect(cardElement("node-v").getAttribute("data-connection-target")).toBe("true");
    expect(view.queryTestID("canvas-rewire-pill")?.textContent).toBe("3");

    await dispatchPointer(window, "pointerup", { button: 0, pointerId: second.pointerId, ...vCenter });
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences"),
      "full rewire committed",
    );
    await flushMicrotasks(4);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(view.queryTestID("canvas-error")).toBeNull();
  });

  test("hidden visibility mode allows Shift rewire start with feedback reveal, holds dragToken until reload, and echoes new edges for 1200ms + 150ms", async () => {
    const clock = installFakeClock(150);
    const reloadGate = createDeferred<CanvasNode[]>();
    let gateNextReload = false;
    const { backend, view, state } = await mountRewireWorkspace(async (method) => {
      if (method === "Projects.GetCanvas" && gateNextReload) {
        gateNextReload = false;
        return { value: { project, nodes: await reloadGate.promise } };
      }
      return undefined;
    });

    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "edges hidden");

    const drag = await beginShiftRewire("node-a");
    await waitFor(() => Boolean(edgeElement("node-a->node-t1")), "source edges revealed during hidden drag");
    expect(edgeClasses("node-a->node-t1")).toContain("is-connection-feedback");
    expect(edgeClasses("node-a->node-t1")).toContain("is-rewire-source-dimmed");

    gateNextReload = true;
    const bCenter = cardCenter("node-b");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: drag.pointerId, ...bCenter });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: drag.pointerId, ...bCenter });
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences"),
      "rewire IPC sent in hidden mode",
    );
    // 重读完成前 dragToken 仍被持有，源节点关联边保持临时显露不闪烁消失
    expect(edgeElement("node-a->node-t1")).not.toBeNull();
    reloadGate.resolve(structuredClone(state.getNodes()));
    await waitFor(() => Boolean(edgeElement("node-b->node-t1")), "new edge echoed after reload");
    expect(edgeElement("node-a->node-t1")).toBeNull();
    expect(edgeClasses("node-b->node-t1")).toContain("is-connection-feedback");
    expect(edgeClasses("node-b->node-t1")).toContain("is-recently-created");
    await clock.advance(1200);
    expect(edgeClasses("node-b->node-t1")).toContain("is-recently-created-fading");
    await clock.advance(150);
    expect(renderedEdgeIDs()).toEqual([]);
  });

  test("focused mode suppresses hover during rewire, hands off focused targets normally, and echoes unfocused targets", async () => {
    const clock = installFakeClock(150);
    const { backend, view } = await mountRewireWorkspace();
    await chooseVisibility(view, "focused");
    await clickCard("node-t1");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-t1",
      "node-t1 dock open in focused mode",
    );
    await waitFor(() => renderedEdgeIDs().join(",") === "node-a->node-t1", "only focused node-t1 edge visible");

    const drag = await beginShiftRewire("node-a");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-a->node-t1,node-a->node-t2",
      "source edges revealed during focused rewire drag",
    );
    expect(edgeClasses("node-a->node-t1")).not.toContain("is-connection-feedback");
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    expect(edgeClasses("node-a->node-t2")).toContain("is-connection-feedback");

    // 悬停 node-b 在拖拽期被抑制，不额外显露 node-b->node-t2
    const bCard = cardElement("node-b");
    const bNode = bCard.closest<HTMLElement>(".react-flow__node")!;
    const bCenter = cardCenter("node-b");
    for (const target of [bCard, bNode]) {
      await dispatchMouse(target, "mouseover", { x: bCenter.clientX, y: bCenter.clientY });
      await dispatchMouse(target, "mouseenter", { x: bCenter.clientX, y: bCenter.clientY });
    }
    await flushMicrotasks(2);
    expect(edgeElement("node-b->node-t2")).toBeNull();
    for (const target of [bCard, bNode]) {
      await dispatchMouse(target, "mouseout", { x: bCenter.clientX, y: bCenter.clientY }, { relatedTarget: document.body });
      await dispatchMouse(target, "mouseleave", { x: bCenter.clientX, y: bCenter.clientY });
    }

    // 磁吸空白释放到 node-idle（非悬停卡片），避免悬停节点直接接管导致无法观测未关注新边回显
    const idleSource = handleCenter("node-idle", "source");
    const idleMagnetic = { clientX: idleSource.clientX + 8, clientY: idleSource.clientY };
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: drag.pointerId, ...idleMagnetic });
    await waitFor(
      () => cardElement("node-idle").getAttribute("data-connection-target") === "true",
      "idle magnetic snap",
    );
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: drag.pointerId, ...idleMagnetic });
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences"),
      "focused rewire committed",
    );
    await waitFor(
      () =>
        Boolean(edgeElement("node-idle->node-t1")) &&
        Boolean(edgeElement("node-idle->node-b")) &&
        Boolean(edgeElement("node-idle->node-t2")),
      "all rewired edges visible after focused commit",
    );
    expect(edgeClasses("node-idle->node-t1")).not.toContain("is-recently-created");
    expect(edgeClasses("node-idle->node-t1")).not.toContain("is-connection-feedback");
    expect(edgeClasses("node-idle->node-b")).toContain("is-recently-created");
    expect(edgeClasses("node-idle->node-t2")).toContain("is-recently-created");

    await clock.advance(1200);
    expect(edgeClasses("node-idle->node-b")).toContain("is-recently-created-fading");
    expect(edgeClasses("node-idle->node-t2")).toContain("is-recently-created-fading");
    await clock.advance(150);
    expect(edgeElement("node-idle->node-b")).toBeNull();
    expect(edgeElement("node-idle->node-t2")).toBeNull();
    expect(edgeElement("node-idle->node-t1")).not.toBeNull();
  });

  test("hidden mode reduced-motion multi-target echo holds full 1200ms without fading, and all/cancel/zero/failure never leak echo", async () => {
    mockReducedMotion(true);
    const clock = installFakeClock(150);
    let mode: "normal" | "zero" | "fail-write" | "fail-reload" = "normal";
    let failReloadOnce = false;
    let reloadFailedAfterWrite = false;
    const { backend, view } = await mountRewireWorkspace(async (method, args) => {
      if (method === "Nodes.RewireNodeReferences") {
        if (mode === "fail-write") throw new Error("rewire write failed");
        if (mode === "zero") {
          const [fromID, toID] = args as [string, string];
          return {
            value: {
              from_source_id: fromID,
              to_source_id: toID,
              rewired_target_ids: [],
              skipped_targets: [{ target_node_id: "node-t1", reason: "incompatible_slot" }],
            } satisfies RewireNodeReferencesResult,
          };
        }
        if (mode === "fail-reload") failReloadOnce = true;
      }
      if (method === "Projects.GetCanvas" && failReloadOnce) {
        failReloadOnce = false;
        reloadFailedAfterWrite = true;
        throw new Error("reload failed");
      }
      return undefined;
    });

    // all 模式下改接直接进入正常可交互态，不附加 feedback/recently-created
    const allDrag = await beginShiftRewire("node-a");
    const idleCenter = cardCenter("node-idle");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: allDrag.pointerId, ...idleCenter });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: allDrag.pointerId, ...idleCenter });
    await waitFor(() => Boolean(edgeElement("node-idle->node-t2")), "all mode rewired edges");
    expect(edgeClasses("node-idle->node-t2")).not.toContain("is-connection-feedback");
    expect(edgeClasses("node-idle->node-t2")).not.toContain("is-recently-created");

    // 切到 hidden：撤销回 node-a 后测试取消、零改接、写失败与重读失败均零泄漏
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden before failure checks");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(
      () => canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-t2"),
      "undone back to node-a",
    );
    expect(renderedEdgeIDs()).toEqual([]);

    const escaped = await beginShiftRewire("node-a");
    await waitFor(() => Boolean(edgeElement("node-a->node-t1")), "hidden drag started");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await waitFor(() => renderedEdgeIDs().length === 0, "escape releases dragToken without echo");
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: escaped.pointerId, ...idleCenter });

    mode = "zero";
    const zeroDrag = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: zeroDrag.pointerId, ...idleCenter });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: zeroDrag.pointerId, ...idleCenter });
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "zero rewire notice");
    expect(renderedEdgeIDs()).toEqual([]);

    mode = "fail-write";
    const failWriteDrag = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: failWriteDrag.pointerId, ...idleCenter });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: failWriteDrag.pointerId, ...idleCenter });
    await waitFor(() => Boolean(view.queryTestID("canvas-error")), "write failure surfaced");
    expect(renderedEdgeIDs()).toEqual([]);

    // 正常多目标改接：减弱动态下完整停留 1200ms 且无 fading 类
    mode = "normal";
    const okDrag = await beginShiftRewire("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: okDrag.pointerId, ...idleCenter });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: okDrag.pointerId, ...idleCenter });
    await waitFor(
      () =>
        Boolean(edgeElement("node-idle->node-b")) &&
        Boolean(edgeElement("node-idle->node-t1")) &&
        Boolean(edgeElement("node-idle->node-t2")),
      "multi-target reduced motion echo visible",
    );
    await clock.advance(1199);
    expect(renderedEdgeIDs().sort()).toEqual([
      "node-idle->node-b",
      "node-idle->node-t1",
      "node-idle->node-t2",
    ]);
    expect(edgeClasses("node-idle->node-t1")).not.toContain("is-recently-created-fading");
    await clock.advance(1);
    expect(renderedEdgeIDs()).toEqual([]);

    // 重读失败路径：dragToken 仍可靠释放且绝不触发回显
    mode = "fail-reload";
    const failReloadDrag = await beginShiftRewire("node-idle");
    const aCenter = cardCenter("node-a");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: failReloadDrag.pointerId, ...aCenter });
    await dispatchPointer(window, "pointerup", { button: 0, pointerId: failReloadDrag.pointerId, ...aCenter });
    await waitFor(
      () => reloadFailedAfterWrite && Boolean(view.queryTestID("canvas-error")),
      "reload failure surfaced",
    );
    await flushMicrotasks(4);
    expect(renderedEdgeIDs()).toEqual([]);
    expect(backend.calls.filter((call) => call.method === "Nodes.RewireNodeReferences").length).toBeGreaterThanOrEqual(4);
  });

  test("Space cancels active rewire and activates temporary hand even while search input retains focus", async () => {
    const { backend, view } = await mountRewireWorkspace();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(view.queryTestID("canvas-search-input")), "search bar open");
    const searchInput = view.byTestID<HTMLInputElement>("canvas-search-input");
    await act(async () => {
      searchInput.focus();
    });
    await setInput(searchInput, "镜头");
    expect(document.activeElement).toBe(searchInput);
    expect(searchInput.value).toBe("镜头");

    const drag = await beginShiftRewire("node-a");
    const bCenter = cardCenter("node-b");
    await dispatchPointer(window, "pointermove", { buttons: 1, shiftKey: true, pointerId: drag.pointerId, ...bCenter });
    await waitFor(() => Boolean(view.queryTestID("canvas-rewire-wire")), "rewire active");
    expect(document.activeElement).toBe(searchInput);

    const spaceEvent = new KeyboardEvent("keydown", { key: " ", shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      searchInput.dispatchEvent(spaceEvent);
    });
    expect(spaceEvent.defaultPrevented).toBe(true);
    await waitFor(() => !view.queryTestID("canvas-rewire-wire"), "rewire cancelled by Space");
    expect(searchInput.value).toBe("镜头");
    expect(canvasStore.getState().spacePanActive).toBe(true);

    await dispatchPointer(window, "pointerup", { button: 0, shiftKey: true, pointerId: drag.pointerId, ...bCenter });
    await flushMicrotasks(4);
    expect(backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences")).toBe(false);

    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true }));
    });
    expect(canvasStore.getState().spacePanActive).toBe(false);
  });

  test("blocking overlay cancels active rewire immediately, clears dimmed edges, releases dragToken, and blocks new rewire starts", async () => {
    const { backend, view } = await mountRewireWorkspace();
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "edges hidden");

    const drag = await beginShiftRewire("node-a");
    const bCenter = cardCenter("node-b");
    await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: drag.pointerId, ...bCenter });
    await waitFor(() => Boolean(view.queryTestID("canvas-rewire-wire")), "rewire preview visible");
    await waitFor(() => Boolean(edgeElement("node-a->node-t1")), "hidden edge revealed");
    expect(edgeClasses("node-a->node-t1")).toContain("is-rewire-source-dimmed");

    const dialog = document.createElement("div");
    dialog.className = "ui-dialog";
    dialog.getClientRects = () =>
      [asDOMRect({ left: 100, top: 100, width: 420, height: 320 })] as unknown as DOMRectList;
    try {
      await act(async () => {
        document.body.appendChild(dialog);
      });
      await waitFor(() => !view.queryTestID("canvas-rewire-wire"), "overlay cancels rewire");
      await waitFor(() => renderedEdgeIDs().length === 0, "dragToken released in hidden mode");
      expect(document.querySelectorAll(".is-rewire-source-dimmed")).toHaveLength(0);

      await dispatchPointer(window, "pointerup", { button: 0, pointerId: drag.pointerId, ...bCenter });
      await flushMicrotasks(4);
      expect(backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences")).toBe(false);

      await beginShiftRewire("node-a");
      await flushMicrotasks(2);
      expect(view.queryTestID("canvas-rewire-wire")).toBeNull();
    } finally {
      dialog.remove();
    }
  });

  test("flushes uncommitted config of an outgoing edge added while rewire submission waits in queue", async () => {
    const addEdgeGate = createDeferred<void>();
    const order: string[] = [];
    let initialized = false;
    const { backend, view } = await mountRewireWorkspace(async (method, args, state) => {
      if (method === "Projects.GetCanvas" && !initialized) {
        initialized = true;
        const initialNodes = state.getNodes().map((entry) =>
          entry.node.id === "node-t2"
            ? {
                ...entry,
                node: {
                  ...entry.node,
                  node_references: (entry.node.node_references ?? []).filter(
                    (ref) => ref.source_node_id !== "node-a",
                  ),
                },
              }
            : entry,
        );
        state.setNodes(initialNodes);
        return { value: { project, nodes: structuredClone(initialNodes) } };
      }
      if (method === "Nodes.AddNodeReference") {
        const [sourceID, targetID] = args as [string, string];
        await addEdgeGate.promise;
        state.setNodes(
          state.getNodes().map((entry) =>
            entry.node.id === targetID
              ? {
                  ...entry,
                  node: {
                    ...entry.node,
                    node_references: [
                      ...(entry.node.node_references ?? []),
                      { source_node_id: sourceID, source_type: "image", current_asset_id: "" },
                    ],
                  },
                }
              : entry,
          ),
        );
        return { value: null };
      }
      if (method === "Nodes.RewireNodeReferences") {
        order.push("RewireNodeReferences");
        return undefined;
      }
      return undefined;
    });

    await waitFor(
      () => !canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-t2"),
      "node-a->node-t2 initially absent",
    );

    // 经普通点击连线占用画布串行队列，制造排队期间新增出边 A -> node-t2
    await clickConnect("node-a", "node-t2");
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.AddNodeReference"),
      "AddNodeReference occupying canvas queue",
    );

    const unregister = registerEntityFlusher(
      () => "node-t2",
      async () => {
        order.push("flush:node-t2");
      },
    );
    try {
      const drag = await beginShiftRewire("node-a");
      const idleCenter = cardCenter("node-idle");
      await dispatchPointer(window, "pointermove", { buttons: 1, pointerId: drag.pointerId, ...idleCenter });
      await dispatchPointer(window, "pointerup", { button: 0, pointerId: drag.pointerId, ...idleCenter });
      await flushMicrotasks(4);
      expect(backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences")).toBe(false);
      expect(order).toEqual([]);
      expect(canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-t2")).toBe(false);

      await act(async () => {
        addEdgeGate.resolve(undefined);
      });
      await waitFor(
        () => backend.calls.some((call) => call.method === "Nodes.RewireNodeReferences"),
        "queued rewire executed after edge added",
      );
      expect(order).toEqual(["flush:node-t2", "RewireNodeReferences"]);
      expect(view.queryTestID("canvas-error")).toBeNull();
    } finally {
      unregister();
    }
  });
});
