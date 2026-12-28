import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { describe, expect, test } from "bun:test";
import type { Edge } from "@xyflow/react";
import {
  CanvasContextMenu,
  collectSelectionMenuTargets,
  createCanvasKeyboardMenu,
  selectionHasExportableNode,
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
  extractFrame: { onExtractFrame: noop, getVideoTimeMs: () => 0 },
  onCrop: noop,
  onAnnotate: noop,
  onInpaint: noop,
  onAngle: noop,
  onMetadata: noop,
  onReplace: noop,
  onExport: noop,
  onSaveLibrary: noop,
  onSavePrompt: noop,
  onEditText: noop,
  onRename: noop,
  onCopyNodes: noop,
  onPasteAtPoint: noop,
  onDeleteNodes: noop,
  onDeleteSelection: noop,
  onExportSelection: noop,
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
      () => true,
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

  test("evaluates selectionHasExportableNode for media, known text, offscreen text, and edge-only selections", () => {
    const mkFlow = (
      id: string,
      type: "image" | "video" | "audio" | "text",
      currentAssetID: string,
      hasMedia: boolean,
    ): CanvasFlowNode =>
      ({
        id,
        type,
        position: { x: 0, y: 0 },
        selected: true,
        data: {
          name: id,
          currentAssetID,
          media: hasMedia ? makeMediaPreview({ name: `${id}.png`, media_url: "/m.png" }) : null,
          layoutWidth: 224,
          layoutHeight: 126,
          revision: 0,
          versionCount: 0,
          selectedVersionID: "",
        },
      }) as CanvasFlowNode;

    const nodes = [
      mkFlow("img-ready", "image", "a1", true),
      mkFlow("img-no-asset", "image", "", true),
      mkFlow("img-empty", "image", "a2", false),
      mkFlow("txt-known-ok", "text", "t1", false),
      mkFlow("txt-known-blank", "text", "t2", false),
      mkFlow("txt-offscreen-ok", "text", "t3", false),
      mkFlow("txt-offscreen-empty", "text", "", false),
    ];
    const bodies = new Map<string, string>([
      ["txt-known-ok", "  第一幕  "],
      ["txt-known-blank", "  \n\t  "],
    ]);
    const getTextBody = (id: string) => bodies.get(id);

    expect(selectionHasExportableNode([], nodes, getTextBody)).toBe(false);
    expect(selectionHasExportableNode(["img-no-asset", "img-empty"], nodes, getTextBody)).toBe(
      false,
    );
    expect(
      selectionHasExportableNode(["txt-known-blank", "txt-offscreen-empty"], nodes, getTextBody),
    ).toBe(false);
    expect(selectionHasExportableNode(["img-ready"], nodes, getTextBody)).toBe(true);
    expect(selectionHasExportableNode(["txt-known-ok"], nodes, getTextBody)).toBe(true);
    expect(selectionHasExportableNode(["txt-offscreen-ok"], nodes, getTextBody)).toBe(true);
    expect(selectionHasExportableNode(["txt-known-blank", "img-ready"], nodes, getTextBody)).toBe(
      true,
    );
  });

  test("renders selection copy and export above separator and delete, staying enabled under task lock and disabling copy for edge-only selection", async () => {
    const deleteCalls: Array<{
      nodeIDs: string[];
      edges: Array<{ id: string; source: string; target: string }>;
    }> = [];
    const copyCalls: string[][] = [];
    const exportCalls: string[][] = [];
    const edges = [{ id: "independent", source: "node-c", target: "node-d" }];
    const selEl = (nodeIDs: string[], taskLocked: boolean, canExport: boolean) => (
      <CanvasContextMenu
        {...baseProps}
        menu={{
          kind: "selection",
          anchor,
          returnFocus: null,
          nodeIDs,
          edges,
          taskLocked,
          canExport,
        }}
        onCopyNodes={(ids) => copyCalls.push(ids)}
        onExportSelection={(ids) => exportCalls.push(ids)}
        onDeleteSelection={(ids, nextEdges) => deleteCalls.push({ nodeIDs: ids, edges: nextEdges })}
      />
    );
    const view = await render(selEl(["node-a", "node-b"], false, true));
    await flushMicrotasks(2);
    expect(menuSeq("selection-context-menu")).toEqual([
      "selection-context-copy",
      "selection-context-export",
      "separator",
      "selection-context-delete",
    ]);
    expect(view.byTestID("selection-context-copy").textContent).toContain("复制");
    expect(view.byTestID("selection-context-export").textContent).toContain("导出选中成果…");
    expect(view.byTestID("selection-context-delete").textContent).toContain(
      "删除 2 个节点、1 条连线",
    );
    await click(view.byTestID("selection-context-delete"));
    expect(deleteCalls).toEqual([{ nodeIDs: ["node-a", "node-b"], edges }]);

    await view.rerender(selEl(["node-a", "node-b"], true, false));
    await flushMicrotasks(2);
    expect(view.byTestID("selection-context-copy").hasAttribute("data-disabled")).toBe(false);
    expect(view.byTestID("selection-context-delete").hasAttribute("data-disabled")).toBe(true);
    expect(view.byTestID("selection-context-export").hasAttribute("data-disabled")).toBe(true);
    await click(view.byTestID("selection-context-copy"));
    expect(copyCalls).toEqual([["node-a", "node-b"]]);
    await click(view.byTestID("selection-context-delete"));
    expect(deleteCalls).toHaveLength(1);
    await click(view.byTestID("selection-context-export"));
    expect(exportCalls).toHaveLength(0);

    await view.rerender(selEl(["node-a", "node-b"], true, true));
    await flushMicrotasks(2);
    expect(view.byTestID("selection-context-export").hasAttribute("data-disabled")).toBe(false);
    await click(view.byTestID("selection-context-export"));
    expect(exportCalls).toEqual([["node-a", "node-b"]]);

    await view.rerender(selEl([], false, false));
    await flushMicrotasks(2);
    expect(view.byTestID("selection-context-copy").hasAttribute("data-disabled")).toBe(true);
    await click(view.byTestID("selection-context-copy"));
    expect(copyCalls).toHaveLength(1);
  });

  test("keeps copy and rename available under task lock and disables export while saving", async () => {
    const [copies, renames, exports]: [string[][], string[], string[]] = [[], [], []];
    const view = await renderMenu({
      menu: nodeMenu(true),
      record: mediaRec(false),
      exportBusy: true,
      onCopyNodes: (ids) => copies.push(ids),
      onRename: (id) => renames.push(id),
      onExport: (id) => exports.push(id),
    });
    expect(view.byTestID("node-context-copy").textContent).toContain("复制");
    expect(view.byTestID("node-context-copy").hasAttribute("data-disabled")).toBe(false);
    await click(view.byTestID("node-context-copy"));
    expect(copies).toEqual([["node-a"]]);
    expect(view.byTestID("node-context-rename").textContent).toContain("重命名");
    expect(view.byTestID("node-context-rename").hasAttribute("data-disabled")).toBe(false);
    await click(view.byTestID("node-context-rename"));
    expect(renames).toEqual(["node-a"]);
    expect(view.byTestID("node-context-export").textContent).toContain("正在保存");
    expect(view.byTestID("node-context-export").hasAttribute("data-disabled")).toBe(true);
    await click(view.byTestID("node-context-export"));
    expect(exports).toEqual([]);
  });

  test("toggles pane paste availability and forwards right-click coordinates", async () => {
    const pastePoints: Array<{ x: number; y: number }> = [];
    const paneEl = (hasClipboardSnapshot: boolean) => (
      <CanvasContextMenu
        {...baseProps}
        hasClipboardSnapshot={hasClipboardSnapshot}
        menu={{ kind: "pane", anchor, returnFocus: null, clientX: 320, clientY: 240 }}
        onPasteAtPoint={(point) => pastePoints.push(point)}
      />
    );
    const view = await render(paneEl(false));
    await flushMicrotasks(2);
    expect(view.byTestID("context-paste").textContent).toContain("粘贴");
    expect(view.byTestID("context-paste").hasAttribute("data-disabled")).toBe(true);
    await click(view.byTestID("context-paste"));
    expect(pastePoints).toEqual([]);

    await view.rerender(paneEl(true));
    await flushMicrotasks(2);
    expect(view.byTestID("context-paste").hasAttribute("data-disabled")).toBe(false);
    await click(view.byTestID("context-paste"));
    expect(pastePoints).toEqual([{ x: 320, y: 240 }]);
  });

  test("places image edit actions including change angle for ready image nodes even when task locked, and hides them for empty or non-image nodes", async () => {
    const angleTargets: string[] = [];
    const readyImage = makeCanvasNode({
      node: makeNode({
        id: "node-a",
        type: "image",
        name: "雨夜街道",
        current_asset_id: "asset-angle-source",
        media: makeMediaPreview({
          name: "镜头.png",
          media_url: "/media/镜头.png",
          has_metadata: true,
        }),
      }),
    });
    const view = await renderMenu({
      menu: nodeMenu(true),
      record: readyImage,
      onAngle: (nodeID) => angleTargets.push(nodeID),
    });
    expect(menuSeq("node-context-menu")).toEqual([
      "node-context-preview",
      "node-context-crop",
      "node-context-annotate",
      "node-context-inpaint",
      "node-context-angle",
      "node-context-metadata",
      "separator",
      "node-context-copy",
      "node-context-rename",
      "node-context-replace",
      "separator",
      "node-context-save-prompt",
      "node-context-save-library",
      "node-context-export",
      "separator",
      "node-context-delete",
    ]);
    expect(view.byTestID("node-context-angle").textContent).toContain("改变视角");
    expect(view.byTestID("node-context-angle").hasAttribute("data-disabled")).toBe(false);
    await click(view.byTestID("node-context-angle"));
    expect(angleTargets).toEqual(["node-a"]);
    await view.unmount();

    for (const record of [
      makeCanvasNode({ node: makeNode({ id: "node-a", type: "image", name: "空图片" }) }),
      makeCanvasNode({
        node: makeNode({ id: "node-a", type: "text", name: "剧本", text_body: "正文" }),
      }),
      makeCanvasNode({
        node: makeNode({
          id: "node-a",
          type: "video",
          name: "视频",
          current_asset_id: "asset-video",
          media: makeMediaPreview({
            name: "clip.mp4",
            media_url: "/media/clip.mp4",
            mime_type: "video/mp4",
          }),
        }),
      }),
    ]) {
      const other = await renderMenu({ menu: nodeMenu(false), record });
      expect(other.queryTestID("node-context-angle")).toBeNull();
      await other.unmount();
    }
  });

  test.each<[string, string, CanvasNode | undefined, string]>([
    [
      "media node with metadata",
      "node-context-menu",
      mediaRec(true),
      "preview,metadata,|,copy,rename,replace,|,save-prompt,save-library,export,|,delete",
    ],
    [
      "media node without metadata",
      "node-context-menu",
      mediaRec(false),
      "preview,|,copy,rename,replace,|,save-library,export,|,delete",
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
      "edit,copy,rename,|,save-library,|,delete",
    ],
    [
      "empty media node",
      "node-context-menu",
      makeCanvasNode({ node: makeNode({ id: "node-a", type: "image", name: "雨夜街道" }) }),
      "import,copy,rename,|,delete",
    ],
    [
      "blank canvas pane",
      "canvas-context-menu",
      undefined,
      "add-text,add-image,add-video,add-audio,|,paste,import-media,fit-view",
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
        layoutWidth: 224,
        layoutHeight: 126,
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
          tasksByID: new Map(),
          activeUnitByNode: new Map(),
          latestUnitByNode: new Map(),
          nodeDisplayUnitByNode: new Map(),
          unitsByKey: new Map(),
          pinnedUnits: [],
          recentCompletedUnits: [],
          clearableCompletedUnitKeys: [],
          lockedNodeIDs: new Set(),
          nonTerminalCount: 0,
          unhandledFailedCount: 0,
        },
      },
      nodesRef: { current: [flowNode] },
      setMenu: (value) => {
        opened = typeof value === "function" ? value(opened) : value;
      },
      isEdgeInteractive: () => true,
      getTextBody: () => undefined,
    });

    expect(keyboard.nodeElement(specialID)).toBe(nodeEl);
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
    expect(handled && prevented && stopped).toBe(true);
    expect(opened).toMatchObject({ kind: "node", nodeID: specialID, returnFocus: mainCard });
  });

  test("opens selection menu via ContextMenu key with taskLocked true and canExport true when an exportable node is selected", () => {
    const canvasEl = document.createElement("div");
    canvasEl.className = "ticket-canvas";
    let opened: CanvasMenu | null = null;
    const nodes: CanvasFlowNode[] = [
      {
        id: "locked-media",
        type: "image",
        position: { x: 0, y: 0 },
        selected: true,
        data: {
          name: "锁定成图",
          currentAssetID: "asset-1",
          media: makeMediaPreview({ name: "a.png", media_url: "/a.png" }),
          layoutWidth: 224,
          layoutHeight: 126,
          revision: 0,
          versionCount: 0,
          selectedVersionID: "",
          taskLocked: true,
        },
      } as CanvasFlowNode,
      {
        id: "blank-text",
        type: "text",
        position: { x: 300, y: 0 },
        selected: true,
        data: {
          name: "空白剧本",
          currentAssetID: "asset-text",
          media: null,
          layoutWidth: 224,
          layoutHeight: 0,
          revision: 0,
          versionCount: 0,
          selectedVersionID: "",
        },
      } as CanvasFlowNode,
    ];
    const bodies = new Map([["blank-text", "   "]]);
    const keyboard = createCanvasKeyboardMenu({
      canvas: { current: canvasEl },
      edges: [],
      taskViewRef: {
        current: {
          tasksByID: new Map(),
          activeUnitByNode: new Map(),
          latestUnitByNode: new Map(),
          nodeDisplayUnitByNode: new Map(),
          unitsByKey: new Map(),
          pinnedUnits: [],
          recentCompletedUnits: [],
          clearableCompletedUnitKeys: [],
          lockedNodeIDs: new Set(["locked-media"]),
          nonTerminalCount: 1,
          unhandledFailedCount: 0,
        },
      },
      nodesRef: { current: nodes },
      setMenu: (value) => {
        opened = typeof value === "function" ? value(opened) : value;
      },
      isEdgeInteractive: () => true,
      getTextBody: (id) => bodies.get(id),
    });

    const handled = keyboard.openContextMenuFromKeyboard({
      key: "ContextMenu",
      shiftKey: false,
      target: canvasEl,
      currentTarget: canvasEl,
      preventDefault: () => {},
      stopPropagation: () => {},
    } as unknown as ReactKeyboardEvent<HTMLDivElement>);
    expect(handled).toBe(true);
    expect(opened).toMatchObject({
      kind: "selection",
      nodeIDs: ["locked-media", "blank-text"],
      taskLocked: true,
      canExport: true,
    });
  });

  test("shows crop below preview for ready image nodes regardless of task lock and swaps metadata to source info for derived images", async () => {
    const croppedIDs: string[] = [];
    const annotatedIDs: string[] = [];
    const inpaintedIDs: string[] = [];
    const metadataIDs: string[] = [];
    const makeReadyImage = (overrides: {
      type?: "image" | "video" | "audio";
      currentAssetID?: string;
      mediaURL?: string;
      hasMetadata?: boolean;
      hasDerivation?: boolean;
    }): CanvasNode =>
      makeCanvasNode({
        node: makeNode({
          id: "node-a",
          type: overrides.type ?? "image",
          name: "镜头 A",
          name_is_auto: false,
          type_locked: true,
          current_asset_id: overrides.currentAssetID ?? "asset-1",
          media: makeMediaPreview({
            name: "镜头.png",
            media_url: overrides.mediaURL ?? "/media/shot.png",
            has_metadata: overrides.hasMetadata ?? false,
            has_derivation: overrides.hasDerivation ?? false,
          }),
        }),
      });

    const aiView = await renderMenu({
      menu: nodeMenu(true),
      record: makeReadyImage({ hasMetadata: true }),
      onCrop: (id) => croppedIDs.push(id),
      onAnnotate: (id) => annotatedIDs.push(id),
      onInpaint: (id) => inpaintedIDs.push(id),
    });
    expect(menuSeq("node-context-menu")).toEqual([
      "node-context-preview",
      "node-context-crop",
      "node-context-annotate",
      "node-context-inpaint",
      "node-context-angle",
      "node-context-metadata",
      "separator",
      "node-context-copy",
      "node-context-rename",
      "node-context-replace",
      "separator",
      "node-context-save-prompt",
      "node-context-save-library",
      "node-context-export",
      "separator",
      "node-context-delete",
    ]);
    expect(aiView.byTestID("node-context-angle").textContent).toContain("改变视角");
    expect(aiView.byTestID("node-context-angle").hasAttribute("data-disabled")).toBe(false);
    expect(aiView.byTestID("node-context-metadata").textContent).toContain("生成信息");
    expect(aiView.byTestID("node-context-crop").textContent).toContain("裁剪");
    expect(aiView.byTestID("node-context-crop").hasAttribute("data-disabled")).toBe(false);
    expect(aiView.byTestID("node-context-annotate").textContent).toContain("批注");
    expect(aiView.byTestID("node-context-annotate").hasAttribute("data-disabled")).toBe(false);
    expect(aiView.byTestID("node-context-inpaint").textContent).toContain("局部重绘");
    expect(aiView.byTestID("node-context-inpaint").hasAttribute("data-disabled")).toBe(false);
    await click(aiView.byTestID("node-context-crop"));
    expect(croppedIDs).toEqual(["node-a"]);
    await aiView.unmount();

    const annotateClickView = await renderMenu({
      menu: nodeMenu(true),
      record: makeReadyImage({ hasMetadata: true }),
      onAnnotate: (id) => annotatedIDs.push(id),
    });
    await click(annotateClickView.byTestID("node-context-annotate"));
    expect(annotatedIDs).toEqual(["node-a"]);
    await annotateClickView.unmount();

    const inpaintClickView = await renderMenu({
      menu: nodeMenu(true),
      record: makeReadyImage({ hasMetadata: true }),
      onInpaint: (id) => inpaintedIDs.push(id),
    });
    await click(inpaintClickView.byTestID("node-context-inpaint"));
    expect(inpaintedIDs).toEqual(["node-a"]);
    await inpaintClickView.unmount();

    const derivedView = await renderMenu({
      menu: nodeMenu(true),
      record: makeReadyImage({ hasMetadata: false, hasDerivation: true }),
      onMetadata: (id) => metadataIDs.push(id),
    });
    expect(menuSeq("node-context-menu")).toEqual([
      "node-context-preview",
      "node-context-crop",
      "node-context-annotate",
      "node-context-inpaint",
      "node-context-angle",
      "node-context-metadata",
      "separator",
      "node-context-copy",
      "node-context-rename",
      "node-context-replace",
      "separator",
      "node-context-save-library",
      "node-context-export",
      "separator",
      "node-context-delete",
    ]);
    expect(derivedView.byTestID("node-context-metadata").textContent).toContain("来源信息");
    expect(derivedView.queryTestID("node-context-save-prompt")).toBeNull();
    await click(derivedView.byTestID("node-context-metadata"));
    expect(metadataIDs).toEqual(["node-a"]);
    await derivedView.unmount();

    for (const ineligible of [
      makeReadyImage({ type: "video" }),
      makeReadyImage({ type: "audio" }),
      makeReadyImage({ currentAssetID: "" }),
      makeReadyImage({ mediaURL: "" }),
    ]) {
      const ineligibleView = await renderMenu({
        menu: nodeMenu(false),
        record: ineligible,
      });
      expect(ineligibleView.queryTestID("node-context-crop")).toBeNull();
      expect(ineligibleView.queryTestID("node-context-annotate")).toBeNull();
      expect(ineligibleView.queryTestID("node-context-inpaint")).toBeNull();
      expect(ineligibleView.queryTestID("node-context-angle")).toBeNull();
      await ineligibleView.unmount();
    }
  });
});
