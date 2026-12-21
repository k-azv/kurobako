import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { describe, expect, spyOn, test } from "bun:test";
import type { Edge } from "@xyflow/react";
import {
  CanvasContextMenu,
  collectSelectionMenuTargets,
  createCanvasKeyboardMenu,
  selectionMenuDeleteLabel,
  type CanvasMenu,
} from "@/features/canvas/CanvasContextMenu";
import { menuPointAnchor } from "@/components/ui/menu";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import type { CanvasNode } from "@/mygo";
import { click, flushMicrotasks, render } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode } from "./helpers/factories";

import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
const mkEdge = (id: string, source: string, target: string, selected = true): Edge => ({
  id,
  source,
  target,
  selected,
});
const menuSeq = (testID: string): string[] =>
  Array.from(
    document.querySelectorAll<HTMLElement>(
      `[data-testid="${testID}"] [role="menuitem"], [data-testid="${testID}"] [role="separator"]`,
    ),
  ).map((entry) =>
    entry.getAttribute("role") === "separator" ? "separator" : (entry.dataset.testid ?? ""),
  );
const mediaRec = (hasMetadata: boolean): CanvasNode =>
  makeCanvasNode({
    node: makeNode({
      id: "node-a",
      type: "image",
      name: "雨夜街道",
      name_is_auto: false,
      type_locked: true,
      media: makeMediaPreview({
        name: "镜头.png",
        media_url: "/media/镜头.png",
        has_metadata: hasMetadata,
      }),
    }),
  });

const noop = () => {};
type MenuProps = Parameters<typeof CanvasContextMenu>[0];
const baseProps = {
  onClose: noop,
  onAdd: noop,
  onImportLocal: noop,
  onFitView: noop,
  onPreview: noop,
  onMetadata: noop,
  onReplace: noop,
  onExport: noop,
  onSaveLibrary: noop,
  onSavePrompt: noop,
  onEditText: noop,
  onRename: noop,
  onDeleteNodes: noop,
  onDeleteSelection: noop,
  onDisconnect: noop,
};
const anchor = menuPointAnchor(12, 18);
const nodeMenu = (taskLocked: boolean) => ({
  kind: "node" as const,
  anchor,
  returnFocus: null,
  nodeID: "node-a",
  selectedIDs: ["node-a"],
  taskLocked,
});
const renderMenu = async (overrides: Partial<MenuProps> & Pick<MenuProps, "menu">) => {
  const view = await render(<CanvasContextMenu {...baseProps} {...overrides} />);
  await flushMicrotasks(2);
  return view;
};

