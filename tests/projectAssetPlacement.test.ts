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
      type_locked: true,
      current_asset_id: "",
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
  test("creates and binds a same-kind node, then registers node-only undo", async () => {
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
        createCanvasNode: async (kind, positionX, positionY) => {
          events.push(`create:${kind}:${positionX},${positionY}`);
          return canvasNode();
        },
        bindNodeContent: async (nodeID, assetID) => {
          events.push(`bind:${nodeID}:${assetID}`);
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
      "create:image:208,152",
      "bind:node-created:asset-image",
      "push-undo",
      "committed:node-created",
      "reload:node-created",
    ]);

    await undo?.();
    expect(events).toEqual([
      "position:640,430",
      "create:image:208,152",
      "bind:node-created:asset-image",
      "push-undo",
      "committed:node-created",
      "reload:node-created",
      "delete:node-created",
      "reload:",
    ]);
  });

  test("removes the incomplete node and rethrows a binding failure", async () => {
    const events: string[] = [];
    const failure = new Error("bind failed");

    await expect(
      createCanvasNodeFromProjectAsset(
        asset(),
        { x: 100, y: 100 },
        { x: 0, y: 0 },
        {
          screenToFlowPosition: (point) => point,
          createCanvasNode: async () => canvasNode(),
          bindNodeContent: async () => {
            throw failure;
          },
          deleteNodes: async (ids) => {
            events.push(`delete:${ids.join(",")}`);
          },
          reloadCanvas: async () => {},
          pushUndo: () => {
            events.push("push-undo");
          },
          onCommitted: () => {},
        },
      ),
    ).rejects.toBe(failure);

    expect(events).toEqual(["delete:node-created"]);
  });

  test("reports cleanup failure while keeping the binding failure as the cause", async () => {
    const bindFailure = new Error("bind failed");
    const cleanupFailure = new Error("delete failed");

    let thrown: unknown;
    try {
      await createCanvasNodeFromProjectAsset(
        asset(),
        { x: 100, y: 100 },
        { x: 0, y: 0 },
        {
          screenToFlowPosition: (point) => point,
          createCanvasNode: async () => canvasNode(),
          bindNodeContent: async () => {
            throw bindFailure;
          },
          deleteNodes: async () => {
            throw cleanupFailure;
          },
          reloadCanvas: async () => {},
          pushUndo: () => {},
          onCommitted: () => {},
        },
      );
    } catch (cause) {
      thrown = cause;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("bind failed");
    expect((thrown as Error).message).toContain("delete failed");
    expect((thrown as Error).cause).toBe(bindFailure);
  });
});

describe("createCanvasNodeFromProjectAsset", () => {

  test("keeps the completed node and undo when only the canvas reload fails", async () => {
    const refreshFailure = new Error("reload failed");
    let undoPushed = false;

    const result = await createCanvasNodeFromProjectAsset(
      asset(),
      { x: 100, y: 100 },
      { x: 0, y: 0 },
      {
        screenToFlowPosition: (point) => point,
        createCanvasNode: async () => canvasNode(),
        bindNodeContent: async () => {},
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
