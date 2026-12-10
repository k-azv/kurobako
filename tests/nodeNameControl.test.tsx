import { expect, test } from "bun:test";
import { act, useRef, useState } from "react";
import { createStore } from "zustand/vanilla";
import {
  NodeNameContext,
  NodeNameControl,
  type NodeNameContextValue,
  type NodeNameEditorState,
  type NodeNameEditorStoreState,
} from "@/components/shared/NodeNameControl";
import { handleNodeClick, handleNodeDoubleClick } from "@/features/canvas/canvasSurface";
import { useCanvasNodeNaming } from "@/features/canvas/useCanvasNodeNaming";
import { click, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeCanvasNode } from "./helpers/factories";

async function renderNameControl(surface: "floating" | "dock", initialName = "图片 1") {
  const saves: Array<{ nodeID: string; name: string; restoreFocus: boolean }> = [];
  const closes: boolean[] = [];

  function Harness() {
    const [editorStore] = useState(() =>
      createStore<NodeNameEditorStoreState>(() => ({ editor: null })),
    );
    const setEditor = (next: NodeNameEditorState | null) => {
      editorStore.setState({ editor: next });
    };
    const value: NodeNameContextValue = {
      editorStore,
      nameFor: () => initialName,
      beginRename: (nodeID, nextSurface, returnFocus) =>
        setEditor({ nodeID, surface: nextSurface, returnFocus }),
      closeRename: (restoreFocus) => {
        closes.push(restoreFocus);
        const returnFocus = editorStore.getState().editor?.returnFocus ?? null;
        setEditor(null);
        if (restoreFocus) requestAnimationFrame(() => returnFocus?.focus({ preventScroll: true }));
      },
      saveRename: async (nodeID, name, restoreFocus) => {
        saves.push({ nodeID, name, restoreFocus });
        setEditor(null);
        return true;
      },
    };
    return (
      <NodeNameContext value={value}>
        <NodeNameControl nodeID="node-a" name={initialName} surface={surface} />
      </NodeNameContext>
    );
  }

  const view = await render(<Harness />);
  const openEditor = async () => {
    const label = view.byTestID(`node-name-label-${surface}-node-a`);
    if (surface === "floating")
      await act(
        async () => void label.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })),
      );
    else {
      label.focus();
      await click(label);
    }
    const input = view.byTestID<HTMLInputElement>(`node-name-input-${surface}-node-a`);
    await waitFor(() => document.activeElement === input, "name input focus");
    expect(input.className).not.toContain("outline-none");
    return input;
  };
  return { ...view, saves, closes, openEditor };
}

test("floating canvas name uses the regular pointer while dock name keeps the text cursor", async () => {
  const floating = await renderNameControl("floating");
  const floatingLabel = floating.byTestID("node-name-label-floating-node-a");
  expect(floatingLabel.className).toContain("cursor-default");
  expect(floatingLabel.className).not.toContain("cursor-text");
  await floating.unmount();

  const dock = await renderNameControl("dock");
  const dockLabel = dock.byTestID("node-name-label-dock-node-a");
  expect(dockLabel.className).toContain("cursor-text");
  await dock.unmount();
});

test("floating name opens on double click and commits Chinese IME input on Enter", async () => {
  const ctrl = await renderNameControl("floating");
  const input = await ctrl.openEditor();
  await setInput(input, "雨夜街道");
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(async () => {
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.dispatchEvent(Object.assign(enter, { isComposing: true }));
  });
  expect(ctrl.saves).toEqual([]);
  await act(
    async () => void input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
  );
  await pressKey(input, "Enter");
  expect(ctrl.saves).toEqual([{ nodeID: "node-a", name: "雨夜街道", restoreFocus: true }]);
  expect(ctrl.queryTestID("node-name-input-floating-node-a")).toBeNull();
});

test("dock name opens on click and Escape cancels with focus returned to its trigger", async () => {
  const ctrl = await renderNameControl("dock", "雨夜街道");
  await pressKey(await ctrl.openEditor(), "Escape");
  await waitFor(
    () => document.activeElement === ctrl.queryTestID("node-name-label-dock-node-a"),
    "restore focus",
  );
  expect(ctrl.saves).toEqual([]);
  expect(ctrl.closes).toEqual([true]);
});

test.each([
  ["floating", "图片 1", "   ", "   "],
  ["dock", "图片 1", undefined, "图片 1"],
] as const)("%s Enter saves explicit rename (%p)", async (surface, initial, typed, expected) => {
  const ctrl = await renderNameControl(surface, initial);
  const input = await ctrl.openEditor();
  if (typed !== undefined) await setInput(input, typed);
  await pressKey(input, "Enter");
  expect(ctrl.saves).toEqual([{ nodeID: "node-a", name: expected, restoreFocus: true }]);
});

