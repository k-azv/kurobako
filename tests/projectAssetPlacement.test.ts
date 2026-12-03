import { describe, expect, test } from "bun:test";
import { createCanvasNodeFromProjectAsset } from "@/features/canvas/projectAssetPlacement";
import type { Asset, CanvasNode } from "@/mygo";

function asset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: "asset-image",
    project_id: "project",
    kind: "image",
    blob_id: "blob-image",
    text_body: "",
    name: "参考图",
    mime_type: "image/png",
    relative_path: "images/reference.png",
    size_bytes: 128,
    duration_ms: 0,
    fps: 0,
    width: 320,
    height: 180,
    media_url: "",
    has_metadata: false,
    ...overrides,
  };
}

function canvasNode(id = "node-created"): CanvasNode {
  return {
    node: {
      node_references: [],
      draft_assets: [],
      id,
      project_id: "project",
      type: "image",
      name: "参考图",
      name_is_auto: true,
      type_locked: true,
      current_asset_id: "asset-image",
      selected_version_id: "",
      next_version_number: 1,
      version_count: 0,
      text_body: "",
    },
    x: 0,
    y: 0,
    width: 224,
    height: 126,
    z_index: 1,
  };
}

describe("createCanvasNodeFromProjectAsset", () => {
  test("creates the asset-bound node in one call, then registers node-only undo", async () => {
    const events: string[] = [];
    let undo: (() => Promise<void>) | undefined;
    const result = await createCanvasNodeFromProjectAsset(
      asset(),
      { x: 640, y: 430 },
      { x: -112, y: -63 },
      {
        screenToFlowPosition: (point) => {
          events.push(`position:${point.x},${point.y}`);
          return { x: 320, y: 215 };
        },
        createCanvasNodeFromAsset: async (assetID, positionX, positionY) => {
          events.push(`create:${assetID}:${positionX},${positionY}`);
          return canvasNode();
        },
        deleteNodes: async (ids) => {
          events.push(`delete:${ids.join(",")}`);
        },
        reloadCanvas: async (nodeID) => {
          events.push(`reload:${nodeID ?? ""}`);
        },
        pushUndo: (entry) => {
          events.push("push-undo");
          undo = entry;
        },
        onCommitted: (nodeID) => {
          events.push(`committed:${nodeID}`);
        },
      },
    );

    expect(result).toEqual({ nodeID: "node-created", refreshError: null });
    expect(events).toEqual([
      "position:640,430",
      "create:asset-image:208,152",
      "push-undo",
      "committed:node-created",
      "reload:node-created",
    ]);

    await undo?.();
    expect(events).toEqual([
      "position:640,430",
      "create:asset-image:208,152",
      "push-undo",
      "committed:node-created",
      "reload:node-created",
      "delete:node-created",
      "reload:",
    ]);
  });

  test("propagates an atomic creation failure without registering undo", async () => {
    const events: string[] = [];
    const failure = new Error("create failed");

    await expect(
      createCanvasNodeFromProjectAsset(
        asset(),
        { x: 100, y: 100 },
        { x: 0, y: 0 },
        {
          screenToFlowPosition: (point) => point,
          createCanvasNodeFromAsset: async () => {
            throw failure;
          },
          deleteNodes: async (ids) => {
            events.push(`delete:${ids.join(",")}`);
          },
          reloadCanvas: async () => {},
          pushUndo: () => {
            events.push("push-undo");
          },
          onCommitted: () => {
            events.push("committed");
          },
        },
      ),
    ).rejects.toBe(failure);

    expect(events).toEqual([]);
  });

  test("keeps the completed node and undo when only the canvas reload fails", async () => {
    const refreshFailure = new Error("reload failed");
    let undoPushed = false;

    const result = await createCanvasNodeFromProjectAsset(
      asset(),
      { x: 100, y: 100 },
      { x: 0, y: 0 },
      {
        screenToFlowPosition: (point) => point,
        createCanvasNodeFromAsset: async () => canvasNode(),
        deleteNodes: async () => {},
        reloadCanvas: async () => {
          throw refreshFailure;
        },
        pushUndo: () => {
          undoPushed = true;
        },
        onCommitted: () => {},
      },
    );

    expect(result).toEqual({ nodeID: "node-created", refreshError: refreshFailure });
    expect(undoPushed).toBe(true);
  });
});
