import { expect, test } from "bun:test";
import { createCanvasNodeFromProjectAsset } from "@/features/canvas/projectAssetPlacement";
import { ProjectAssetOperationGate } from "@/features/library/projectAssetOperations";
import { makeAsset, makeCanvasNode } from "./helpers/factories";

type PlacementDeps = Parameters<typeof createCanvasNodeFromProjectAsset>[3];

test("ProjectAssetOperationGate enforces per-asset locks, ignores stale releases, and notifies stable snapshots", () => {
  const gate = new ProjectAssetOperationGate();
  const initial = gate.getSnapshot();
  let notes = 0;
  const unsub = gate.subscribe(() => {
    notes += 1;
  });

  expect(gate.getSnapshot()).toBe(initial);
  const relA = gate.begin("asset-a", "add");
  expect(relA).not.toBeNull();
  expect(gate.operationFor("asset-a")).toBe("add");
  expect(gate.begin("asset-a", "delete")).toBeNull();
  expect(gate.begin("asset-a", "add")).toBeNull();
  expect(gate.begin("asset-b", "delete")).not.toBeNull();
  expect(gate.operationFor("asset-b")).toBe("delete");

  const locked = gate.getSnapshot();
  expect(locked).not.toBe(initial);
  expect(locked).toEqual({ "asset-a": "add", "asset-b": "delete" });
  expect(gate.getSnapshot()).toBe(locked);

  relA?.();
  expect(gate.operationFor("asset-a")).toBeNull();
  const relDel = gate.begin("asset-a", "delete");
  expect(relDel).not.toBeNull();
  gate.clear();
  const relCurr = gate.begin("asset-a", "add");
  relDel?.();
  expect(gate.operationFor("asset-a")).toBe("add");
  relCurr?.();
  expect(gate.getSnapshot()).toEqual({});
  expect(notes).toBe(7);

  unsub();
  gate.begin("asset-b", "delete")?.();
  expect(notes).toBe(7);
});

test("createCanvasNodeFromProjectAsset handles atomic create, undo, and error boundaries", async () => {
  const sample = makeAsset({ id: "asset-image", name: "参考图", has_metadata: false });
  const node = {
    id: "node-created",
    name: "参考图",
    type_locked: true,
    current_asset_id: "asset-image",
  };
  const created = makeCanvasNode({ node });
  const makeDeps = (events: string[], overrides: Partial<PlacementDeps> = {}): PlacementDeps => ({
    screenToFlowPosition: (pt) => pt,
    createCanvasNodeFromAsset: async () => created,
    deleteNodes: async (ids) => void events.push(`delete:${ids.join(",")}`),
    reloadCanvas: async (id) => void events.push(`reload:${id ?? ""}`),
    pushUndo: () => void events.push("push-undo"),
    onCommitted: (id) => void events.push(`committed:${id}`),
    ...overrides,
  });

  const events: string[] = [];
  let undo: (() => Promise<void>) | undefined;
  const deps = makeDeps(events, {
    screenToFlowPosition: (pt) => {
      events.push(`position:${pt.x},${pt.y}`);
      return { x: 320, y: 215 };
    },
    createCanvasNodeFromAsset: async (id, px, py) => {
      events.push(`create:${id}:${px},${py}`);
      return created;
    },
    pushUndo: (entry) => {
      events.push("push-undo");
      undo = entry;
    },
  });
  const res = await createCanvasNodeFromProjectAsset(
    sample,
    { x: 640, y: 430 },
    { x: -112, y: -63 },
    deps,
  );
  expect(res).toEqual({ nodeID: "node-created", refreshError: null });
  const exp =
    "position:640,430|create:asset-image:208,152|push-undo|committed:node-created|reload:node-created";
  expect(events).toEqual(exp.split("|"));
  await undo?.();
  expect(events.slice(-2)).toEqual(["delete:node-created", "reload:"]);

  const failEvents: string[] = [];
  const failure = new Error("create failed");
  const failCreate = async () => {
    throw failure;
  };
  await expect(
    createCanvasNodeFromProjectAsset(
      sample,
      { x: 100, y: 100 },
      { x: 0, y: 0 },
      makeDeps(failEvents, { createCanvasNodeFromAsset: failCreate }),
    ),
  ).rejects.toBe(failure);
  expect(failEvents).toEqual([]);

  const reloadEvents: string[] = [];
  const reloadErr = new Error("reload failed");
  const failReload = async () => {
    throw reloadErr;
  };
  const partial = await createCanvasNodeFromProjectAsset(
    sample,
    { x: 100, y: 100 },
    { x: 0, y: 0 },
    makeDeps(reloadEvents, { reloadCanvas: failReload }),
  );
  expect(partial).toEqual({ nodeID: "node-created", refreshError: reloadErr });
  expect(reloadEvents).toContain("push-undo");
});
