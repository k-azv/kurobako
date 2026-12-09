import { describe, expect, test } from "bun:test";
import type { Canvas, Change } from "@/api/client";
import { createResourceEventHub, readChangeRevision } from "@/api/events";
import {
  bridgeResourceChangesToQueries,
  createAppQueryClient,
  queryKeys,
} from "@/api/queries";
import { createCanvasStore } from "@/features/canvas/canvasStore";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { makeCanvasNode, makeProject, makeTaskSummary } from "./helpers/factories";

function makeCanvasSnapshot(
  projectID: string,
  nodes: Canvas["nodes"],
  projectName = "测试项目",
): Canvas {
  return {
    project: makeProject({ id: projectID, name: projectName }),
    nodes,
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

    // applyPositions 同样遵循单调去重
    expect(store.getState().applyPositions([{ id: "node-1", x: 999, y: 999, z_index: 9 }], 4)).toBe(
      false,
    );
    expect(store.getState().nodes[0]?.position).toEqual({ x: 50, y: 60 });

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
    const runningTask = makeTaskSummary({ id: "task-1", node_id: "node-2", status: "running" });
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
    store.getState().setActiveDragPositions({ "node-drag": { x: 145, y: 185, zIndex: 10 } });
    expect(store.getState().nodes[0]?.position).toEqual({ x: 145, y: 185 });
    expect(store.getState().nodes[0]?.zIndex).toBe(10);
    expect(store.getState().nodes[1]).toBe(staticBeforeDrag);
    expect(store.getState().records[0]?.x).toBe(100);

    // 拖拽期间收到服务端位置或快照刷新，被拖拽节点不得回弹
    store.getState().applyPositions(
      [
        { id: "node-drag", x: 110, y: 110, z_index: 1 },
        { id: "node-static", x: 320, y: 140, z_index: 2 },
      ],
      2,
    );
    expect(store.getState().nodes[0]?.position).toEqual({ x: 145, y: 185 });
    expect(store.getState().nodes[1]?.position).toEqual({ x: 320, y: 140 });
    expect(store.getState().records[0]?.x).toBe(110);

    // 结束拖拽后释放局部坐标，节点平滑对齐最新服务端记录
    store.getState().clearActiveDragPositions(["node-drag"]);
    expect(store.getState().activeDragPositions["node-drag"]).toBeUndefined();
    expect(store.getState().nodes[0]?.position).toEqual({ x: 110, y: 110 });

    // applyFlowNodeChanges 在拖拽帧仅更新局部瞬态坐标与 dragging 标记，保持静止节点引用
    const staticBeforeFlowDrag = store.getState().nodes[1];
    store.getState().applyFlowNodeChanges(
      [{ id: "node-drag", type: "position", dragging: true, position: { x: 260, y: 310 } }],
      new Map([["node-drag", 12]]),
    );
    expect(store.getState().nodes[0]?.position).toEqual({ x: 260, y: 310 });
    expect(store.getState().nodes[0]?.dragging).toBe(true);
    expect(store.getState().activeDragPositions["node-drag"]).toEqual({
      x: 260,
      y: 310,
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

    const layoutEvents: Array<[string[], number]> = [];
    const canvasEvents: string[] = [];
    const unsubCanvas = store.getState().subscribeCanvasChanges(
      {
        onLayoutChanged: (nodeIDs, revision) => layoutEvents.push([nodeIDs, revision]),
        onCanvasChanged: (change) => canvasEvents.push(`${change.resource}:${change.revision}`),
      },
      hub.subscribe,
    );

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
    expect(layoutEvents).toEqual([[["node-1"], 7]]);
    expect(hub.getLastRevision()).toBe(7);

    sourceChannel.emit?.({
      resource: "node",
      id: "node-1",
      kind: "updated",
      revision: 8,
    } as Change);
    expect(canvasEvents).toEqual(["node:8"]);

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
    unsubCanvas();
    expect(sourceUnsubscribes).toBe(0);
    unsubQueries();
    expect(sourceUnsubscribes).toBe(1);
  });

  test("startProjectSync 管理初始 readState、仅位置拉取、删除清理与 StrictMode 丢弃", async () => {
    const store = createCanvasStore();
    const queue = new CanvasSerialQueue();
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
      discardPosition: () => {},
      onNodeDeleted: (id) => deleted.push(id),
      pruneNodeUI: (live) => pruned.push(live),
      fetchCanvas: async (pid) => {
        fetchedCanvas.push(pid);
        if (failLoad) throw new Error("offline");
        return makeCanvasSnapshot(pid, nodes);
      },
      fetchPositions: async (pid, ids) => {
        fetchedPositions.push([pid, ids]);
        return [{ id: "node-a", x: 120, y: 240, z_index: 9 }];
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
    await queue.waitTail();
    expect(store.getState().readState).toBe("ready");
    expect(nextZ).toBe(5);
    expect([...pruned[0]!]).toEqual(["node-a", "node-b"]);

    // canvas-layout 仅调用 GetCanvasPositions 而不整图重读
    fetchedCanvas.length = 0;
    hubChannel.emit?.({
      resource: "canvas-layout",
      id: "project-a",
      kind: "updated",
      layout: { node_ids: ["node-a"] },
      revision: 2,
    } as Change);
    await queue.waitTail();
    expect(fetchedPositions).toEqual([["project-a", ["node-a"]]]);
    expect(fetchedCanvas).toEqual([]);
    expect(store.getState().nodes[0]).toMatchObject({ position: { x: 120, y: 240 }, zIndex: 9 });
    expect(nextZ).toBe(10);

    // 节点删除事件清理文本与 UI，并触发画布重读
    nodes.pop();
    hubChannel.emit?.({ resource: "node", id: "node-b", kind: "deleted", revision: 3 } as Change);
    await queue.waitTail();
    expect(invalidated).toContain("node-b");
    expect(deleted).toEqual(["node-b"]);
    expect(discardedText).toContain("node-b");
    expect(store.getState().nodes.map((node) => node.id)).toEqual(["node-a"]);

    // dispose 后忽略后续事件
    fetchedCanvas.length = 0;
    sync.dispose();
    hubChannel.emit?.({ resource: "project", id: "project-a", kind: "updated", revision: 4 } as Change);
    await queue.waitTail();
    expect(fetchedCanvas).toEqual([]);
  });
});
