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
import { flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeCanvasNode } from "./helpers/factories";

async function renderNameControl(initialName = "图片 1") {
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
      beginRename: (nodeID, returnFocus) => setEditor({ nodeID, returnFocus }),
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
        <NodeNameControl nodeID="node-a" name={initialName} />
      </NodeNameContext>
    );
  }

  const view = await render(<Harness />);
  const openEditor = async () => {
    const label = view.byTestID("node-name-label-floating-node-a");
    label.focus();
    await act(async () => void label.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    const input = view.byTestID<HTMLInputElement>("node-name-input-floating-node-a");
    await waitFor(() => document.activeElement === input, "name input focus");
    expect(input.className).not.toContain("outline-none");
    return input;
  };
  return { ...view, saves, closes, openEditor };
}

test("floating canvas name uses the regular pointer cursor", async () => {
  const floating = await renderNameControl();
  const floatingLabel = floating.byTestID("node-name-label-floating-node-a");
  expect(floatingLabel.className).toContain("cursor-default");
  expect(floatingLabel.className).not.toContain("cursor-text");
});

test("floating name opens on double click and commits Chinese IME input on Enter", async () => {
  const ctrl = await renderNameControl();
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

test("floating name Escape cancels with focus returned to its trigger", async () => {
  const ctrl = await renderNameControl("雨夜街道");
  await pressKey(await ctrl.openEditor(), "Escape");
  await waitFor(
    () => document.activeElement === ctrl.queryTestID("node-name-label-floating-node-a"),
    "restore focus",
  );
  expect(ctrl.saves).toEqual([]);
  expect(ctrl.closes).toEqual([true]);
});

test("floating Enter saves explicit whitespace rename", async () => {
  const ctrl = await renderNameControl("图片 1");
  const input = await ctrl.openEditor();
  await setInput(input, "   ");
  await pressKey(input, "Enter");
  expect(ctrl.saves).toEqual([{ nodeID: "node-a", name: "   ", restoreFocus: true }]);
});

test("floating name trigger single-click never opens configuration and reconciles other nodes' layers", () => {
  const trigger = document.createElement("button");
  trigger.className = "node-name-trigger";
  const body = document.createElement("div");
  const events: string[] = [];
  const noop = () => {};
  const setConfigurationNode = (val: string | null | ((cur: string | null) => string | null)) =>
    events.push(`set:${typeof val === "function" ? val(null) : val}`);
  const setExpandedVersionNodeID = (val: string | null | ((cur: string | null) => string | null)) =>
    events.push(`expanded:${typeof val === "function" ? val(null) : val}`);
  const makeProps = (
    configurationNode: string | null,
    expandedVersionNodeID: string | null = null,
  ) => ({
    getExpandedVersionNodeID: () => expandedVersionNodeID,
    setExpandedVersionNodeID,
    configurationNode,
    scheduleAnchor: noop,
    openTextEditor: (id: string) => events.push(`editor:${id}`),
    openViewer: (id: string) => events.push(`viewer:${id}`),
    setConfigurationNode,
    openConfigurationNode: (id: string) => events.push(`config:${id}`),
    toolMode: "select" as const,
    nodesRef: { current: [] },
    selectOnlyNode: (id: string) => events.push(`select:${id}`),
  });
  const nodeA = { id: "node-a", type: "text" } as never;
  const nodeB = { id: "node-b", type: "image" } as never;

  handleNodeClick(makeProps(null), { target: trigger, detail: 1 } as never, nodeA);
  expect(events).toEqual([]);

  handleNodeClick(makeProps("node-a", "node-a"), { target: trigger, detail: 1 } as never, nodeA);
  expect(events).toEqual([]);

  handleNodeClick(makeProps("node-a", "node-a"), { target: trigger, detail: 1 } as never, nodeB);
  expect(events).toEqual(["set:null", "expanded:null"]);

  for (const modifier of ["shiftKey", "ctrlKey", "metaKey"] as const) {
    events.length = 0;
    handleNodeClick(
      makeProps("node-a", "node-a"),
      { target: trigger, detail: 1, [modifier]: true } as never,
      nodeA,
    );
    expect(events).toEqual(["set:null", "expanded:null"]);
  }

  events.length = 0;
  handleNodeClick(makeProps("node-a"), { target: trigger, detail: 2 } as never, nodeA);
  handleNodeDoubleClick(makeProps("node-a"), { target: trigger, detail: 2 } as never, nodeA);
  expect(events).toEqual([]);

  handleNodeDoubleClick(makeProps(null), { target: trigger, detail: 2 } as never, nodeB);
  expect(events).toEqual([]);

  handleNodeDoubleClick(makeProps(null), { target: body, detail: 2 } as never, nodeA);
  expect(events).toEqual(["set:null", "editor:node-a"]);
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
            <NodeNameControl key={record.node.id} nodeID={record.node.id} name={record.node.name} />
          ))}
        </NodeNameContext>
      </div>
    );
  }

  try {
    const view = await render(<Harness storeRecords={initialRecords} />);
    await act(async () => {
      capturedNaming!.context.beginRename("node-a", null);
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
      capturedNaming!.context.beginRename("node-b", null);
    });
    let savePromise!: Promise<boolean>;
    await act(async () => {
      savePromise = capturedNaming!.context.saveRename("node-b", "新名称 B", true);
      capturedNaming!.context.beginRename("node-c", null);
    });
    renameDeferred.resolve();
    await expect(savePromise).resolves.toBe(true);
    expect(capturedNaming!.context.editorStore.getState().editor?.nodeID).toBe("node-c");
  } finally {
    if (previousMygo === undefined) Reflect.deleteProperty(globalThis, "mygo");
    else Object.assign(globalThis, { mygo: previousMygo });
  }
});