describe("canvas selection and context menus", () => {
  test("filters independent selected edges and formats delete labels", () => {
    const targets = collectSelectionMenuTargets(
      [{ id: "node-a" }, { id: "node-b" }],
      [
        mkEdge("in", "node-a", "node-b"),
        mkEdge("from", "node-a", "node-c"),
        mkEdge("to", "node-d", "node-b"),
        mkEdge("ind", "node-c", "node-d"),
        mkEdge("off", "node-c", "node-d", false),
      ],
    );
    expect(targets).toEqual({
      nodeIDs: ["node-a", "node-b"],
      edges: [{ id: "ind", source: "node-c", target: "node-d" }],
    });
    expect(selectionMenuDeleteLabel(targets)).toBe("删除 2 个节点、1 条连线");
    expect(selectionMenuDeleteLabel({ nodeIDs: ["node-a"], edges: [] })).toBe("删除 1 个节点");
    expect(
      selectionMenuDeleteLabel({
        nodeIDs: [],
        edges: [
          { id: "e1", source: "c", target: "d" },
          { id: "e2", source: "e", target: "f" },
        ],
      }),
    ).toBe("删除 2 条连线");
  });

  test("renders selection delete label, executes with targets, and respects task lock", async () => {
    const calls: Array<{
      nodeIDs: string[];
      edges: Array<{ id: string; source: string; target: string }>;
    }> = [];
    const edges = [{ id: "independent", source: "node-c", target: "node-d" }];
    const selEl = (taskLocked: boolean) => (
      <CanvasContextMenu
        {...baseProps}
        menu={{
          kind: "selection",
          anchor,
          returnFocus: null,
          nodeIDs: ["node-a", "node-b"],
          edges,
          taskLocked,
        }}
        onDeleteSelection={(nodeIDs, nextEdges) => calls.push({ nodeIDs, edges: nextEdges })}
      />
    );
    const view = await render(selEl(false));
    await flushMicrotasks(2);
    expect(view.byTestID("selection-context-delete").textContent).toContain(
      "删除 2 个节点、1 条连线",
    );
    await click(view.byTestID("selection-context-delete"));
    expect(calls).toEqual([{ nodeIDs: ["node-a", "node-b"], edges }]);

    await view.rerender(selEl(true));
    await flushMicrotasks(2);
    expect(view.byTestID("selection-context-delete").hasAttribute("data-disabled")).toBe(true);
    await click(view.byTestID("selection-context-delete"));
    expect(calls).toHaveLength(1);
  });

  test("keeps rename available under task lock and disables export while saving", async () => {
    const [renames, exports]: [string[], string[]] = [[], []];
    const view = await renderMenu({
      menu: nodeMenu(true),
      record: mediaRec(false),
      exportBusy: true,
      onRename: (id) => renames.push(id),
      onExport: (id) => exports.push(id),
    });
    expect(view.byTestID("node-context-rename").textContent).toContain("重命名");
    expect(view.byTestID("node-context-rename").hasAttribute("data-disabled")).toBe(false);
    await click(view.byTestID("node-context-rename"));
    expect(renames).toEqual(["node-a"]);
    expect(view.byTestID("node-context-export").textContent).toContain("正在保存");
    expect(view.byTestID("node-context-export").hasAttribute("data-disabled")).toBe(true);
    await click(view.byTestID("node-context-export"));
    expect(exports).toEqual([]);
  });

  test.each<[string, string, CanvasNode | undefined, string]>([
    [
      "media node with metadata",
      "node-context-menu",
      mediaRec(true),
      "preview,metadata,|,rename,replace,|,save-prompt,save-library,export,|,delete",
    ],
    [
      "media node without metadata",
      "node-context-menu",
      mediaRec(false),
      "preview,|,rename,replace,|,save-library,export,|,delete",
    ],
    [
      "text node",
      "node-context-menu",
      makeCanvasNode({
        node: makeNode({
          id: "node-a",
          type: "text",
          name: "剧本",
          name_is_auto: false,
          text_body: "正文",
        }),
      }),
      "edit,rename,|,save-library,|,delete",
    ],
    [
      "empty media node",
      "node-context-menu",
      makeCanvasNode({ node: makeNode({ id: "node-a", type: "image", name: "雨夜街道" }) }),
      "import,rename,|,delete",
    ],
    [
      "blank canvas pane",
      "canvas-context-menu",
      undefined,
      "add-text,add-image,add-video,add-audio,|,import-media,|,fit-view",
    ],
  ])("groups items cleanly for %s", async (_label, menuTestID, record, spec) => {
    const prefix = record ? "node-context-" : "context-";
    await renderMenu({
      menu: record
        ? nodeMenu(false)
        : { kind: "pane", anchor, returnFocus: null, clientX: 12, clientY: 18 },
      record,
    });
    expect(menuSeq(menuTestID)).toEqual(
      spec.split(",").map((token) => (token === "|" ? "separator" : `${prefix}${token}`)),
    );
  });

  test("opens node menu on Shift+F10 when focus is on main card and escapes special IDs", () => {
    const specialID = "node:a.b";
    const escapeSpy = spyOn(Object.getPrototypeOf(CSS), "escape");
    try {
      const canvasEl = document.createElement("div");
      const nodeEl = document.createElement("div");
      nodeEl.className = "react-flow__node";
      nodeEl.dataset.id = specialID;
      const mainCard = document.createElement("div");
      mainCard.dataset.canvasMainCard = specialID;
      nodeEl.appendChild(mainCard);
      canvasEl.appendChild(nodeEl);

      let opened: CanvasMenu | null = null;
      const flowNode = {
        id: specialID,
        type: "image",
        position: { x: 0, y: 0 },
        selected: true,
        data: {
          name: "特殊节点",
          currentAssetID: "",
          media: null,
          revision: 0,
          versionCount: 0,
          selectedVersionID: "",
        },
      } as CanvasFlowNode;

      const keyboard = createCanvasKeyboardMenu({
        canvas: { current: canvasEl },
        edges: [],
        taskViewRef: {
          current: {
            activeTaskByNode: new Map(),
            latestTaskByNode: new Map(),
            nodeDisplayTaskByNode: new Map(),
            lockedNodeIDs: new Set(),
            nonTerminalCount: 0,
            unhandledFailedCount: 0,
            pinnedTasks: [],
            recentCompletedTasks: [],
            clearableCompletedIDs: [],
          },
        },
        nodesRef: { current: [flowNode] },
        setMenu: (value) => {
          opened = typeof value === "function" ? value(opened) : value;
        },
      });

      expect(keyboard.nodeElement(specialID)).toBe(nodeEl);
      expect(escapeSpy).toHaveBeenCalledWith(specialID);
      let prevented = false;
      let stopped = false;
      const handled = keyboard.openContextMenuFromKeyboard({
        key: "F10",
        shiftKey: true,
        target: mainCard,
        currentTarget: canvasEl,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
      } as unknown as ReactKeyboardEvent<HTMLDivElement>);

      expect(handled).toBe(true);
      expect(prevented).toBe(true);
      expect(stopped).toBe(true);
      expect(opened).toMatchObject({
        kind: "node",
        nodeID: specialID,
        returnFocus: mainCard,
      });
    } finally {
      escapeSpy.mockRestore();
    }
  });
});
