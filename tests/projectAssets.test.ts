import { expect, test } from "bun:test";
import {
  createCanvasNodeFromProjectAsset,
  defaultNodePlacement,
  type FlowInstance,
} from "@/features/canvas/projectAssetPlacement";
import { createProjectAssetOperationGate } from "@/features/library/libraryTypes";
import { makeAsset, makeCanvasNode } from "./helpers/factories";

type PlacementDeps = Parameters<typeof createCanvasNodeFromProjectAsset>[3];

test("ProjectAssetOperationGate enforces per-asset locks, ignores stale releases, and notifies stable snapshots", () => {
  const gate = createProjectAssetOperationGate();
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

test("createCanvasNodeFromProjectAsset handles atomic create and error boundaries", async () => {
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
    reloadCanvas: async (id) => void events.push(`reload:${id ?? ""}`),
    onCommitted: (id) => void events.push(`committed:${id}`),
    ...overrides,
  });

  const events: string[] = [];
  const deps = makeDeps(events, {
    screenToFlowPosition: (pt) => {
      events.push(`position:${pt.x},${pt.y}`);
      return { x: 320, y: 215 };
    },
    createCanvasNodeFromAsset: async (id, px, py) => {
      events.push(`create:${id}:${px},${py}`);
      return created;
    },
  });
  const res = await createCanvasNodeFromProjectAsset(
    sample,
    { x: 640, y: 430 },
    { x: -112, y: -63 },
    deps,
  );
  expect(res).toEqual({ nodeID: "node-created", refreshError: null });
  const exp = "position:640,430|create:asset-image:208,152|committed:node-created|reload:node-created";
  expect(events).toEqual(exp.split("|"));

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
  expect(reloadEvents).toContain("committed:node-created");
});

test("defaultNodePlacement avoids existing nodes across wide grids, narrow clamped viewports, and occupied slots", () => {
  const prevWidth = window.innerWidth;
  const prevHeight = window.innerHeight;
  const flow = {
    getZoom: () => 1,
    flowToScreenPosition: (pt: { x: number; y: number }) => pt,
    screenToFlowPosition: (pt: { x: number; y: number }) => pt,
  } as unknown as FlowInstance;
  const fakeCanvas = (width: number, height: number) =>
    ({
      getBoundingClientRect: () =>
        ({ left: 0, top: 0, right: width, bottom: height, width, height }) as DOMRect,
    }) as HTMLElement;
  const overlapsAny = (
    pos: { x: number; y: number },
    existing: readonly { x: number; y: number; width?: number; height?: number }[],
    size = { width: 224, height: 126 },
  ) =>
    existing.some((box) => {
      const boxW = box.width ?? 224;
      const boxH = box.height ?? 126;
      return (
        pos.x < box.x + boxW &&
        pos.x + size.width > box.x &&
        pos.y < box.y + boxH &&
        pos.y + size.height > box.y
      );
    });

  try {
    Object.assign(window, { innerWidth: 1280, innerHeight: 800 });
    const wideCanvas = fakeCanvas(1280, 800);
    const wideNodes: Array<{ x: number; y: number; width: number; height: number }> = [];
    for (let idx = 0; idx < 12; idx += 1) {
      const pos = defaultNodePlacement(flow, wideCanvas, wideNodes);
      expect(overlapsAny(pos, wideNodes)).toBe(false);
      wideNodes.push({ ...pos, width: 224, height: 126 });
    }

    // Legacy slot (100, 100) occupied: skips to next free legacy slot without overlap
    const occupiedFirst = defaultNodePlacement(flow, wideCanvas, [
      { x: 100, y: 100, width: 224, height: 126 },
    ]);
    expect(overlapsAny(occupiedFirst, [{ x: 100, y: 100 }])).toBe(false);

    // Exhausted wide fallback offsets without canvas bounds: 10th node expands to non-overlapping grid
    const centerSlots: Array<{ x: number; y: number; width: number; height: number }> = [];
    for (let idx = 0; idx < 10; idx += 1) {
      const pos = defaultNodePlacement(flow, null, centerSlots);
      expect(overlapsAny(pos, centerSlots)).toBe(false);
      centerSlots.push({ ...pos, width: 224, height: 126 });
    }

    // Narrow viewport (360x420): 8+ nodes never overlap or land on identical coordinates
    Object.assign(window, { innerWidth: 360, innerHeight: 420 });
    const narrowCanvas = fakeCanvas(360, 420);
    const narrowNodes: Array<{ x: number; y: number; width: number; height: number }> = [];
    for (let idx = 0; idx < 9; idx += 1) {
      const pos = defaultNodePlacement(flow, narrowCanvas, narrowNodes);
      expect(overlapsAny(pos, narrowNodes)).toBe(false);
      const duplicate = narrowNodes.some(
        (existing) => Math.abs(existing.x - pos.x) < 24 && Math.abs(existing.y - pos.y) < 24,
      );
      expect(duplicate).toBe(false);
      narrowNodes.push({ ...pos, width: 224, height: 126 });
    }

    // Narrow viewport (600x600) completely covered by an enlarged 900x900 node expands outside with zero overlap
    Object.assign(window, { innerWidth: 600, innerHeight: 600 });
    const coveredCanvas = fakeCanvas(600, 600);
    const hugeExisting = [{ x: -150, y: -150, width: 900, height: 900 }];
    const escaped = defaultNodePlacement(flow, coveredCanvas, hugeExisting);
    expect(overlapsAny(escaped, hugeExisting)).toBe(false);

    // Custom targetSize avoids overlap using the incoming node's real dimensions
    const targetAudioSize = { width: 224, height: 64 };
    const slotWithAudio = defaultNodePlacement(
      flow,
      coveredCanvas,
      [{ x: 100, y: 100, width: 224, height: 126 }],
      targetAudioSize,
    );
    expect(
      overlapsAny(slotWithAudio, [{ x: 100, y: 100, width: 224, height: 126 }], targetAudioSize),
    ).toBe(false);
    const tallTarget = { width: 400, height: 300 };
    const wideBlocker = [{ x: 100, y: 100, width: 1200, height: 1200 }];
    const wideEscaped = defaultNodePlacement(flow, coveredCanvas, wideBlocker, tallTarget);
    expect(overlapsAny(wideEscaped, wideBlocker, tallTarget)).toBe(false);
  } finally {
    Object.assign(window, { innerWidth: prevWidth, innerHeight: prevHeight });
  }
});
