import { describe, expect, test } from "bun:test";
import { createResourceEventHub } from "@/api/events";
import { createCanvasStore } from "@/features/canvas/canvasStore";
import { createDeferred, SerialQueue } from "@/lib/asyncQueue";
import type { Change, NodeLayout } from "@/mygo";
import { makeCanvasNode, makeProject } from "./helpers/factories";

function makeSnapshot(projectID: string, nodes: ReturnType<typeof makeCanvasNode>[]) {
  return { project: makeProject({ id: projectID }), nodes, groups: [] };
}

async function waitForCoalesce(queue: SerialQueue, ms = 65): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  await queue.waitTail();
}

describe("startProjectSync 50ms coalescing and single pending slot", () => {
  test("coalesces burst node updates into one fetchCanvas while preserving selection, overlays, and all changed node revisions", async () => {
    const store = createCanvasStore();
    const queue = new SerialQueue();
    const channel: { emit: ((change: Change) => void) | null } = { emit: null };
    const hub = createResourceEventHub((listener) => {
      channel.emit = listener;
      return () => {
        channel.emit = null;
      };
    });

    const nodeA = makeCanvasNode({ node: { id: "node-a", name: "A" }, x: 10, y: 20, z_index: 1 });
    const nodeB = makeCanvasNode({ node: { id: "node-b", name: "B" }, x: 30, y: 40, z_index: 2 });
    const nodeC = makeCanvasNode({ node: { id: "node-c", name: "C" }, x: 50, y: 60, z_index: 3 });
    store.getState().applySnapshot(makeSnapshot("proj-1", [nodeA, nodeB, nodeC]), 10);
    store.getState().selectOnlyNode("node-a");
    store.getState().setActiveLayoutOverlays({ "node-b": { x: 999, y: 888, zIndex: 9 } });

    const invalidated: string[] = [];
    let fetchCount = 0;
    const sync = store.getState().startProjectSync({
      projectID: "proj-1",
      queue,
      getNextZIndex: () => 4,
      setNextZIndex: () => {},
      invalidateCleanTextBody: (id) => invalidated.push(id),
      discardTextState: () => {},
      discardNode: () => {},
      onNodeDeleted: () => {},
      pruneNodeUI: () => {},
      fetchCanvas: async () => {
        fetchCount += 1;
        return makeSnapshot("proj-1", [
          { ...nodeA, node: { ...nodeA.node, name: "A-v2" } },
          { ...nodeB, node: { ...nodeB.node, name: "B-v2" } },
          nodeC,
        ]);
      },
      subscribe: hub.subscribe,
    });

    channel.emit?.({ resource: "node", id: "node-a", kind: "updated", revision: 11 } as Change);
    channel.emit?.({ resource: "node", id: "node-b", kind: "updated", revision: 13 } as Change);
    channel.emit?.({
      resource: "project",
      id: "proj-1",
      kind: "canvas-updated",
      revision: 12,
    } as Change);
    channel.emit?.({ resource: "node", id: "node-a", kind: "updated", revision: 14 } as Change);

    // 50ms 合批窗内尚未触发整图拉取，但脏文本失效立即通知
    expect(fetchCount).toBe(0);
    expect(invalidated).toEqual(["node-a", "node-b", "node-a"]);

    await waitForCoalesce(queue);
    expect(fetchCount).toBe(1);
    expect(store.getState().lastRevision).toBe(14);
    expect(store.getState().nodes.find((node) => node.id === "node-a")?.data).toMatchObject({
      name: "A-v2",
      revision: 1,
    });
    expect(store.getState().nodes.find((node) => node.id === "node-b")?.data).toMatchObject({
      name: "B-v2",
      revision: 1,
    });
    expect(store.getState().nodes.find((node) => node.id === "node-c")?.data.revision).toBe(0);
    expect(store.getState().nodes.find((node) => node.id === "node-a")?.selected).toBe(true);
    expect(store.getState().nodes.find((node) => node.id === "node-b")?.position).toEqual({
      x: 999,
      y: 888,
    });
    sync.dispose();
  });

  test("merges events arriving while fetchCanvas is in-flight into a single follow-up reload", async () => {
    const store = createCanvasStore();
    const queue = new SerialQueue();
    const channel: { emit: ((change: Change) => void) | null } = { emit: null };
    const hub = createResourceEventHub((listener) => {
      channel.emit = listener;
      return () => {
        channel.emit = null;
      };
    });

    const nodeA = makeCanvasNode({ node: { id: "node-a", name: "A" } });
    const nodeB = makeCanvasNode({ node: { id: "node-b", name: "B" } });
    const nodeC = makeCanvasNode({ node: { id: "node-c", name: "C" } });
    store.getState().applySnapshot(makeSnapshot("proj-1", [nodeA, nodeB, nodeC]), 1);

    const firstFetchGate = createDeferred<void>();
    const firstFetchStarted = createDeferred<void>();
    let fetchCount = 0;
    const sync = store.getState().startProjectSync({
      projectID: "proj-1",
      queue,
      getNextZIndex: () => 1,
      setNextZIndex: () => {},
      invalidateCleanTextBody: () => {},
      discardTextState: () => {},
      discardNode: () => {},
      onNodeDeleted: () => {},
      pruneNodeUI: () => {},
      fetchCanvas: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          firstFetchStarted.resolve();
          await firstFetchGate.promise;
        }
        return makeSnapshot("proj-1", [nodeA, nodeB, nodeC]);
      },
      subscribe: hub.subscribe,
    });

    channel.emit?.({ resource: "node", id: "node-a", kind: "updated", revision: 2 } as Change);
    await new Promise((resolve) => setTimeout(resolve, 65));
    await firstFetchStarted.promise;
    expect(fetchCount).toBe(1);

    // 在途期间连发多个事件，应全部合并进单个 pending 槽
    channel.emit?.({ resource: "node", id: "node-b", kind: "updated", revision: 3 } as Change);
    channel.emit?.({ resource: "node", id: "node-c", kind: "updated", revision: 5 } as Change);
    channel.emit?.({ resource: "node", id: "node-b", kind: "updated", revision: 4 } as Change);
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(fetchCount).toBe(1);

    firstFetchGate.resolve();
    await queue.waitTail();
    // 首个在途 reload 的 finally 会同步向 queue 追加 pending 槽任务，再次等待排空
    await queue.waitTail();
    expect(fetchCount).toBe(2);
    expect(store.getState().lastRevision).toBe(5);
    expect(store.getState().nodes.map((node) => node.data.revision)).toEqual([1, 1, 1]);
    sync.dispose();
  });

  test("coalesces canvas-layout fetches without pushing global lastRevision or cross-node revisions", async () => {
    const store = createCanvasStore();
    const queue = new SerialQueue();
    const channel: { emit: ((change: Change) => void) | null } = { emit: null };
    const hub = createResourceEventHub((listener) => {
      channel.emit = listener;
      return () => {
        channel.emit = null;
      };
    });

    const nodeA = makeCanvasNode({ node: { id: "node-a" }, x: 0, y: 0, z_index: 1 });
    const nodeB = makeCanvasNode({ node: { id: "node-b" }, x: 100, y: 0, z_index: 2 });
    store.getState().applySnapshot(makeSnapshot("proj-1", [nodeA, nodeB]), 10);
    store.getState().selectOnlyNode("node-b");
    store.getState().setActiveLayoutOverlays({ "node-a": { x: 777, y: 666, zIndex: 5 } });

    const layoutBatches: string[][] = [];
    const sync = store.getState().startProjectSync({
      projectID: "proj-1",
      queue,
      getNextZIndex: () => 3,
      setNextZIndex: () => {},
      invalidateCleanTextBody: () => {},
      discardTextState: () => {},
      discardNode: () => {},
      onNodeDeleted: () => {},
      pruneNodeUI: () => {},
      fetchLayouts: async (_projectID, nodeIDs) => {
        layoutBatches.push([...nodeIDs]);
        const items: NodeLayout[] = nodeIDs.map((id) =>
          id === "node-a"
            ? { id, x: 50, y: 60, width: 224, height: 126, z_index: 4 }
            : { id, x: 150, y: 160, width: 224, height: 126, z_index: 5 },
        );
        return items;
      },
      fetchCanvas: async () => makeSnapshot("proj-1", [nodeA, nodeB]),
      subscribe: hub.subscribe,
    });

    channel.emit?.({
      resource: "canvas-layout",
      id: "proj-1",
      kind: "updated",
      layout: { node_ids: ["node-a"] },
      revision: 12,
    } as Change);
    channel.emit?.({
      resource: "canvas-layout",
      id: "proj-1",
      kind: "updated",
      layout: { node_ids: ["node-b", "node-a"] },
      revision: 11,
    } as Change);
    expect(layoutBatches).toEqual([]);

    await waitForCoalesce(queue);
    expect(layoutBatches).toEqual([["node-a", "node-b"]]);
    expect(store.getState().lastRevision).toBe(10);
    // 拖拽叠层覆盖 node-a 的展示位置，node-b 正常更新且保持选中
    expect(store.getState().nodes.find((node) => node.id === "node-a")?.position).toEqual({
      x: 777,
      y: 666,
    });
    expect(store.getState().records.find((record) => record.node.id === "node-a")).toMatchObject({
      x: 50,
      y: 60,
    });
    expect(store.getState().nodes.find((node) => node.id === "node-b")).toMatchObject({
      position: { x: 150, y: 160 },
      selected: true,
    });
    // node-b 仅收到 r11，不能被 node-a 的 r12 污染；node-a 的 r11 应被拒绝
    expect(
      store
        .getState()
        .applyLayouts([{ id: "node-a", x: 1, y: 1, width: 224, height: 126, z_index: 1 }], 11),
    ).toBe(false);
    expect(
      store
        .getState()
        .applyLayouts([{ id: "node-b", x: 2, y: 2, width: 224, height: 126, z_index: 1 }], 11),
    ).toBe(true);

    // dispose 取消尚未触发的 50ms 定时器
    layoutBatches.length = 0;
    channel.emit?.({
      resource: "canvas-layout",
      id: "proj-1",
      kind: "updated",
      layout: { node_ids: ["node-b"] },
      revision: 13,
    } as Change);
    sync.dispose();
    await waitForCoalesce(queue);
    expect(layoutBatches).toEqual([]);
  });
});