test("floating name trigger allows single-click configuration open but blocks double-click viewer/editor", () => {
  const trigger = document.createElement("button");
  trigger.className = "node-name-trigger";
  const body = document.createElement("div");
  const events: string[] = [];
  const noop = () => {};
  const setConfigurationNode = (val: string | null | ((cur: string | null) => string | null)) =>
    events.push(`set:${typeof val === "function" ? val(null) : val}`);
  const props = {
    expandedVersionNodeID: null,
    setExpandedVersionNodeID: noop,
    configurationNode: null,
    scheduleAnchor: noop,
    openTextEditor: (id: string) => events.push(`editor:${id}`),
    openViewer: (id: string) => events.push(`viewer:${id}`),
    setConfigurationNode,
    openConfigurationNode: (id: string) => events.push(`config:${id}`),
    toolMode: "select" as const,
    nodesRef: { current: [] },
    selectOnlyNode: (id: string) => events.push(`select:${id}`),
  };
  const node = { id: "node-a", type: "text" } as never;

  handleNodeClick(props, { target: trigger, detail: 1 } as never, node);
  expect(events).toEqual(["config:node-a"]);
  handleNodeClick(props, { target: trigger, detail: 2 } as never, node);
  handleNodeDoubleClick(props, { target: trigger, detail: 2 } as never, node);
  expect(events).toEqual(["config:node-a"]);
  handleNodeClick(props, { target: body, detail: 2 } as never, node);
  handleNodeDoubleClick(props, { target: body, detail: 2 } as never, node);
  expect(events).toEqual(["config:node-a", "set:null", "editor:node-a"]);
});

test("useCanvasNodeNaming closes deleted node editor on same-count snapshot swap and guards concurrent A/B save", async () => {
  const renameDeferred = Promise.withResolvers<void>();
  const previousMygo = (globalThis as { mygo?: unknown }).mygo;
  Object.assign(globalThis, {
    mygo: {
      call: async (method: string) => {
        if (method === "Nodes.RenameNode") {
          await renameDeferred.promise;
          return {};
        }
        throw new Error(`unexpected call ${method}`);
      },
    },
  });

  const initialRecords = [
    makeCanvasNode({ node: { id: "node-a", name: "节点 A" } }),
    makeCanvasNode({ node: { id: "node-b", name: "节点 B" } }),
  ];
  let latestContext: NodeNameContextValue | null = null;
  let capturedNaming: ReturnType<typeof useCanvasNodeNaming> | null = null;
  function Harness({ storeRecords }: { storeRecords: typeof initialRecords }) {
    const canvas = useRef<HTMLDivElement | null>(null);
    const records = useRef(storeRecords);
    records.current = storeRecords;
    const naming = useCanvasNodeNaming({
      canvas,
      records,
      storeRecords,
      reloadCanvas: async () => {},
      run: (work) => work(),
    });
    capturedNaming = naming;
    if (latestContext) {
      expect(naming.context).toBe(latestContext);
    }
    latestContext = naming.context;
    return (
      <div ref={canvas}>
        <NodeNameContext value={naming.context}>
          {storeRecords.map((record) => (
            <NodeNameControl
              key={record.node.id}
              nodeID={record.node.id}
              name={record.node.name}
              surface="floating"
            />
          ))}
        </NodeNameContext>
      </div>
    );
  }

  try {
    const view = await render(<Harness storeRecords={initialRecords} />);
    await act(async () => {
      capturedNaming!.context.beginRename("node-a", "floating", null);
    });
    expect(capturedNaming!.context.editorStore.getState().editor?.nodeID).toBe("node-a");

    // Same node count (2 -> 2), but node-a was replaced by node-c
    const swappedRecords = [
      makeCanvasNode({ node: { id: "node-b", name: "节点 B" } }),
      makeCanvasNode({ node: { id: "node-c", name: "节点 C" } }),
    ];
    await view.rerender(<Harness storeRecords={swappedRecords} />);
    await flushMicrotasks(1);
    expect(capturedNaming!.context.editorStore.getState().editor).toBeNull();

    // Concurrent rename: start saving node-b, switch editor to node-c before save resolves
    await act(async () => {
      capturedNaming!.context.beginRename("node-b", "floating", null);
    });
    let savePromise!: Promise<boolean>;
    await act(async () => {
      savePromise = capturedNaming!.context.saveRename("node-b", "新名称 B", true);
      capturedNaming!.context.beginRename("node-c", "floating", null);
    });
    renameDeferred.resolve();
    await expect(savePromise).resolves.toBe(true);
    expect(capturedNaming!.context.editorStore.getState().editor?.nodeID).toBe("node-c");
  } finally {
    if (previousMygo === undefined) Reflect.deleteProperty(globalThis, "mygo");
    else Object.assign(globalThis, { mygo: previousMygo });
  }
});
