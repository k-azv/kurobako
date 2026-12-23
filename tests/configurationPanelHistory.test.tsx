import { describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { pressKey, render, waitFor } from "./helpers/dom";
import { makeConfig, makeNode } from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function installMockMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = { call, on: () => () => {} };
  registerCleanup(async () => {
    await act(async () => flushAllEntityWriters());
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });
}

function makeDockAnchor(nodeID: string) {
  return { nodeID, type: "image" as const, x: 100, y: 100, width: 240, height: 160, right: 340, bottom: 260, centerX: 220, centerY: 180 };
}

function renderDock(
  nodeID: string,
  options: {
    onUndo?: () => Promise<void>;
    onRedo?: () => Promise<void>;
  } = {},
) {
  return render(
    <SettingsModalProvider>
      <NodeConfiguration
        nodeID={nodeID}
        projectID="project"
        anchor={makeDockAnchor(nodeID)}
        suspended={false}
        failureTask={null}
        enqueue={(work) => work()}
        onUndo={options.onUndo}
        onRedo={options.onRedo}
        close={() => {}}
        closeCanvasLayer={() => {}}
      />
    </SettingsModalProvider>,
  );
}

describe("configuration panel history shortcuts", () => {
  test("routes redo shortcuts symmetrically on the panel shell and skips defaultPrevented or IME composing events", async () => {
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-redo-shell", type: "image" });
      if (method === "Nodes.GetNodeConfig") return makeConfig({ prompt: "提示词" });
      if (method === "Generation.ListModels") return [];
      return [];
    });
    const onUndo = mock(async () => {});
    const onRedo = mock(async () => {});
    const view = await renderDock("node-redo-shell", { onUndo, onRedo });
    const dock = view.byTestID("node-configuration-dock");
    await waitFor(() => !view.byTestID<HTMLButtonElement>("configuration-generate").disabled, "ready");

    await pressKey(dock, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(() => onRedo.mock.calls.length === 1, "shell redo via Ctrl+Shift+Z");
    await pressKey(dock, "y", { ctrlKey: true });
    await waitFor(() => onRedo.mock.calls.length === 2, "shell redo via Ctrl+Y");
    expect(onUndo).not.toHaveBeenCalled();

    await pressKey(dock, "y", { ctrlKey: true, shiftKey: true });
    await pressKey(dock, "z", { ctrlKey: true, altKey: true });
    expect(onRedo.mock.calls.length).toBe(2);

    const prevented = new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    prevented.preventDefault();
    await act(async () => {
      dock.dispatchEvent(prevented);
    });
    expect(onRedo.mock.calls.length).toBe(2);

    const composing = new KeyboardEvent("keydown", {
      key: "y",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composing, "isComposing", { value: true });
    await act(async () => {
      dock.dispatchEvent(composing);
    });
    expect(composing.defaultPrevented).toBe(false);
    expect(onRedo.mock.calls.length).toBe(2);
  });

  test("catches rejected onRedo shortcut inside configuration dock and displays error feedback", async () => {
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-redo-err", type: "image" });
      if (method === "Nodes.GetNodeConfig") return makeConfig({ prompt: "提示词" });
      return [];
    });

    const view = await renderDock("node-redo-err", {
      onRedo: async () => {
        throw new Error('kurobako_err:{"code":"undo_target_changed"}');
      },
    });

    const dock = view.byTestID("node-configuration-dock");
    await waitFor(() => !view.byTestID<HTMLButtonElement>("configuration-generate").disabled, "ready");
    await pressKey(dock, "y", { ctrlKey: true });
    await waitFor(() => Boolean(view.queryTestID("configuration-feedback")), "redo error shown");
    expect(view.byTestID("configuration-feedback").textContent).toContain("节点当前状态已变更，无法撤销");
  });
});
