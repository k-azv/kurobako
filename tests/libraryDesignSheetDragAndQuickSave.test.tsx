import { afterEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import type { CanvasNode, DesignSheet } from "@/api/client";
import { createCanvasAssetActions } from "@/features/canvas/canvasAssetActions";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { DesignSheetEditorDialog } from "@/features/library/DesignSheetEditor";
import { LibraryModal } from "@/features/library/LibraryModal";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { menuPointAnchor } from "@/components/ui/menu";
import { click, dispatchPointer, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeConfig, makeMediaPreview } from "./helpers/factories";
import { registerCleanup } from "./setup";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const noop = () => {};

const sampleSheet: DesignSheet = {
  id: "ds-1",
  scope: "project",
  project_id: "project",
  folder_id: "",
  name: "林夏",
  description: "银发红瞳",
  created_at: 0,
  updated_at: 0,
  items: [
    {
      id: "i-1",
      item_index: 0,
      kind: "image",
      name: "正视图.png",
      blob_id: "blob-1",
      media: makeMediaPreview({ name: "正视图.png", media_url: "http://media/1.png" }),
    },
  ],
};

function installLibraryMock(
  handlers: {
    onCreateDesignSheet?: (input: unknown) => DesignSheet;
    onAddDesignSheetRef?: (nodeID: string, sheetID: string, rev: number) => unknown;
    onCreateNode?: () => never;
  } = {},
) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.mygo;
  globals.mygo = {
    call: async (method: string, ...args: unknown[]) => {
      calls.push({ method, args });
      if (method === "Library.ListLibrary") {
        return { folders: [], asset_items: [], prompts: [], design_sheets: [sampleSheet] };
      }
      if (method === "Library.CreateDesignSheet") {
        return handlers.onCreateDesignSheet?.(args[0]) ?? sampleSheet;
      }
      if (method === "Nodes.GetNodeConfig") {
        return makeConfig({ revision: 5 });
      }
      if (method === "Nodes.AddConfigDesignSheetReference") {
        return (
          handlers.onAddDesignSheetRef?.(String(args[0]), String(args[1]), Number(args[2])) ?? {
            config: makeConfig({ revision: 6 }),
            slot_id: "slot-new",
          }
        );
      }
      if (method === "Projects.CreateCanvasNode") {
        handlers.onCreateNode?.();
        throw new Error("must not create a new canvas node for design sheet blank drop");
      }
      throw new Error(`unexpected call ${method}`);
    },
    on: () => () => {},
  };
  registerCleanup(() => {
    if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previous;
  });
  return { calls };
}

