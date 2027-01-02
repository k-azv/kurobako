import { describe, expect, test } from "bun:test";
import type { Canvas, Change } from "@/api/client";
import { createResourceEventHub, readChangeRevision } from "@/api/events";
import {
  bridgeResourceChangesToQueries,
  createAppQueryClient,
  queryKeys,
} from "@/api/queries";
import { createCanvasLayoutSaver } from "@/features/canvas/canvasLayoutSaver";
import { createCanvasStore, createTextSaver } from "@/features/canvas/canvasStore";
import { effectiveCanvasToolMode } from "@/features/canvas/canvasToolMode";
import { SerialQueue } from "@/lib/asyncQueue";
import { makeCanvasNode, makeProject, makeTaskSummary, makeTaskUnit } from "./helpers/factories";

import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
const waitForSyncBatch = async (queue: SerialQueue) => {
  await new Promise((resolve) => setTimeout(resolve, 65));
  await queue.waitTail();
};

function makeCanvasSnapshot(
  projectID: string,
  nodes: Canvas["nodes"],
  projectName = "测试项目",
  groups: Canvas["groups"] = [],
): Canvas {
  return {
    project: makeProject({ id: projectID, name: projectName }),
    nodes,
    groups,
  };
}

describe("canvasStore", () => {
  test("严格按 lastRevision 单调去重并忽略旧快照，切换项目后重置版本基准", () => {
    const store = createCanvasStore();
    const initial = makeCanvasSnapshot("project-a", [
      makeCanvasNode({ node: { id: "node-1", name: "版本 5" }, x: 50, y: 60 }),
    ]);
    expect(store.getState().applySnapshot(initial, 5)).toBe(true);
    expect(store.getState().lastRevision).toBe(5);
    expect(store.getState().nodes[0]?.data.name).toBe("版本 5");

    // 低于当前 lastRevision 的旧快照必须被丢弃
    const stale = makeCanvasSnapshot("project-a", [
      makeCanvasNode({ node: { id: "node-1", name: "过期版本 3" }, x: 10, y: 10 }),
    ]);
    const nodesBeforeStale = store.getState().nodes;
    expect(store.getState().applySnapshot(stale, 3)).toBe(false);
    expect(store.getState().lastRevision).toBe(5);
    expect(store.getState().nodes).toBe(nodesBeforeStale);
    expect(store.getState().nodes[0]?.data.name).toBe("版本 5");

    // applyLayouts 同样遵循单调去重
    expect(
      store
        .getState()
        .applyLayouts([{ id: "node-1", x: 999, y: 999, width: 400, height: 225, z_index: 9 }], 4),
    ).toBe(false);
    expect(store.getState().nodes[0]?.position).toEqual({ x: 50, y: 60 });
    expect(store.getState().nodes[0]?.data.layoutWidth).toBe(224);

    // 同版本或更高版本允许应用
    const newer = makeCanvasSnapshot("project-a", [
      makeCanvasNode({ node: { id: "node-1", name: "版本 6" }, x: 80, y: 90 }),
    ]);
    expect(store.getState().applySnapshot(newer, 6)).toBe(true);
    expect(store.getState().lastRevision).toBe(6);
    expect(store.getState().nodes[0]?.data.name).toBe("版本 6");

    // 切换项目后重置 revision，新项目的低版本快照正常应用
    const otherProject = makeCanvasSnapshot("project-b", [
      makeCanvasNode({ node: { id: "node-b1", name: "项目 B 节点" }, x: 12, y: 24 }),
    ]);
    expect(store.getState().applySnapshot(otherProject, 1)).toBe(true);
    expect(store.getState().project?.id).toBe("project-b");
    expect(store.getState().lastRevision).toBe(1);
    expect(store.getState().nodes.map((node) => node.id)).toEqual(["node-b1"]);
  });

  test("maintains one exclusive tool mode and resets to select", () => {
    const store = createCanvasStore();
    expect(store.getState().toolMode).toBe("select");
    expect(store.getState().spacePanActive).toBe(false);

    store.getState().setSpacePanActive(true);
    expect(effectiveCanvasToolMode(store.getState())).toBe("hand");
    store.getState().setToolMode("hand");
    expect(store.getState().toolMode).toBe("hand");
    expect(store.getState().spacePanActive).toBe(false);
    expect(effectiveCanvasToolMode(store.getState())).toBe("hand");

    store.getState().setToolMode("select");
    expect(effectiveCanvasToolMode(store.getState())).toBe("select");

    store.getState().setSpacePanActive(true);
    store.getState().reset();
    expect(store.getState().toolMode).toBe("select");
    expect(store.getState().spacePanActive).toBe(false);
  });

  test("selectOnlyNode 与 clearSelection 维护受控选中集合唯一真相源", () => {
    const store = createCanvasStore();
    store.getState().applySnapshot(
      makeCanvasSnapshot("project-a", [
        makeCanvasNode({ node: { id: "node-1", name: "左" }, x: 10, y: 20, z_index: 1 }),
        makeCanvasNode({
          node: {
            id: "node-2",
            name: "右",
            node_references: [{ source_node_id: "node-1", source_type: "image", current_asset_id: "" }],
          },
          x: 200,
          y: 40,
          z_index: 2,
        }),
      ]),
      1,
    );
    store.getState().applyFlowNodeChanges([
      { id: "node-1", type: "select", selected: true },
      { id: "node-2", type: "select", selected: true },
    ]);
    store.getState().applyFlowEdgeChanges([{ id: "node-1->node-2", type: "select", selected: true }]);

    store.getState().selectOnlyNode("node-2");
    expect(store.getState().nodes.filter((node) => node.selected).map((node) => node.id)).toEqual([
      "node-2",
    ]);
    expect(store.getState().edges.filter((edge) => edge.selected)).toEqual([]);

    store.getState().selectOnlyNode("node-2");
    expect(store.getState().nodes.filter((node) => node.selected).map((node) => node.id)).toEqual([
      "node-2",
    ]);

    store.getState().clearSelection();
    expect(store.getState().nodes.some((node) => node.selected)).toBe(false);
    expect(store.getState().edges.some((edge) => edge.selected)).toBe(false);
  });

  test("selectOnlyNodes 批量切换节点选区、清空已选边并在无变更时保持引用稳定", () => {
    const store = createCanvasStore();
    store.getState().applySnapshot(
      makeCanvasSnapshot("project-a", [
        makeCanvasNode({ node: { id: "node-1", name: "一" }, x: 10, y: 20, z_index: 1 }),
        makeCanvasNode({
          node: {
            id: "node-2",
            name: "二",
            node_references: [{ source_node_id: "node-1", source_type: "image", current_asset_id: "" }],
          },
          x: 200,
          y: 40,
          z_index: 2,
        }),
        makeCanvasNode({ node: { id: "node-3", name: "三" }, x: 400, y: 60, z_index: 3 }),
      ]),
      1,
    );
    store.getState().applyFlowNodeChanges([{ id: "node-1", type: "select", selected: true }]);
    store.getState().applyFlowEdgeChanges([{ id: "node-1->node-2", type: "select", selected: true }]);

    store.getState().selectOnlyNodes(["node-2", "node-3"]);
    expect(store.getState().nodes.filter((node) => node.selected).map((node) => node.id)).toEqual([
      "node-2",
      "node-3",
    ]);
    expect(store.getState().edges.filter((edge) => edge.selected)).toEqual([]);

    const stableNodes = store.getState().nodes;
    const stableEdges = store.getState().edges;
    store.getState().selectOnlyNodes(["node-2", "node-3"]);
    expect(store.getState().nodes).toBe(stableNodes);
    expect(store.getState().edges).toBe(stableEdges);

    store.getState().selectOnlyNodes([]);
    expect(store.getState().nodes.some((node) => node.selected)).toBe(false);
  });

  test("clearSelectedEdges 仅清除已选边并保持节点选区与无变更引用", () => {
    const store = createCanvasStore();
    store.getState().applySnapshot(
      makeCanvasSnapshot("project-a", [
        makeCanvasNode({ node: { id: "node-1", name: "左" }, x: 10, y: 20, z_index: 1 }),
        makeCanvasNode({
          node: {
            id: "node-2",
            name: "右",
            node_references: [
              { source_node_id: "node-1", source_type: "image", current_asset_id: "" },
            ],
          },
          x: 200,
          y: 40,
          z_index: 2,
        }),
      ]),
      1,
    );
    store.getState().applyFlowNodeChanges([{ id: "node-1", type: "select", selected: true }]);
    store.getState().applyFlowEdgeChanges([{ id: "node-1->node-2", type: "select", selected: true }]);
    expect(store.getState().nodes.filter((node) => node.selected).map((node) => node.id)).toEqual([
      "node-1",
    ]);
    expect(store.getState().edges.filter((edge) => edge.selected).map((edge) => edge.id)).toEqual([
      "node-1->node-2",
    ]);

    store.getState().clearSelectedEdges();
    expect(store.getState().nodes.filter((node) => node.selected).map((node) => node.id)).toEqual([
      "node-1",
    ]);
    expect(store.getState().edges.some((edge) => edge.selected)).toBe(false);
    expect(store.getState().edges).toHaveLength(1);

    const edgesAfter = store.getState().edges;
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    store.getState().clearSelectedEdges();
    unsubscribe();
    expect(notifications).toBe(0);
    expect(store.getState().edges).toBe(edgesAfter);
  });

  test("结构共享保持未变化节点、连线与数组引用稳定", () => {
    const store = createCanvasStore();
    const firstSnapshot = makeCanvasSnapshot("project-a", [
      makeCanvasNode({ node: { id: "node-1", name: "源节点" }, x: 10, y: 20, z_index: 1 }),
      makeCanvasNode({
        node: {
          id: "node-2",
          name: "目标节点",
          node_references: [{ source_node_id: "node-1", source_type: "image", current_asset_id: "" }],
        },
        x: 200,
        y: 40,
        z_index: 2,
      }),
    ]);
    store.getState().applySnapshot(firstSnapshot, 1);
    const prevNodes = store.getState().nodes;
    const prevEdges = store.getState().edges;
    const prevNode1 = prevNodes[0];
    const prevNode2 = prevNodes[1];
    const prevEdge = prevEdges[0];

    // 仅修改 node-2 名称：node-1 与连线必须保持完全相同的对象引用
    const renamedSnapshot = makeCanvasSnapshot("project-a", [
      makeCanvasNode({ node: { id: "node-1", name: "源节点" }, x: 10, y: 20, z_index: 1 }),
      makeCanvasNode({
        node: {
          id: "node-2",
          name: "目标节点（已重命名）",
          node_references: [{ source_node_id: "node-1", source_type: "image", current_asset_id: "" }],
        },
        x: 200,
        y: 40,
        z_index: 2,
      }),
    ]);
    store.getState().applySnapshot(renamedSnapshot, 2);
    expect(store.getState().nodes[0]).toBe(prevNode1);
    expect(store.getState().nodes[1]).not.toBe(prevNode2);
    expect(store.getState().nodes[1]?.position).toBe(prevNode2?.position);
    expect(store.getState().edges).toBe(prevEdges);
    expect(store.getState().edges[0]).toBe(prevEdge);

    // 完全无变更的后续快照保持整个 nodes 数组引用不变
    const nodesAfterRename = store.getState().nodes;
    store.getState().applySnapshot(renamedSnapshot, 3);
    expect(store.getState().nodes).toBe(nodesAfterRename);

    // applyTaskView 仅重建状态发生变化的节点引用
    const runningTask = makeTaskUnit({ id: "task-1", node_id: "node-2", status: "running" });
    store.getState().applyTaskView({
      lockedNodeIDs: new Set(["node-2"]),
      nodeDisplayTaskByNode: new Map([["node-2", runningTask]]),
    });
    expect(store.getState().nodes[0]).toBe(prevNode1);
    expect(store.getState().nodes[1]?.data.taskLocked).toBe(true);
    expect(store.getState().nodes[1]?.data.displayTask).toBe(runningTask);
  });

  test("局部瞬态拖拽坐标不触发 IPC、保持非拖拽节点引用并在拖拽期间抵抗服务端回弹", () => {
    const store = createCanvasStore();
    store.getState().applySnapshot(
      makeCanvasSnapshot("project-a", [
        makeCanvasNode({ node: { id: "node-drag", name: "拖拽节点" }, x: 100, y: 100, z_index: 1 }),
        makeCanvasNode({ node: { id: "node-static", name: "静止节点" }, x: 300, y: 100, z_index: 2 }),
      ]),
      1,
    );
    const staticBeforeDrag = store.getState().nodes[1];

    // 拖动过程纯局部更新：仅变更被拖动节点，静止节点保持引用不变，后端记录不被篡改
    store.getState().setActiveLayoutOverlays({ "node-drag": { x: 145, y: 185, zIndex: 10 } });
    expect(store.getState().nodes[0]?.position).toEqual({ x: 145, y: 185 });
    expect(store.getState().nodes[0]?.zIndex).toBe(10);
    expect(store.getState().nodes[1]).toBe(staticBeforeDrag);
    expect(store.getState().records[0]?.x).toBe(100);

    // 拖拽期间收到服务端布局或快照刷新，被拖拽节点不得回弹
    store.getState().applyLayouts(
      [
        { id: "node-drag", x: 110, y: 110, width: 300, height: 168.75, z_index: 1 },
        { id: "node-static", x: 320, y: 140, width: 224, height: 126, z_index: 2 },
      ],
      2,
    );
    expect(store.getState().nodes[0]?.position).toEqual({ x: 145, y: 185 });
    expect(store.getState().nodes[1]?.position).toEqual({ x: 320, y: 140 });
    expect(store.getState().records[0]?.x).toBe(110);
    expect(store.getState().records[0]?.width).toBe(300);

    // 结束拖拽后释放局部覆盖层，节点平滑对齐最新服务端记录（含新尺寸）
    store.getState().clearActiveLayoutOverlays(["node-drag"]);
    expect(store.getState().activeLayoutOverlays["node-drag"]).toBeUndefined();
    expect(store.getState().nodes[0]?.position).toEqual({ x: 110, y: 110 });
    expect(store.getState().nodes[0]?.data.layoutWidth).toBe(300);

    // 纯尺寸变更（x, y 不变）必须替换变更节点及其 data 引用，同时保持未变更节点引用稳定
    const nodeBeforeResize = store.getState().nodes[0];
    const dataBeforeResize = nodeBeforeResize?.data;
    const staticBeforeResize = store.getState().nodes[1];
    store.getState().applyLayouts(
      [{ id: "node-drag", x: 110, y: 110, width: 420, height: 236.25, z_index: 1 }],
      3,
    );
    expect(store.getState().nodes[0]).not.toBe(nodeBeforeResize);
    expect(store.getState().nodes[0]?.data).not.toBe(dataBeforeResize);
    expect(store.getState().nodes[0]?.data.layoutWidth).toBe(420);
    expect(store.getState().nodes[0]?.data.layoutHeight).toBe(236.25);
    expect(store.getState().nodes[1]).toBe(staticBeforeResize);

    // applyFlowNodeChanges 在拖拽帧仅更新局部瞬态坐标与 dragging 标记，保持静止节点引用与既有尺寸覆盖
    const staticBeforeFlowDrag = store.getState().nodes[1];
    store.getState().setActiveLayoutOverlays({
      "node-drag": { x: 110, y: 110, width: 450, height: 253.125 },
    });
    store.getState().applyFlowNodeChanges(
      [{ id: "node-drag", type: "position", dragging: true, position: { x: 260, y: 310 } }],
      new Map([["node-drag", 12]]),
    );
    expect(store.getState().nodes[0]?.position).toEqual({ x: 260, y: 310 });
    expect(store.getState().nodes[0]?.dragging).toBe(true);
    expect(store.getState().activeLayoutOverlays["node-drag"]).toEqual({
      x: 260,
      y: 310,
      width: 450,
      height: 253.125,
      zIndex: 12,
    });
    expect(store.getState().nodes[1]).toBe(staticBeforeFlowDrag);
  });

  test("pre-undo flush 注册表在撤销前统一提交并传播失败", async () => {
    const store = createCanvasStore();
    const order: string[] = [];

    const unregisterFirst = store.getState().registerPreUndoFlush(async () => {
      order.push("text");
    });
    const unregisterSecond = store.getState().registerPreUndoFlush(() => {
      order.push("drag");
    });

    await store.getState().flushBeforeUndo();
    expect(order).toEqual(["text", "drag"]);

    // 注销后不再执行
    unregisterFirst();
    order.length = 0;
    await store.getState().flushBeforeUndo();
    expect(order).toEqual(["drag"]);

    // 任一回调失败时仍执行其余回调并向撤销调用方抛出错误
    const unregisterFailing = store.getState().registerPreUndoFlush(async () => {
      order.push("failing");
      throw new Error("flush failed");
    });
    order.length = 0;
    await expect(store.getState().flushBeforeUndo()).rejects.toThrow("flush failed");
    expect(order).toEqual(["drag", "failing"]);

    unregisterSecond();
    unregisterFailing();
  });

  test("事件分发中心单一订阅、单调追踪 revision 并桥接画布与 Query 失效", async () => {
    let sourceSubscribes = 0;
    let sourceUnsubscribes = 0;
    const sourceChannel: { emit: ((change: Change) => void) | null } = { emit: null };

    const hub = createResourceEventHub((listener) => {
      sourceSubscribes += 1;
      sourceChannel.emit = listener;
      return () => {
        sourceUnsubscribes += 1;
        sourceChannel.emit = null;
      };
    });

    const store = createCanvasStore();
    store.getState().applySnapshot(
      makeCanvasSnapshot("project-a", [makeCanvasNode({ node: { id: "node-1" } })]),
      5,
    );

    const queue = new SerialQueue();
    const layoutEvents: Array<[string[], number]> = [];
    const canvasEvents: string[] = [];
    let nextZ = 1;
    const sync = store.getState().startProjectSync({
      projectID: "project-a",
      queue,
      getNextZIndex: () => nextZ,
      setNextZIndex: (value) => {
        nextZ = value;
      },
      invalidateCleanTextBody: () => {},
      discardTextState: () => {},
      discardNode: () => {},
      onNodeDeleted: () => {},
      pruneNodeUI: () => {},
      fetchLayouts: async (_projectID, nodeIDs) => {
        layoutEvents.push([nodeIDs, hub.getLastRevision()]);
        return nodeIDs.map((id) => ({ id, x: 100, y: 200, width: 224, height: 126, z_index: 2 }));
      },
      fetchCanvas: async (projectID) => {
        canvasEvents.push(`canvas:${hub.getLastRevision()}`);
        return makeCanvasSnapshot(projectID, [makeCanvasNode({ node: { id: "node-1" } })]);
      },
      subscribe: hub.subscribe,
    });

    const queryClient = createAppQueryClient();
    const invalidatedKeys: string[] = [];
    const originalInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = ((filters: { queryKey?: readonly unknown[] }) => {
      invalidatedKeys.push(JSON.stringify(filters?.queryKey ?? []));
      return originalInvalidate(filters);
    }) as typeof queryClient.invalidateQueries;
    const unsubQueries = bridgeResourceChangesToQueries(queryClient, hub.subscribe);

    // 多个消费者共享底层唯一一次事件订阅
    expect(sourceSubscribes).toBe(1);
    expect(readChangeRevision({ resource: "node", id: "node-1", kind: "updated" })).toBe(0);

    // 过期 revision 的画布事件被拦截，但 Query 失效桥接照常处理非画布资源
    sourceChannel.emit?.({
      resource: "canvas-layout",
      id: "project-a",
      kind: "updated",
      layout: { node_ids: ["node-1"] },
      revision: 3,
    } as Change);
    await queue.waitTail();
    expect(layoutEvents).toEqual([]);
    expect(hub.getLastRevision()).toBe(3);

    // 更新版本触发画布回调且单调推进 hub revision
    sourceChannel.emit?.({
      resource: "canvas-layout",
      id: "project-a",
      kind: "updated",
      layout: { node_ids: ["node-1"] },
      revision: 7,
    } as Change);
    await waitForSyncBatch(queue);
    expect(layoutEvents).toEqual([[["node-1"], 7]]);
    expect(hub.getLastRevision()).toBe(7);

    sourceChannel.emit?.({
      resource: "node",
      id: "node-1",
      kind: "updated",
      revision: 8,
    } as Change);
    await waitForSyncBatch(queue);
    expect(canvasEvents).toEqual(["canvas:8"]);

    // 验证 library / provider / task 映射到统一 queryKeys
    sourceChannel.emit?.({
      resource: "library",
      id: "item-1",
      kind: "created",
      revision: 9,
    } as Change);
    sourceChannel.emit?.({
      resource: "provider",
      id: "prov-1",
      kind: "updated",
      revision: 10,
    } as Change);
    sourceChannel.emit?.({
      resource: "task",
      id: "task-1",
      kind: "updated",
      revision: 11,
    } as Change);

    expect(invalidatedKeys).toContain(JSON.stringify(queryKeys.projects.all));
    expect(invalidatedKeys).toContain(JSON.stringify(queryKeys.library.all));
    expect(invalidatedKeys).toContain(JSON.stringify(queryKeys.providers.all));
    expect(invalidatedKeys).toContain(JSON.stringify(queryKeys.tasks.all));

    // 所有订阅取消后自动释放底层订阅
    sync.dispose();
    expect(sourceUnsubscribes).toBe(0);
    unsubQueries();
    expect(sourceUnsubscribes).toBe(1);
  });

  test("startProjectSync 管理初始 readState、仅位置拉取、删除清理与 StrictMode 丢弃", async () => {
    const store = createCanvasStore();
    const queue = new SerialQueue();
    const hubChannel: { emit: ((change: Change) => void) | null } = { emit: null };
    const hub = createResourceEventHub((listener) => {
      hubChannel.emit = listener;
      return () => {
        hubChannel.emit = null;
      };
    });

    let failLoad = true;
    let nextZ = 1;
    const fetchedCanvas: string[] = [];
    const fetchedPositions: Array<[string, string[]]> = [];
    const deleted: string[] = [];
    const discardedText: string[] = [];
    const invalidated: string[] = [];
    const pruned: Array<ReadonlySet<string>> = [];
    const nodes = [
      makeCanvasNode({ node: { id: "node-a", name: "节点 A" }, x: 10, y: 20, z_index: 3 }),
      makeCanvasNode({ node: { id: "node-b", name: "节点 B" }, x: 40, y: 50, z_index: 4 }),
    ];

    const sync = store.getState().startProjectSync({
      projectID: "project-a",
      queue,
      getNextZIndex: () => nextZ,
      setNextZIndex: (value) => {
        nextZ = value;
      },
      invalidateCleanTextBody: (id) => invalidated.push(id),
      discardTextState: (id) => discardedText.push(id),
      discardNode: () => {},
      onNodeDeleted: (id) => deleted.push(id),
      pruneNodeUI: (live) => pruned.push(live),
      fetchCanvas: async (pid) => {
        fetchedCanvas.push(pid);
        if (failLoad) throw new Error("offline");
        return makeCanvasSnapshot(pid, nodes);
      },
      fetchLayouts: async (pid, ids) => {
        fetchedPositions.push([pid, ids]);
        return [{ id: "node-a", x: 120, y: 240, width: 320, height: 180, z_index: 9 }];
      },
      subscribe: hub.subscribe,
    });

    // 初始加载失败转为 error，后续项目变更成功读取转为 ready
    expect(store.getState().readState).toBe("loading");
    sync.enqueueInitialLoad();
    await queue.waitTail();
    expect(store.getState().readState).toBe("error");

    failLoad = false;
    hubChannel.emit?.({ resource: "project", id: "project-a", kind: "updated", revision: 1 } as Change);
    await waitForSyncBatch(queue);
    expect(store.getState().readState).toBe("ready");
    expect(nextZ).toBe(5);
    expect([...pruned[0]!]).toEqual(["node-a", "node-b"]);

    // canvas-layout 仅调用 GetCanvasLayouts 而不整图重读，且更新完整几何字段
    fetchedCanvas.length = 0;
    hubChannel.emit?.({
      resource: "canvas-layout",
      id: "project-a",
      kind: "updated",
      layout: { node_ids: ["node-a"] },
      revision: 2,
    } as Change);
    await waitForSyncBatch(queue);
    expect(fetchedPositions).toEqual([["project-a", ["node-a"]]]);
    expect(fetchedCanvas).toEqual([]);
    expect(store.getState().nodes[0]).toMatchObject({
      position: { x: 120, y: 240 },
      zIndex: 9,
      data: { layoutWidth: 320, layoutHeight: 180 },
    });
    expect(nextZ).toBe(10);

    // 节点删除事件清理文本与 UI，并触发画布重读
    nodes.pop();
    hubChannel.emit?.({ resource: "node", id: "node-b", kind: "deleted", revision: 3 } as Change);
    await waitForSyncBatch(queue);
    expect(invalidated).toContain("node-b");
    expect(deleted).toEqual(["node-b"]);
    expect(discardedText).toContain("node-b");
    expect(store.getState().nodes.map((node) => node.id)).toEqual(["node-a"]);

    // dispose 后忽略后续事件
    fetchedCanvas.length = 0;
    sync.dispose();
    hubChannel.emit?.({ resource: "project", id: "project-a", kind: "updated", revision: 4 } as Change);
    await waitForSyncBatch(queue);
    expect(fetchedCanvas).toEqual([]);
  });

  test("局部布局修订号按节点独立追踪，不推进全局 lastRevision 也不吞掉其他节点或整图事件", async () => {
    const store = createCanvasStore();
    const queue = new SerialQueue();
    const hubChannel: { emit: ((change: Change) => void) | null } = { emit: null };
    const hub = createResourceEventHub((listener) => {
      hubChannel.emit = listener;
      return () => {
        hubChannel.emit = null;
      };
    });

    const nodeA = makeCanvasNode({ node: { id: "node-a", name: "A" }, x: 10, y: 10, z_index: 1 });
    const nodeB = makeCanvasNode({ node: { id: "node-b", name: "B" }, x: 20, y: 20, z_index: 2 });
    store.getState().applySnapshot(makeCanvasSnapshot("project-a", [nodeA, nodeB]), 10);

    // 拖拽帧不重建 nodeProjection Map 引用
    const projectionBeforeDrag = store.getState().nodeProjection;
    store.getState().applyFlowNodeChanges([
      { id: "node-a", type: "position", dragging: true, position: { x: 99, y: 88 } },
    ]);
    expect(store.getState().nodeProjection).toBe(projectionBeforeDrag);
    store.getState().clearActiveLayoutOverlays(["node-a"]);

    let nextZ = 3;
    const fetchedPositions: Array<string[]> = [];
    const fetchedCanvasRevisions: number[] = [];
    const sync = store.getState().startProjectSync({
      projectID: "project-a",
      queue,
      getNextZIndex: () => nextZ,
      setNextZIndex: (value) => {
        nextZ = value;
      },
      invalidateCleanTextBody: () => {},
      discardTextState: () => {},
      discardNode: () => {},
      onNodeDeleted: () => {},
      pruneNodeUI: () => {},
      fetchLayouts: async (_pid, ids) => {
        fetchedPositions.push(ids);
        return ids.map((id) =>
          id === "node-a"
            ? { id, x: 120, y: 120, width: 224, height: 126, z_index: 5 }
            : { id, x: 220, y: 220, width: 224, height: 126, z_index: 6 },
        );
      },
      fetchCanvas: async (pid) => {
        fetchedCanvasRevisions.push(hub.getLastRevision());
        return makeCanvasSnapshot(pid, [
          { ...nodeA, x: 120, y: 120, z_index: 5 },
          { ...nodeB, node: { ...nodeB.node, name: "B-updated" }, x: 220, y: 220, z_index: 6 },
        ]);
      },
      subscribe: hub.subscribe,
    });

    // 1) node-a 收到 r12 布局变更，不应推进全局 lastRevision（仍为 10）
    hubChannel.emit?.({
      resource: "canvas-layout",
      id: "project-a",
      kind: "updated",
      layout: { node_ids: ["node-a"] },
      revision: 12,
    } as Change);
    await waitForSyncBatch(queue);
    expect(store.getState().lastRevision).toBe(10);
    expect(store.getState().nodes.find((node) => node.id === "node-a")?.position).toEqual({ x: 120, y: 120 });

    // 2) node-a 的更旧布局 r11 被按节点拒绝
    expect(
      store
        .getState()
        .applyLayouts([{ id: "node-a", x: 1, y: 1, width: 224, height: 126, z_index: 1 }], 11),
    ).toBe(false);

    // 3) 迟到的 node-b r11 布局变更仍然正常应用
    hubChannel.emit?.({
      resource: "canvas-layout",
      id: "project-a",
      kind: "updated",
      layout: { node_ids: ["node-b"] },
      revision: 11,
    } as Change);
    await waitForSyncBatch(queue);
    expect(fetchedPositions).toEqual([["node-a"], ["node-b"]]);
    expect(store.getState().nodes.find((node) => node.id === "node-b")?.position).toEqual({ x: 220, y: 220 });

    // 4) 迟到的整图/节点事件 r11 仍被接收，不因 r12 布局事件被吞掉
    hubChannel.emit?.({
      resource: "node",
      id: "node-b",
      kind: "updated",
      revision: 11,
    } as Change);
    await waitForSyncBatch(queue);
    expect(fetchedCanvasRevisions.length).toBe(1);
    expect(store.getState().nodes.find((node) => node.id === "node-b")?.data.name).toBe("B-updated");
    expect(store.getState().nodeProjection).not.toBe(projectionBeforeDrag);
    sync.dispose();
  });

  test("reload 拒绝过期快照时不执行清理副作用也不误标 ready", async () => {
    const store = createCanvasStore();
    const queue = new SerialQueue();
    const existing = makeCanvasNode({ node: { id: "node-live", name: "存活节点" } });
    store.getState().applySnapshot(makeCanvasSnapshot("project-a", [existing]), 10);
    store.getState().setReadState("loading");

    const discardedText: string[] = [];
    const discardedPos: string[] = [];
    const prunedCalls: number[] = [];
    const sync = store.getState().startProjectSync({
      projectID: "project-a",
      queue,
      getNextZIndex: () => 1,
      setNextZIndex: () => {},
      invalidateCleanTextBody: () => {},
      discardTextState: (id) => discardedText.push(id),
      discardNode: (id) => discardedPos.push(id),
      onNodeDeleted: () => {},
      pruneNodeUI: () => prunedCalls.push(1),
      fetchCanvas: async () => makeCanvasSnapshot("project-a", []),
      subscribe: () => () => {},
    });

    await sync.reload(undefined, 5);
    expect(discardedText).toEqual([]);
    expect(discardedPos).toEqual([]);
    expect(prunedCalls).toEqual([]);
    expect(store.getState().readState).toBe("loading");
    expect(store.getState().records.map((record) => record.node.id)).toEqual(["node-live"]);
    sync.dispose();
  });

  test("createTextSaver 保护未保存正文、修复 A->B->A 落盘并在任务锁定时阻止静默放行", async () => {
    const queue = new SerialQueue();
    const writes: Array<[string, string]> = [];
    const gates: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
    let locked = false;
    let shouldFail = false;

    const globals = Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Nodes.UpdateTextNodeBody") {
            const [id, body] = args as [string, string];
            writes.push([id, body]);
            await new Promise<void>((resolve, reject) => {
              gates.push({ resolve, reject });
            });
            if (shouldFail) throw new Error("save failed");
            return makeCanvasNode({ node: { id, type: "text", text_body: body } }).node;
          }
          throw new Error(`unexpected ${method}`);
        },
        on: () => () => {},
      },
    });

    try {
      const errors: string[] = [];
      const saver = createTextSaver({
        queue,
        isTaskLocked: () => locked,
        onError: (msg) => errors.push(msg),
        clearErrorIfCurrent: () => {},
        onRevisionChange: () => {},
      });

      // 1) A -> B (在途) -> A 后立即 flush，必须等待 B 结束后将 A 落盘
      expect(saver.setTextBodySnapshot("text-1", "A")).toBe("A");
      saver.stageText("text-1", "B");
      const firstFlush = saver.flushTextAndWait("text-1");
      await Promise.resolve();
      expect(writes).toEqual([["text-1", "B"]]);

      saver.stageText("text-1", "A");
      const closeFlush = saver.flushAllText();
      gates[0]!.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(writes).toEqual([
        ["text-1", "B"],
        ["text-1", "A"],
      ]);
      gates[1]!.resolve();
      await Promise.all([firstFlush, closeFlush]);

      // 2) 保存失败后重新打开编辑器，setTextBodySnapshot 保留本地未保存正文而不被旧服务端值覆盖
      shouldFail = true;
      saver.stageText("text-1", "unsaved-edit");
      const failFlush = saver.flushTextAndWait("text-1");
      await Promise.resolve();
      gates[2]!.resolve();
      await expect(failFlush).rejects.toThrow("save failed");
      expect(saver.setTextBodySnapshot("text-1", "A")).toBe("unsaved-edit");
      expect(saver.getTextBody("text-1")).toBe("unsaved-edit");

      // 3) 节点被任务锁定时，flushAllText 必须拒绝并保留脏正文，解锁后可重试落盘
      shouldFail = false;
      locked = true;
      await expect(saver.flushAllText()).rejects.toThrow("任务");
      expect(saver.getTextBody("text-1")).toBe("unsaved-edit");
      expect(errors.length).toBeGreaterThan(0);

      locked = false;
      const retryFlush = saver.flushAllText();
      await Promise.resolve();
      gates[3]!.resolve();
      await retryFlush;
      expect(writes.at(-1)).toEqual(["text-1", "unsaved-edit"]);
    } finally {
      Reflect.deleteProperty(globals, "mygo");
    }
  });

  test("createCanvasLayoutSaver 严格按 FIFO 保序提交缩放与移动并在失败时暂停队列不吞并独立撤销步", async () => {
    const store = createCanvasStore();
    const queue = new SerialQueue();
    const calls: string[] = [];
    let failFirstResize = true;
    const baseNode = makeCanvasNode({
      node: { id: "node-1", type: "image" },
      x: 100,
      y: 100,
      width: 224,
      height: 126,
      z_index: 1,
    });
    const otherNode = makeCanvasNode({
      node: { id: "node-2", type: "image" },
      x: 400,
      y: 100,
      width: 224,
      height: 126,
      z_index: 2,
    });
    store.getState().applySnapshot(makeCanvasSnapshot("project-a", [baseNode, otherNode]), 1);

    const globals = Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Projects.UpdateNodeLayout") {
            const layout = args[1] as { id: string; width: number };
            calls.push(`resize:${layout.id}:${layout.width}`);
            if (failFirstResize) {
              failFirstResize = false;
              throw new Error("layout disk error");
            }
            return undefined;
          }
          if (method === "Projects.UpdateNodePositions") {
            const positions = args[1] as Array<{ id: string; x: number }>;
            calls.push(`move:${positions.map((pos) => `${pos.id}@${pos.x}`).join(",")}`);
            return undefined;
          }
          throw new Error(`unexpected ${method}`);
        },
        on: () => () => {},
      },
    });

    try {
      const errors: string[] = [];
      const saver = createCanvasLayoutSaver({
        projectID: "project-a",
        queue,
        store,
        onApplySavedLayouts: (layouts) => {
          store.getState().applyLayouts(layouts);
        },
        onError: (msg) => errors.push(msg),
      });

      // 1) 第一次缩放失败：留在队首暂停队列
      await expect(
        saver.commitResizedLayout({ id: "node-1", x: 100, y: 100, width: 320, height: 180 }),
      ).rejects.toThrow("layout disk error");

      // 2) 失败期间继续缩放与移动：绝不越过失败队首抢先写库，也绝不合并覆盖前次缩放，且视觉覆盖层连续反映最新态
      await saver.commitResizedLayout({ id: "node-1", x: 100, y: 100, width: 480, height: 270 });
      await saver.commitMovedPositions([
        { id: "node-1", x: 180, y: 140, z_index: 5 },
        { id: "node-2", x: 480, y: 140, z_index: 6 },
      ]);
      expect(calls).toEqual(["resize:node-1:320"]);
      expect(store.getState().nodes[0]?.position).toEqual({ x: 180, y: 140 });
      expect(store.getState().nodes[0]?.data.layoutWidth).toBe(480);
      expect(store.getState().nodes[0]?.zIndex).toBe(5);

      // 3) 冲刷/重试：严格按 resize(320) -> resize(480) -> move(180) 顺序落盘并清空覆盖层
      await saver.flushPendingLayouts();
      expect(calls).toEqual([
        "resize:node-1:320",
        "resize:node-1:320",
        "resize:node-1:480",
        "move:node-1@180,node-2@480",
      ]);
      expect(store.getState().activeLayoutOverlays["node-1"]).toBeUndefined();
      expect(store.getState().records[0]?.width).toBe(480);
      expect(store.getState().records[0]?.x).toBe(180);
      expect(store.getState().records[0]?.z_index).toBe(5);
      expect(errors.at(-1)).toBe("");

      // 4) discardNode 从批量移动项中过滤已删节点并丢弃该节点的缩放项
      failFirstResize = true;
      await expect(
        saver.commitResizedLayout({ id: "node-1", x: 180, y: 140, width: 520, height: 292.5 }),
      ).rejects.toThrow("layout disk error");
      await saver.commitMovedPositions([
        { id: "node-1", x: 200, y: 160, z_index: 7 },
        { id: "node-2", x: 500, y: 160, z_index: 8 },
      ]);
      calls.length = 0;
      saver.discardNode("node-1");
      await saver.flushPendingLayouts();
      expect(calls).toEqual(["move:node-2@500"]);
    } finally {
      Reflect.deleteProperty(globals, "mygo");
    }
  });

  test("事件中心同回调重复注册互不干扰，资产和任务失效范围精确", async () => {
    let sourceUnsubscribes = 0;
    const emitter: { emit: ((change: Change) => void) | null } = { emit: null };
    const hub = createResourceEventHub((listener) => {
      emitter.emit = listener;
      return () => {
        sourceUnsubscribes += 1;
        emitter.emit = null;
      };
    });

    const received: number[] = [];
    const sharedListener = () => {
      received.push(1);
    };
    const unsub1 = hub.subscribe(sharedListener);
    const unsub2 = hub.subscribe(sharedListener);
    unsub1();
    expect(sourceUnsubscribes).toBe(0);
    emitter.emit?.({ resource: "node", id: "n1", kind: "updated", revision: 1 } as Change);
    expect(received.length).toBe(1);
    unsub2();
    expect(sourceUnsubscribes).toBe(1);

    // 验证 asset 精准失效 metadata/previews，task 进度不失效 providers/models
    const queryClient = createAppQueryClient();
    queryClient.setQueryData(queryKeys.assets.metadata("asset-1"), { id: "asset-1" });
    queryClient.setQueryData(queryKeys.assets.previews(["asset-1", "asset-2"]), {});
    queryClient.setQueryData(queryKeys.assets.previews(["asset-3"]), {});
    queryClient.setQueryData(queryKeys.providers.state(), { status: "ready", providers: [] });
    queryClient.setQueryData(queryKeys.providers.models("image"), []);
    const runningTask = makeTaskSummary({ id: "t1", provider_id: "prov-1", status: "running", progress: 0.2 });
    queryClient.setQueryData(queryKeys.tasks.project("p1"), {
      list_tasks: [runningTask],
      node_latest_tasks: [runningTask],
    });

    const invalidated: Array<{ key: string; matchedPreviews?: boolean }> = [];
    const orig = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = ((filters: {
      queryKey?: readonly unknown[];
      predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
    }) => {
      invalidated.push({
        key: JSON.stringify(filters.queryKey ?? []),
        matchedPreviews: filters.predicate
          ? filters.predicate({ queryKey: queryKeys.assets.previews(["asset-1", "asset-2"]) }) &&
            !filters.predicate({ queryKey: queryKeys.assets.previews(["asset-3"]) })
          : undefined,
      });
      return orig(filters);
    }) as typeof queryClient.invalidateQueries;

    const unsubBridge = bridgeResourceChangesToQueries(queryClient, hub.subscribe);

    // asset/deleted 精准失效对应 metadata 与包含该 ID 的 previews
    emitter.emit?.({ resource: "asset", id: "asset-1", kind: "deleted", revision: 2 } as Change);
    expect(invalidated.some((item) => item.key === JSON.stringify(queryKeys.assets.metadata("asset-1")))).toBe(true);
    expect(invalidated.some((item) => item.key === JSON.stringify(["assets", "previews"]) && item.matchedPreviews)).toBe(true);

    // task/updated 进度更新只失效 tasks.all
    invalidated.length = 0;
    emitter.emit?.({ resource: "task", id: "t1", kind: "updated", revision: 3 } as Change);
    expect(invalidated.map((item) => item.key)).toEqual([JSON.stringify(queryKeys.tasks.all)]);

    // 进度和任务终态都不再经任务缓存旁路失效供应商查询，由 provider/tasks_changed 精准驱动
    invalidated.length = 0;
    const progressingTask = makeTaskSummary({ id: "t1", provider_id: "prov-1", status: "running", progress: 0.6 });
    queryClient.setQueryData(queryKeys.tasks.project("p1"), {
      list_tasks: [progressingTask],
      node_latest_tasks: [progressingTask],
    });
    expect(invalidated).toEqual([]);
    const doneTask = makeTaskSummary({ id: "t1", provider_id: "prov-1", status: "succeeded", progress: 1 });
    queryClient.setQueryData(queryKeys.tasks.project("p1"), {
      list_tasks: [doneTask],
      node_latest_tasks: [doneTask],
    });
    expect(invalidated).toEqual([]);

    // task/created 仅失效 tasks.all
    invalidated.length = 0;
    emitter.emit?.({ resource: "task", id: "t2", kind: "created", revision: 4 } as Change);
    expect(invalidated.map((item) => item.key)).toEqual([JSON.stringify(queryKeys.tasks.all)]);

    // provider/tasks_changed 仅失效 providers.state()
    invalidated.length = 0;
    emitter.emit?.({ resource: "provider", id: "prov-1", kind: "tasks_changed", revision: 5 } as Change);
    expect(invalidated.map((item) => item.key)).toEqual([
      JSON.stringify(queryKeys.providers.state()),
    ]);

    // 普通 provider 配置或保护态切换失效状态、模型选择器、动态选项与已打开任务列表
    invalidated.length = 0;
    emitter.emit?.({ resource: "provider", id: "prov-1", kind: "updated", revision: 6 } as Change);
    expect(invalidated.map((item) => item.key)).toEqual([
      JSON.stringify(queryKeys.providers.all),
      JSON.stringify(queryKeys.tasks.all),
    ]);

    unsubBridge();
  });
});
