import { expect, test } from "bun:test";
import { act, useRef } from "react";
import { handleNodeClick, handleNodeDoubleClick } from "@/features/canvas/canvasFlowSurface";
import {
  NodeNameContext,
  type NodeNameContextValue,
  type NodeNameEditorState,
} from "@/features/canvas/contexts";
import { NodeNameControl } from "@/features/canvas/nodes/NodeNameControl";
import { click, pressKey, render, setInput, waitFor } from "./helpers/dom";

async function renderNameControl(surface: "floating" | "dock", initialName = "图片 1") {
  const saves: Array<{ nodeID: string; name: string; restoreFocus: boolean }> = [];
  const closes: boolean[] = [];

  function Harness() {
    const editorRef = useRef<NodeNameEditorState | null>(null);
    const listeners = useRef(new Set<() => void>());
    const setEditor = (next: NodeNameEditorState | null) => {
      editorRef.current = next;
      for (const fn of Array.from(listeners.current)) fn();
    };
    const value: NodeNameContextValue = {
      subscribeEditor: (fn) => {
        listeners.current.add(fn);
        return () => listeners.current.delete(fn);
      },
      getEditor: () => editorRef.current,
      nameFor: () => initialName,
      beginRename: (nodeID, nextSurface, returnFocus) =>
        setEditor({ nodeID, surface: nextSurface, returnFocus }),
      closeRename: (restoreFocus) => {
        closes.push(restoreFocus);
        const returnFocus = editorRef.current?.returnFocus ?? null;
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
    return input;
  };
  return { ...view, saves, closes, openEditor };
}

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