describe("Library design sheet attach and drag-to-node", () => {
  test("context menu attach is disabled without unlocked selected node and attaches when valid", async () => {
    setLocaleForTest("zh-Hans");
    installLibraryMock();
    const onAttach = mock(async (_sheet: DesignSheet, _nodeID: string) => {});
    const onOpenChange = mock(() => {});

    const lockedView = await render(
      <LibraryModal
        open
        projectID="project"
        selectedNode={{ nodeID: "n-locked", type: "image", taskLocked: true }}
        nodeProjection={new Map()}
        onFocusNode={noop}
        onOpenChange={onOpenChange}
        onDropAsset={async () => {}}
        onDropLibraryItem={async () => {}}
        onDropPrompt={async () => "applied"}
        onAttachDesignSheet={onAttach}
        onApplyPrompt={async () => "applied"}
        onPreview={noop}
        onPreviewLibraryItem={noop}
        onSaveAsset={noop}
      />,
    );
    await waitFor(() => Boolean(lockedView.queryTestID("library-design-sheet-ds-1")), "card ready");
    await click(lockedView.byTestID("library-design-sheet-menu-ds-1"));
    await flushMicrotasks(2);
    expect(
      lockedView.byTestID("library-design-sheet-attach-ds-1").getAttribute("aria-disabled"),
    ).toBe("true");
    await lockedView.unmount();

    const okView = await render(
      <LibraryModal
        open
        projectID="project"
        selectedNode={{ nodeID: "n-ok", type: "image", taskLocked: false }}
        nodeProjection={new Map()}
        onFocusNode={noop}
        onOpenChange={onOpenChange}
        onDropAsset={async () => {}}
        onDropLibraryItem={async () => {}}
        onDropPrompt={async () => "applied"}
        onAttachDesignSheet={onAttach}
        onApplyPrompt={async () => "applied"}
        onPreview={noop}
        onPreviewLibraryItem={noop}
        onSaveAsset={noop}
      />,
    );
    await waitFor(() => Boolean(okView.queryTestID("library-design-sheet-ds-1")), "card ready");
    await click(okView.byTestID("library-design-sheet-menu-ds-1"));
    await flushMicrotasks(2);
    await click(okView.byTestID("library-design-sheet-attach-ds-1"));
    await waitFor(() => onAttach.mock.calls.length === 1, "attach invoked");
    expect(onAttach.mock.calls[0]).toEqual([sampleSheet, "n-ok"]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("drags design sheet onto unlocked node, marks locked node invalid, and keeps modal open on blank reject", async () => {
    setLocaleForTest("zh-Hans");
    installLibraryMock();

    const okNode = document.createElement("div");
    okNode.className = "react-flow__node";
    okNode.dataset.id = "node-ok";
    const lockedNode = document.createElement("div");
    lockedNode.className = "react-flow__node";
    lockedNode.dataset.id = "node-locked";
    document.body.append(okNode, lockedNode);
    registerCleanup(() => {
      okNode.remove();
      lockedNode.remove();
    });

    const paneRect = new DOMRect(0, 0, 1280, 860);
    let currentHit: Element | null = okNode;
    const pane = document.createElement("div");
    pane.className = "react-flow__pane";
    Object.defineProperty(pane, "getBoundingClientRect", { value: () => paneRect });
    document.body.appendChild(pane);
    const prevEFP = document.elementsFromPoint;
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: () => (currentHit ? [currentHit, pane] : [pane]),
    });
    registerCleanup(() => {
      pane.remove();
      Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: prevEFP });
    });

    const onDropDesignSheet = mock(
      async (
        _sheet: DesignSheet,
        nodeID: string | undefined,
        _options?: { showNotice?: boolean },
      ): Promise<"attached" | "rejected_blank"> => (nodeID ? "attached" : "rejected_blank"),
    );
    const onOpenChange = mock(() => {});

    const view = await render(
      <LibraryModal
        open
        projectID="project"
        canvasNodes={[
          { id: "node-ok", type: "image", hasContent: false, taskLocked: false },
          { id: "node-locked", type: "image", hasContent: false, taskLocked: true },
        ]}
        nodeProjection={new Map()}
        onFocusNode={noop}
        onOpenChange={onOpenChange}
        onDropAsset={async () => {}}
        onDropLibraryItem={async () => {}}
        onDropPrompt={async () => "applied"}
        onDropDesignSheet={onDropDesignSheet}
        onApplyPrompt={async () => "applied"}
        onPreview={noop}
        onPreviewLibraryItem={noop}
        onSaveAsset={noop}
      />,
    );
    await waitFor(() => Boolean(view.queryTestID("library-design-sheet-ds-1")), "card ready");
    const card = view.byTestID("library-design-sheet-ds-1");

    // Drag onto locked node -> invalid highlight
    currentHit = lockedNode;
    await dispatchPointer(card, "pointerdown", { button: 0, clientX: 20, clientY: 20 });
    await dispatchPointer(window, "pointermove", { clientX: 900, clientY: 500 });
    expect(lockedNode.classList.contains("is-library-drop-invalid")).toBe(true);

    // Move onto unlocked node -> valid highlight
    currentHit = okNode;
    await dispatchPointer(window, "pointermove", { clientX: 920, clientY: 500 });
    expect(okNode.classList.contains("is-library-drop-valid")).toBe(true);
    expect(lockedNode.classList.contains("is-library-drop-invalid")).toBe(false);

    // Drop on blank canvas -> rejected_blank, keeps modal open, shows dismissible alert inside library-modal
    currentHit = null;
    await dispatchPointer(window, "pointerup", { clientX: 950, clientY: 500 });
    await waitFor(() => onDropDesignSheet.mock.calls.length === 1, "blank drop called");
    expect(onDropDesignSheet.mock.calls[0]).toEqual([
      sampleSheet,
      undefined,
      { showNotice: false },
    ]);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await waitFor(
      () => Boolean(view.byTestID("library-modal").querySelector('[data-testid="library-error"]')),
      "rejection feedback shown inside library modal",
    );
    expect(
      view.byTestID("library-modal").querySelector('[data-testid="library-error"]')?.textContent,
    ).toBe("请将设定卡拖放到画布已有节点上以挂载参考");
    await click(view.byTestID("library-error-dismiss"));
    expect(view.queryTestID("library-error")).toBeNull();

    // Drop on unlocked node -> attached and closes modal
    currentHit = okNode;
    await dispatchPointer(card, "pointerdown", { button: 0, clientX: 20, clientY: 20 });
    await dispatchPointer(window, "pointermove", { clientX: 920, clientY: 500 });
    await dispatchPointer(window, "pointerup", { clientX: 920, clientY: 500 });
    await waitFor(() => onDropDesignSheet.mock.calls.length === 2, "node drop called");
    expect(onDropDesignSheet.mock.calls[1]).toEqual([
      sampleSheet,
      "node-ok",
      { showNotice: false },
    ]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("dropDesignSheet action rejects blank drop with notice and attaches on unlocked node", async () => {
    setLocaleForTest("zh-Hans");
    const mockBackend = installLibraryMock();
    const notices: string[] = [];
    const errors: string[] = [];
    const recordsRef = {
      current: [makeCanvasNode({ node: { id: "node-1", type: "image" } })] as CanvasNode[],
    };
    const actions = createCanvasAssetActions({
      setMenu: noop,
      run: (work) => work(),
      flow: { current: null },
      canvas: { current: null },
      records: recordsRef,
      projectID: "project",
      reloadCanvas: async () => {},
      showNotice: (text) => notices.push(text),
      isTaskLocked: (id) => id === "node-locked",
      setError: (val) => {
        if (typeof val === "string") errors.push(val);
      },
      confirmConfigOverwrite: async () => true,
      onConfigApplied: noop,
    });

    const suppressedOutcome = await actions.dropDesignSheet(sampleSheet, undefined, {
      showNotice: false,
    });
    expect(suppressedOutcome).toBe("rejected_blank");
    expect(notices).toEqual([]);

    const blankOutcome = await actions.dropDesignSheet(sampleSheet, undefined);
    expect(blankOutcome).toBe("rejected_blank");
    expect(notices).toEqual(["请将设定卡拖放到画布已有节点上以挂载参考"]);
    expect(mockBackend.calls.some((call) => call.method === "Projects.CreateCanvasNode")).toBe(
      false,
    );

    let lockedRejected = false;
    try {
      await actions.dropDesignSheet(sampleSheet, "node-locked");
    } catch {
      lockedRejected = true;
    }
    expect(lockedRejected).toBe(true);
    expect(errors.length).toBeGreaterThan(0);

    const attachedOutcome = await actions.dropDesignSheet(sampleSheet, "node-1");
    expect(attachedOutcome).toBe("attached");
    expect(
      mockBackend.calls.some(
        (call) =>
          call.method === "Nodes.AddConfigDesignSheetReference" &&
          call.args[0] === "node-1" &&
          call.args[1] === "ds-1" &&
          call.args[2] === 5,
      ),
    ).toBe(true);
  });
});

describe("Multi-selection quick save and DesignSheetEditorDialog", () => {
  test("enables Save as Design Sheet in multi-selection menu even when taskLocked", async () => {
    setLocaleForTest("zh-Hans");
    const onSave = mock((_nodeIDs: string[]) => {});
    const view = await render(
      <CanvasContextMenu
        menu={{
          kind: "selection",
          anchor: menuPointAnchor(10, 10),
          returnFocus: null,
          nodeIDs: ["n1", "n2"],
          edges: [],
          taskLocked: true,
          canExport: false,
          canSaveDesignSheet: true,
        }}
        onClose={noop}
        onAdd={noop}
        onImportLocal={noop}
        onFitView={noop}
        onPreview={noop}
        extractFrame={{ onExtractFrame: noop, getVideoTimeMs: () => 0 }}
        onCrop={noop}
        onAnnotate={noop}
        onInpaint={noop}
        onAngle={noop}
        onMetadata={noop}
        onReplace={noop}
        onExport={noop}
        onSaveLibrary={noop}
        onSavePrompt={noop}
        onEditText={noop}
        onRename={noop}
        onCopyNodes={noop}
        onPasteAtPoint={noop}
        onDeleteNodes={noop}
        onDeleteSelection={noop}
        onExportSelection={noop}
        onSaveDesignSheetSelection={onSave}
        onDisconnect={noop}
      />,
    );
    await flushMicrotasks(2);
    const item = view.byTestID("selection-context-save-design-sheet");
    expect(item.getAttribute("aria-disabled")).toBeNull();
    expect(item.textContent).toContain("保存为设定卡");
    await click(item);
    expect(onSave).toHaveBeenCalledWith(["n1", "n2"]);
  });

  test("DesignSheetEditorDialog prefills media items, displays scope/folder controls, and saves", async () => {
    setLocaleForTest("zh-Hans");
    const createdPayloads: unknown[] = [];
    installLibraryMock({
      onCreateDesignSheet: (input) => {
        createdPayloads.push(input);
        return { ...sampleSheet, id: "ds-created", name: "新设定卡" };
      },
    });
    const onSaved = mock((_sheet: DesignSheet, _dest?: string) => {});
    const onOpenChange = mock(() => {});

    const view = await render(
      <DesignSheetEditorDialog
        open
        projectID="project"
        source={{
          sourceKey: "sel:1",
          items: [
            {
              key: "node-1",
              kind: "image",
              name: "正视图.png",
              media: makeMediaPreview({ name: "正视图.png" }),
              source: { type: "project_asset", projectAssetID: "asset-1" },
            },
          ],
        }}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    );
    await waitFor(() => Boolean(view.queryTestID("design-sheet-editor-dialog")), "dialog open");
    await flushMicrotasks(4);
    expect(view.byTestID("design-sheet-item-count").textContent).toBe("1 / 16");
    expect(view.byTestID("design-sheet-cover-badge").textContent).toBe("封面");
    await setInput(view.byTestID("design-sheet-name-input"), "新设定卡");
    await pressKey(view.byTestID("design-sheet-description-input"), "Enter", { ctrlKey: true });
    await waitFor(() => createdPayloads.length === 1, "created design sheet");
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("DesignSheetEditorDialog closes untouched immediately and guards dirty edits across Escape, close button, and Save and leave", async () => {
    setLocaleForTest("zh-Hans");
    const createdPayloads: unknown[] = [];
    installLibraryMock({
      onCreateDesignSheet: (input) => {
        createdPayloads.push(input);
        return { ...sampleSheet, id: "ds-quick", name: "林夏快速卡" };
      },
    });
    const source = {
      sourceKey: "sel:guard",
      items: [
        {
          key: "node-1",
          kind: "image" as const,
          name: "正视图.png",
          media: makeMediaPreview({ name: "正视图.png" }),
          source: { type: "project_asset" as const, projectAssetID: "asset-1" },
        },
      ],
    };

    // Untouched quick-save closes directly on Escape
    const untouchedClose = mock(() => {});
    const untouchedView = await render(
      <DesignSheetEditorDialog
        open
        projectID="project"
        source={source}
        onOpenChange={untouchedClose}
      />,
    );
    await waitFor(() => Boolean(untouchedView.queryTestID("design-sheet-editor-dialog")), "open");
    await flushMicrotasks(4);
    await pressKey(untouchedView.byTestID("design-sheet-name-input"), "Escape");
    await flushMicrotasks(2);
    expect(untouchedView.queryTestID("design-sheet-unsaved-dialog")).toBeNull();
    expect(untouchedClose).toHaveBeenCalledWith(false);
    await untouchedView.unmount();

    // Dirty quick-save guards close button, Escape inside confirm keeps editing, Save & Leave submits
    const onSaved = mock((_sheet: DesignSheet, _dest?: string) => {});
    const onOpenChange = mock(() => {});
    const dirtyView = await render(
      <DesignSheetEditorDialog
        open
        projectID="project"
        source={source}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    );
    await waitFor(() => Boolean(dirtyView.queryTestID("design-sheet-editor-dialog")), "open");
    await flushMicrotasks(4);
    await setInput(dirtyView.byTestID("design-sheet-name-input"), "林夏快速卡");

    await click(dirtyView.byTestID("design-sheet-editor-back"));
    await flushMicrotasks(2);
    expect(onOpenChange).not.toHaveBeenCalled();
    const confirmDialog = dirtyView.byTestID("design-sheet-unsaved-dialog");
    expect(confirmDialog.querySelector("strong")?.textContent).toBe("林夏快速卡");

    // Escape closes only the confirmation dialog, keeping editor intact
    await pressKey(confirmDialog, "Escape");
    await flushMicrotasks(2);
    expect(dirtyView.queryTestID("design-sheet-unsaved-dialog")).toBeNull();
    expect(dirtyView.byTestID<HTMLInputElement>("design-sheet-name-input").value).toBe("林夏快速卡");
    expect(onOpenChange).not.toHaveBeenCalled();

    // Cancel opens confirmation; Save and leave creates sheet and closes dialog
    await click(dirtyView.byTestID("design-sheet-editor-cancel"));
    await flushMicrotasks(2);
    await click(dirtyView.byTestID("design-sheet-unsaved-save"));
    await waitFor(() => createdPayloads.length === 1, "saved from unsaved confirm");
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
