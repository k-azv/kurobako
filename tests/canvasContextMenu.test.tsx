import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { Edge } from "@xyflow/react";
import type { CanvasNode } from "@/mygo";

let canvasContextMenu: typeof import("@/features/canvas/CanvasContextMenu");
let menuHelpers: typeof import("@/components/ui/menu");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  canvasContextMenu = await import("@/features/canvas/CanvasContextMenu");
  menuHelpers = await import("@/components/ui/menu");
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function selectionEdge(id: string, source: string, target: string): Edge {
  return { id, source, target, selected: true };
}

async function renderSelectionMenu({
  taskLocked = false,
  onDeleteSelection,
}: {
  taskLocked?: boolean;
  onDeleteSelection: (
    nodeIDs: string[],
    edges: Array<{ id: string; source: string; target: string }>,
  ) => void;
}) {
  const { createRoot } = await import("react-dom/client");
  const { CanvasContextMenu } = canvasContextMenu;
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  const edges = [selectionEdge("independent", "node-c", "node-d")];
  await act(async () => {
    root.render(
      <CanvasContextMenu
        menu={{
          kind: "selection",
          anchor: menuHelpers.menuPointAnchor(12, 18),
          returnFocus: null,
          nodeIDs: ["node-a", "node-b"],
          edges: edges.map(({ id, source, target }) => ({ id, source, target })),
          taskLocked,
        }}
        onClose={() => {}}
        onAdd={() => {}}
        onImportLocal={() => {}}
        onFitView={() => {}}
        onPreview={() => {}}
        onMetadata={() => {}}
        onReplace={() => {}}
        onExport={() => {}}
        onSaveLibrary={() => {}}
        onSavePrompt={() => {}}
        onEditText={() => {}}
        onRename={() => {}}
        onDeleteNodes={() => {}}
        onDeleteSelection={onDeleteSelection}
        onDisconnect={() => {}}
      />,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  return {
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("canvas selection menu", () => {
  test("renders both counts and executes with the same targets", async () => {
    const calls: Array<{
      nodeIDs: string[];
      edges: Array<{ id: string; source: string; target: string }>;
    }> = [];
    const rendered = await renderSelectionMenu({
      onDeleteSelection: (nodeIDs, edges) => calls.push({ nodeIDs, edges }),
    });
    try {
      const item = document.querySelector<HTMLElement>('[data-testid="selection-context-delete"]');
      expect(item?.textContent).toContain("删除 2 个节点、1 条连线");
      await act(async () => {
        item!.click();
      });
      expect(calls).toEqual([
        {
          nodeIDs: ["node-a", "node-b"],
          edges: [{ id: "independent", source: "node-c", target: "node-d" }],
        },
      ]);
    } finally {
      await rendered.unmount();
    }
  });

  test("disables deletion when any selected node is task-locked", async () => {
    let calls = 0;
    const rendered = await renderSelectionMenu({
      taskLocked: true,
      onDeleteSelection: () => {
        calls += 1;
      },
    });
    try {
      const item = document.querySelector<HTMLElement>('[data-testid="selection-context-delete"]');
      expect(item?.hasAttribute("data-disabled")).toBe(true);
      await act(async () => {
        item!.click();
      });
      expect(calls).toBe(0);
    } finally {
      await rendered.unmount();
    }
  });
});

async function renderNodeMenu({
  taskLocked,
  onRename,
  exportBusy = false,
  onExport = () => {},
}: {
  taskLocked: boolean;
  onRename: (nodeID: string) => void;
  exportBusy?: boolean;
  onExport?: (nodeID: string) => void;
}) {
  const { createRoot } = await import("react-dom/client");
  const { CanvasContextMenu } = canvasContextMenu;
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  const record: CanvasNode = {
    node: {
      node_references: [],
      draft_assets: [],
      id: "node-a",
      project_id: "project",
      type: "image",
      name: "雨夜街道",
      name_is_auto: false,
      type_locked: true,
      current_asset_id: "",
      selected_version_id: "",
      next_version_number: 1,
      version_count: 0,
      text_body: "",
      media: {
        duration_ms: 0,
        fps: 0,
        name: "镜头.png",
        mime_type: "image/png",
        media_url: "/media/镜头.png",
        size_bytes: 1,
        width: 1,
        height: 1,
        has_metadata: false,
      },
    },
    x: 0,
    y: 0,
    width: 224,
    height: 126,
    z_index: 1,
  };
  await act(async () => {
    root.render(
      <CanvasContextMenu
        menu={{
          kind: "node",
          anchor: menuHelpers.menuPointAnchor(12, 18),
          returnFocus: null,
          nodeID: "node-a",
          selectedIDs: ["node-a"],
          taskLocked,
        }}
        record={record}
        onClose={() => {}}
        onAdd={() => {}}
        onImportLocal={() => {}}
        onFitView={() => {}}
        onPreview={() => {}}
        onMetadata={() => {}}
        onReplace={() => {}}
        onExport={onExport}
        exportBusy={exportBusy}
        onSaveLibrary={() => {}}
        onSavePrompt={() => {}}
        onEditText={() => {}}
        onRename={onRename}
        onDeleteNodes={() => {}}
        onDeleteSelection={() => {}}
        onDisconnect={() => {}}
      />,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  return {
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("node rename stays available while a generation task locks the node", async () => {
  const calls: string[] = [];
  const rendered = await renderNodeMenu({
    taskLocked: true,
    onRename: (nodeID) => calls.push(nodeID),
  });
  try {
    const item = document.querySelector<HTMLElement>('[data-testid="node-context-rename"]');
    expect(item?.textContent).toContain("重命名");
    expect(item?.hasAttribute("data-disabled")).toBe(false);
    await act(async () => item!.click());
    expect(calls).toEqual(["node-a"]);
  } finally {
    await rendered.unmount();
  }
});

test("node export is disabled while the shared save state is in flight", async () => {
  const calls: string[] = [];
  const rendered = await renderNodeMenu({
    taskLocked: false,
    onRename: () => {},
    exportBusy: true,
    onExport: (nodeID) => calls.push(nodeID),
  });
  try {
    const item = document.querySelector<HTMLElement>('[data-testid="node-context-export"]');
    expect(item?.textContent).toContain("正在保存");
    expect(item?.hasAttribute("data-disabled")).toBe(true);
    await act(async () => item!.click());
    expect(calls).toEqual([]);
  } finally {
    await rendered.unmount();
  }
});
