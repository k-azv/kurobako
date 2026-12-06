import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useRef } from "react";
import type { Root } from "react-dom/client";
import type { NodeNameContextValue, NodeNameEditorState } from "@/features/canvas/contexts";

let NodeNameControl: typeof import("@/features/canvas/nodes/NodeNameControl").NodeNameControl;
let NodeNameContext: typeof import("@/features/canvas/contexts").NodeNameContext;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ NodeNameControl } = await import("@/features/canvas/nodes/NodeNameControl"));
  ({ NodeNameContext } = await import("@/features/canvas/contexts"));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 24));
  });
}

function Harness({
  surface,
  initialName,
  saves,
  closes,
}: {
  surface: "floating" | "dock";
  initialName: string;
  saves: Array<{ nodeID: string; name: string; restoreFocus: boolean }>;
  closes: Array<boolean>;
}) {
  const editorRef = useRef<NodeNameEditorState | null>(null);
  const listenersRef = useRef(new Set<() => void>());
  const setEditor = (next: NodeNameEditorState | null) => {
    editorRef.current = next;
    for (const listener of Array.from(listenersRef.current)) listener();
  };
  const value: NodeNameContextValue = {
    subscribeEditor: (listener) => {
      listenersRef.current.add(listener);
      return () => listenersRef.current.delete(listener);
    },
    getEditor: () => editorRef.current,
    nameFor: () => initialName,
    beginRename: (nodeID, nextSurface, returnFocus) => {
      setEditor({ nodeID, surface: nextSurface, returnFocus });
    },
    closeRename: (restoreFocus) => {
      closes.push(restoreFocus);
      const returnFocus = editorRef.current?.returnFocus ?? null;
      setEditor(null);
      if (restoreFocus) {
        requestAnimationFrame(() => returnFocus?.focus({ preventScroll: true }));
      }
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

async function renderHarness(
  surface: "floating" | "dock",
  initialName = "图片 1",
): Promise<{
  close: () => Promise<void>;
  saves: Array<{ nodeID: string; name: string; restoreFocus: boolean }>;
  closes: Array<boolean>;
}> {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  const saves: Array<{ nodeID: string; name: string; restoreFocus: boolean }> = [];
  const closes: boolean[] = [];
  await act(async () => {
    root.render(
      <Harness
        surface={surface}
        initialName={initialName}
        saves={saves}
        closes={closes}
      />,
    );
  });
  await settle();
  return {
    saves,
    closes,
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function byTestID(testID: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

async function changeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("floating name opens on double click and commits Chinese IME input on Enter", async () => {
  const rendered = await renderHarness("floating");
  try {
    const label = byTestID("node-name-label-floating-node-a")!;
    await act(async () => {
      label.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const input = byTestID("node-name-input-floating-node-a") as HTMLInputElement;
    expect(input).not.toBeNull();
    await settle();
    await changeInputValue(input, "雨夜街道");

    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const composingEnter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(composingEnter, "isComposing", { value: true });
      input.dispatchEvent(composingEnter);
    });
    expect(rendered.saves).toEqual([]);

    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await settle();
    expect(rendered.saves).toEqual([
      { nodeID: "node-a", name: "雨夜街道", restoreFocus: true },
    ]);
    expect(byTestID("node-name-input-floating-node-a")).toBeNull();
  } finally {
    await rendered.close();
  }
});

test("dock name opens on click and Escape cancels with focus returned to its trigger", async () => {
  const rendered = await renderHarness("dock", "雨夜街道");
  try {
    const label = byTestID("node-name-label-dock-node-a")!;
    label.focus();
    await act(async () => label.click());
    const input = byTestID("node-name-input-dock-node-a") as HTMLInputElement;
    await settle();
    expect(document.activeElement).toBe(input);
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await settle();
    expect(rendered.saves).toEqual([]);
    expect(rendered.closes).toEqual([true]);
    expect(document.activeElement).toBe(byTestID("node-name-label-dock-node-a"));
  } finally {
    await rendered.close();
  }
});

test("blank Enter submits an empty name for backend fallback", async () => {
  const rendered = await renderHarness("floating", "图片 1");
  try {
    await act(async () => {
      byTestID("node-name-label-floating-node-a")!.dispatchEvent(
        new MouseEvent("dblclick", { bubbles: true }),
      );
    });
    const input = byTestID("node-name-input-floating-node-a") as HTMLInputElement;
    await settle();
    await changeInputValue(input, "   ");
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await settle();
    expect(rendered.saves).toEqual([
      { nodeID: "node-a", name: "   ", restoreFocus: true },
    ]);
  } finally {
    await rendered.close();
  }
});

test("Enter saves an unchanged name as an explicit rename", async () => {
  const rendered = await renderHarness("dock");
  try {
    await act(async () => byTestID("node-name-label-dock-node-a")!.click());
    await settle();
    const input = byTestID("node-name-input-dock-node-a")!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(rendered.saves).toEqual([{ nodeID: "node-a", name: "图片 1", restoreFocus: true }]);
  } finally {
    await rendered.close();
  }
});

test("floating name trigger allows single-click configuration open but blocks double-click viewer/editor", async () => {
  const { handleNodeClick, handleNodeDoubleClick } = await import(
    "@/features/canvas/canvasFlowSurface"
  );
  const trigger = document.createElement("button");
  trigger.className = "node-name-trigger";
  const body = document.createElement("div");
  const openedConfigs: string[] = [];
  const openedViewers: string[] = [];
  const openedEditors: string[] = [];
  const clearedConfigs: Array<string | null> = [];
  const props = {
    expandedVersionNodeID: null,
    setExpandedVersionNodeID: () => {},
    openTextEditor: (id: string) => openedEditors.push(id),
    openViewer: (id: string) => openedViewers.push(id),
    configurationNode: null,
    setConfigurationNode: (value: string | null | ((current: string | null) => string | null)) => {
      clearedConfigs.push(typeof value === "function" ? value(null) : value);
    },
    openConfigurationNode: (id: string) => openedConfigs.push(id),
    scheduleAnchor: () => {},
  };
  const node = { id: "node-a", type: "text" } as never;

  handleNodeClick(props, { target: trigger, detail: 1 } as never, node);
  expect(openedConfigs).toEqual(["node-a"]);

  handleNodeClick(props, { target: trigger, detail: 2 } as never, node);
  handleNodeDoubleClick(props, { target: trigger, detail: 2 } as never, node);
  expect(openedEditors).toEqual([]);
  expect(openedViewers).toEqual([]);

  handleNodeClick(props, { target: body, detail: 2 } as never, node);
  handleNodeDoubleClick(props, { target: body, detail: 2 } as never, node);
  expect(openedEditors).toEqual(["node-a"]);
  expect(clearedConfigs).toEqual([null]);
});
