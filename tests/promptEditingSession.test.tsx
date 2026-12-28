import { describe, expect, test } from "bun:test";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import {
  flushAllEntityWriters,
  flushEntityWriter,
  getFailedEntityWrite,
  retryFailedEntityWrites,
} from "@/api/useEntityWriter";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { promptTokensEqual, promptTokensFromText, promptTokensPlainText } from "@/lib/promptTokens";
import type { NodeConfig, NodeConfigPatch, PromptToken } from "@/mygo";
import {
  click,
  flushMicrotasks,
  pressKey,
  render,
  waitFor,
  type RenderedView,
} from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import { makeConfig, makeNode, makeTaskSummary } from "./helpers/factories";
import { deriveTaskUnit } from "@/lib/taskState";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 25)));
const compEvent = (type: string) => new CompositionEvent(type, { bubbles: true });
const startComp = (dom: HTMLElement) =>
  act(async () => {
    dom.focus();
    dom.dispatchEvent(compEvent("compositionstart"));
  });
const endPos = (view: EditorView) => view.state.doc.content.size - 1;
const insertEnd = (view: EditorView, text: string) =>
  act(async () => {
    view.dispatch(view.state.tr.insertText(text, endPos(view)));
  });

function captureViews() {
  const views = new Set<EditorView>();
  const proto = EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
  };
  const original = proto.updatePluginViews;
  proto.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
    return (views.add(this), original.apply(this, args));
  };
  registerCleanup(() => {
    proto.updatePluginViews = original;
  });
  return views;
}

function installMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.mygo;
  globals.mygo = {
    call,
    on: (name: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return () => set.delete(listener);
    },
  };
  registerCleanup(async () => {
    await act(async () => {
      await flushAllEntityWriters().catch(() => {});
    });
    await settle();
    if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previous;
  });
  return {
    emit: (name: string, payload: unknown) => {
      for (const listener of listeners.get(name) ?? []) {
        listener(payload);
      }
    },
  };
}

const anchorFor = (nodeID: string) => ({
  nodeID,
  type: "image" as const,
  x: 100,
  y: 100,
  width: 240,
  height: 160,
  right: 340,
  bottom: 260,
  centerX: 220,
  centerY: 180,
});

function dockElement(nodeID: string) {
  return (
    <SettingsModalProvider>
      <NodeConfiguration
        nodeID={nodeID}
        projectID="project"
        anchor={anchorFor(nodeID)}
        suspended={false}
        failureTask={null}
        enqueue={(work) => work()}
        close={() => {}}
        closeCanvasLayer={() => {}}
      />
    </SettingsModalProvider>
  );
}

async function renderDock(nodeID: string, views: Set<EditorView>): Promise<RenderedView> {
  const rendered = await render(dockElement(nodeID));
  registerCleanup(settle);
  await waitFor(() => views.size >= 1, "editor ready");
  return rendered;
}

describe("prompt editing session lifecycle", () => {
  test("debounced draft auto-save keeps baseline and session commit sends original baseline and final prompt with updated revision", async () => {
    const clock = installFakeClock();
    const views = captureViews();
    let config = makeConfig({ revision: 1, prompt: "A" });
    const draftCalls: Array<{ nodeID: string; patch: NodeConfigPatch }> = [];
    const commitCalls: unknown[][] = [];

    const bus = installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-draft", type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        draftCalls.push({ nodeID: String(args[0]), patch });
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: patch.prompt ?? config.prompt,
        };
        return structuredClone(config);
      }
      if (method === "Nodes.CommitPromptEdit") {
        commitCalls.push(args);
        const expectedRevision = Number(args[1]);
        const finalPrompt = args[3] as PromptToken[];
        if (expectedRevision !== config.revision) {
          throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        }
        if (!promptTokensEqual(config.prompt, finalPrompt)) {
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: finalPrompt,
          };
        }
        return structuredClone(config);
      }
      return [];
    });

    const rendered = await renderDock("node-draft", views);
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => view.state.doc.textContent === "A", "initial prompt");
    await insertEnd(view, "B");
    expect(view.state.doc.textContent).toBe("AB");
    expect(draftCalls).toEqual([]);
    expect(commitCalls).toEqual([]);

    await clock.advance(300);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(draftCalls).toHaveLength(1);
    expect(draftCalls[0]).toEqual({
      nodeID: "node-draft",
      patch: { prompt: promptTokensFromText("AB"), expected_revision: 1 },
    });
    expect(commitCalls).toEqual([]);
    expect(rendered.byTestID("node-configuration-dock").dataset.configDirty).toBe("true");

    // 自动保存回显触发的配置刷新不得把基线改成中间文本
    await act(async () => {
      bus.emit("resourceChanged", { resource: "node", kind: "updated", id: "node-draft" });
      await flushMicrotasks();
    });

    await act(async () => {
      dom.dispatchEvent(new FocusEvent("blur"));
      await flushAllEntityWriters();
    });
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0]![0]).toBe("node-draft");
    expect(commitCalls[0]![1]).toBe(2);
    expect(promptTokensPlainText(commitCalls[0]![2] as PromptToken[])).toBe("A");
    expect(promptTokensPlainText(commitCalls[0]![3] as PromptToken[])).toBe("AB");
    await waitFor(
      () => rendered.byTestID("node-configuration-dock").dataset.configDirty === "false",
      "clean after commit",
    );
  });

  test("auto-saved draft then local Ctrl+Z back to baseline immediately closed commits final text once", async () => {
    const clock = installFakeClock();
    const views = captureViews();
    let config = makeConfig({ revision: 1, prompt: "A" });
    const commitCalls: unknown[][] = [];
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-revert", type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: patch.prompt ?? config.prompt,
        };
        return structuredClone(config);
      }
      if (method === "Nodes.CommitPromptEdit") {
        commitCalls.push(args);
        const finalPrompt = args[3] as PromptToken[];
        if (!promptTokensEqual(config.prompt, finalPrompt)) {
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: finalPrompt,
          };
        }
        return structuredClone(config);
      }
      return [];
    });

    const rendered = await renderDock("node-revert", views);
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => view.state.doc.textContent === "A", "initial prompt");
    await insertEnd(view, "B");
    await clock.advance(300);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(config.revision).toBe(2);
    expect(promptTokensPlainText(config.prompt)).toBe("AB");

    await pressKey(dom, "z", { ctrlKey: true });
    expect(view.state.doc.textContent).toBe("A");
    await act(async () => {
      await rendered.unmount();
      await flushAllEntityWriters();
    });
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0]![1]).toBe(2);
    expect(promptTokensPlainText(commitCalls[0]![2] as PromptToken[])).toBe("A");
    expect(promptTokensPlainText(commitCalls[0]![3] as PromptToken[])).toBe("A");
    expect(promptTokensPlainText(config.prompt)).toBe("A");
  });

  test("blur during IME composition defers settlement until compositionend emits final text", async () => {
    const views = captureViews();
    let config = makeConfig({ revision: 1, prompt: "" });
    const commits: PromptToken[][] = [];
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-ime-blur", type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.CommitPromptEdit") {
        const finalPrompt = args[3] as PromptToken[];
        commits.push(finalPrompt);
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: finalPrompt,
        };
        return structuredClone(config);
      }
      return [];
    });

    const rendered = await renderDock("node-ime-blur", views);
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => Boolean(view), "view ready");
    await startComp(dom);
    await act(async () => {
      view.dispatch(view.state.tr.insertText("pinyin", 1));
    });
    await act(async () => {
      dom.dispatchEvent(new FocusEvent("blur"));
      await flushMicrotasks(3);
    });
    expect(commits).toEqual([]);

    act(() => {
      dom.dispatchEvent(compEvent("compositionend"));
      view.dispatch(view.state.tr.insertText("拼音", 1, endPos(view)));
    });
    await act(async () => {
      await flushMicrotasks(3);
      await flushEntityWriter("node-ime-blur").catch(() => {});
    });
    expect(commits.map((tokens) => promptTokensPlainText(tokens))).toEqual(["拼音"]);
  });

  test("generate awaits active composition before readOnly lock and commits final IME text before validation", async () => {
    const views = captureViews();
    let config = makeConfig({ revision: 1, prompt: "初" });
    const order: string[] = [];
    let committedPrompt = "";
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-ime-gen", type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.CommitPromptEdit") {
        const finalPrompt = args[3] as PromptToken[];
        committedPrompt = promptTokensPlainText(finalPrompt);
        order.push(`commit:${committedPrompt}`);
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: finalPrompt,
        };
        return structuredClone(config);
      }
      if (method === "Nodes.SubmitNodeTask") {
        order.push("submit");
        return {};
      }
      throw new Error(`Unexpected call: ${method}`);
    });

    const rendered = await renderDock("node-ime-gen", views);
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    const generate = rendered.byTestID<HTMLButtonElement>("configuration-generate");
    await waitFor(() => view.state.doc.textContent === "初" && !generate.disabled, "generate ready");
    await startComp(dom);
    await act(async () => {
      view.dispatch(view.state.tr.insertText("pinyin", endPos(view)));
    });
    await act(async () => {
      generate.click();
      generate.click();
      await flushMicrotasks(3);
    });
    expect(order).toEqual([]);
    expect(generate.disabled).toBe(false);

    await act(async () => {
      dom.dispatchEvent(compEvent("compositionend"));
      const end = endPos(view);
      view.dispatch(view.state.tr.insertText("拼音", end - 6, end));
      await flushMicrotasks(4);
    });
    await waitFor(() => order.includes("submit"), "submitted after composition");
    expect(order).toEqual(["commit:初拼音", "submit"]);
    expect(view.state.doc.textContent).toBe("初拼音");
  });

  test("switching nodes during active IME composition cancels uncommitted composition without saving partial text", async () => {
    const views = captureViews();
    const configs: Record<string, NodeConfig> = {
      "node-a": makeConfig({ revision: 1, prompt: "A" }),
      "node-b": makeConfig({ revision: 1, prompt: "B" }),
    };
    const commits: Array<{ nodeID: string; finalPrompt: string }> = [];
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(configs[String(args[0])]!);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.CommitPromptEdit") {
        const targetNodeID = String(args[0]);
        const finalPrompt = args[3] as PromptToken[];
        commits.push({ nodeID: targetNodeID, finalPrompt: promptTokensPlainText(finalPrompt) });
        configs[targetNodeID] = {
          ...configs[targetNodeID]!,
          revision: configs[targetNodeID]!.revision + 1,
          prompt: finalPrompt,
        };
        return structuredClone(configs[targetNodeID]!);
      }
      return [];
    });

    const view = await render(dockElement("node-a"));
    registerCleanup(settle);
    await waitFor(() => views.size === 1, "editor ready");
    const dom = view.byTestID("configuration-prompt-input");
    const editorView = [...views][0]!;
    await waitFor(() => editorView.state.doc.textContent === "A", "node-a loaded");
    await startComp(dom);
    await act(async () => {
      editorView.dispatch(editorView.state.tr.insertText("pin", endPos(editorView)));
    });
    await view.rerender(dockElement("node-b"));
    await act(async () => {
      await flushAllEntityWriters();
      await flushMicrotasks(2);
    });
    await waitFor(() => editorView.state.doc.textContent === "B", "node-b loaded");
    expect(commits).toEqual([]);
  });

  test("save failure blocks generate, retains prompt, and in-place retry commits the same baseline", async () => {
    const views = captureViews();
    let config = makeConfig({ revision: 1, prompt: "A" });
    let failCommit = true;
    const commits: unknown[][] = [];
    let submissions = 0;
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-fail", type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.CommitPromptEdit") {
        commits.push(args);
        if (failCommit) throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        const finalPrompt = args[3] as PromptToken[];
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: finalPrompt,
        };
        return structuredClone(config);
      }
      if (method === "Nodes.SubmitNodeTask") {
        submissions += 1;
        return {};
      }
      return [];
    });

    const rendered = await renderDock("node-fail", views);
    const editorView = [...views][0]!;
    await waitFor(() => editorView.state.doc.textContent === "A", "initial prompt");
    await insertEnd(editorView, "B");
    await act(async () => {
      rendered.byTestID<HTMLButtonElement>("configuration-generate").click();
      await flushMicrotasks(4);
    });
    await waitFor(() => Boolean(rendered.queryTestID("retry-config-save")), "save error shown");
    expect(submissions).toBe(0);
    expect(editorView.state.doc.textContent).toBe("AB");
    expect(commits).toHaveLength(1);
    expect(promptTokensPlainText(commits[0]![2] as PromptToken[])).toBe("A");

    failCommit = false;
    await click(rendered.byTestID("retry-config-save"));
    await waitFor(() => rendered.queryTestID("retry-config-save") === null, "retry recovered");
    expect(commits).toHaveLength(2);
    expect(commits[1]![1]).toBe(1);
    expect(promptTokensPlainText(commits[1]![2] as PromptToken[])).toBe("A");
    expect(promptTokensPlainText(commits[1]![3] as PromptToken[])).toBe("AB");

    await act(async () => {
      rendered.byTestID<HTMLButtonElement>("configuration-generate").click();
      await flushMicrotasks(4);
    });
    await waitFor(() => submissions === 1, "generate unblocked after retry");
  });

  test("external revision conflict blocks auto flush until explicit retry reloads latest baseline and unblocks generate", async () => {
    const views = captureViews();
    let config = makeConfig({ revision: 1, prompt: "A" });
    const commitCalls: unknown[][] = [];
    let configLoads = 0;
    let submissions = 0;
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-conflict", type: "image" });
      if (method === "Nodes.GetNodeConfig") {
        configLoads += 1;
        return structuredClone(config);
      }
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.CommitPromptEdit") {
        commitCalls.push(args);
        const expectedRevision = Number(args[1]);
        const finalPrompt = args[3] as PromptToken[];
        if (expectedRevision !== config.revision) {
          throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        }
        if (!promptTokensEqual(config.prompt, finalPrompt)) {
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: finalPrompt,
          };
        }
        return structuredClone(config);
      }
      if (method === "Nodes.SubmitNodeTask") {
        submissions += 1;
        return {};
      }
      return [];
    });

    const rendered = await renderDock("node-conflict", views);
    const view = [...views][0]!;
    await waitFor(() => view.state.doc.textContent === "A", "initial prompt");
    await insertEnd(view, "B");
    // 外部配置先推进到新 revision
    config = {
      ...config,
      revision: 2,
      expected_revision: 2,
      prompt: promptTokensFromText("X"),
    };
    const loadsBeforeFlush = configLoads;

    await act(async () => {
      rendered.byTestID<HTMLButtonElement>("configuration-generate").click();
      await flushMicrotasks(4);
    });
    await waitFor(() => Boolean(rendered.queryTestID("retry-config-save")), "conflict failure shown");
    expect(submissions).toBe(0);
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0]![1]).toBe(1);
    expect(promptTokensPlainText(commitCalls[0]![2] as PromptToken[])).toBe("A");
    expect(promptTokensPlainText(commitCalls[0]![3] as PromptToken[])).toBe("AB");
    expect(configLoads).toBe(loadsBeforeFlush);
    expect(rendered.byTestID("node-configuration-dock").dataset.configDirty).toBe("true");
    expect(view.state.doc.textContent).toBe("AB");

    await click(rendered.byTestID("retry-config-save"));
    await waitFor(
      () => rendered.queryTestID("retry-config-save") === null,
      "conflict retry recovered",
    );
    expect(configLoads).toBe(loadsBeforeFlush + 1);
    expect(commitCalls).toHaveLength(2);
    expect(commitCalls[1]![1]).toBe(2);
    expect(promptTokensPlainText(commitCalls[1]![2] as PromptToken[])).toBe("X");
    expect(promptTokensPlainText(commitCalls[1]![3] as PromptToken[])).toBe("AB");
    expect(config.revision).toBe(3);
    expect(promptTokensPlainText(config.prompt)).toBe("AB");
    expect(rendered.byTestID("node-configuration-dock").dataset.configDirty).toBe("false");

    await act(async () => {
      rendered.byTestID<HTMLButtonElement>("configuration-generate").click();
      await flushMicrotasks(4);
    });
    await waitFor(() => submissions === 1, "generate unblocked after conflict retry");
  });

  test("detached conflict auto flush keeps old revision and only explicit retry reloads latest prompt", async () => {
    const views = captureViews();
    let config = makeConfig({ revision: 1, prompt: "A" });
    const commitCalls: unknown[][] = [];
    let configLoads = 0;
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") {
        return makeNode({ id: "node-detached-conflict", type: "image" });
      }
      if (method === "Nodes.GetNodeConfig") {
        configLoads += 1;
        return structuredClone(config);
      }
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.CommitPromptEdit") {
        commitCalls.push(args);
        const expectedRevision = Number(args[1]);
        const finalPrompt = args[3] as PromptToken[];
        if (expectedRevision !== config.revision) {
          throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        }
        if (!promptTokensEqual(config.prompt, finalPrompt)) {
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: finalPrompt,
          };
        }
        return structuredClone(config);
      }
      return [];
    });

    const rendered = await renderDock("node-detached-conflict", views);
    const view = [...views][0]!;
    await waitFor(() => view.state.doc.textContent === "A", "initial prompt");
    await insertEnd(view, "B");
    config = {
      ...config,
      revision: 2,
      expected_revision: 2,
      prompt: promptTokensFromText("X"),
    };
    await act(async () => {
      rendered.byTestID<HTMLButtonElement>("configuration-generate").click();
      await flushMicrotasks(4);
    });
    await waitFor(
      () => Boolean(rendered.queryTestID("retry-config-save")),
      "conflict failure shown",
    );
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0]![1]).toBe(1);

    const loadsBeforeDetach = configLoads;
    const commitsBeforeDetach = commitCalls.length;
    await act(async () => {
      await rendered.unmount();
    });
    await act(async () => {
      await flushAllEntityWriters().catch(() => {});
      await flushMicrotasks(3);
    });
    expect(configLoads).toBe(loadsBeforeDetach);
    expect(config.revision).toBe(2);
    expect(promptTokensPlainText(config.prompt)).toBe("X");
    const detachedCommits = commitCalls.slice(commitsBeforeDetach);
    expect(detachedCommits.length).toBeGreaterThan(0);
    for (const call of detachedCommits) {
      expect(call[1]).toBe(1);
      expect(promptTokensPlainText(call[2] as PromptToken[])).toBe("A");
      expect(promptTokensPlainText(call[3] as PromptToken[])).toBe("AB");
    }

    await act(async () => {
      await retryFailedEntityWrites(["node-detached-conflict"]);
    });
    expect(configLoads).toBe(loadsBeforeDetach + 1);
    expect(config.revision).toBe(3);
    expect(promptTokensPlainText(config.prompt)).toBe("AB");
    const explicitCall = commitCalls[commitCalls.length - 1]!;
    expect(explicitCall[1]).toBe(2);
    expect(promptTokensPlainText(explicitCall[2] as PromptToken[])).toBe("X");
    expect(promptTokensPlainText(explicitCall[3] as PromptToken[])).toBe("AB");
    await flushAllEntityWriters();
  });

  test("detached explicit retry marks revision conflict then reloads latest config on second retry", async () => {
    const views = captureViews();
    let config = makeConfig({ revision: 1, prompt: "A" });
    let failWithPlainError = true;
    const commitCalls: unknown[][] = [];
    let configLoads = 0;
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") {
        return makeNode({ id: "node-detached-escalate", type: "image" });
      }
      if (method === "Nodes.GetNodeConfig") {
        configLoads += 1;
        return structuredClone(config);
      }
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.CommitPromptEdit") {
        commitCalls.push(args);
        if (failWithPlainError) throw new Error("database unavailable");
        const expectedRevision = Number(args[1]);
        const finalPrompt = args[3] as PromptToken[];
        if (expectedRevision !== config.revision) {
          throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        }
        if (!promptTokensEqual(config.prompt, finalPrompt)) {
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: finalPrompt,
          };
        }
        return structuredClone(config);
      }
      return [];
    });

    const rendered = await renderDock("node-detached-escalate", views);
    const view = [...views][0]!;
    await waitFor(() => view.state.doc.textContent === "A", "initial prompt");
    await insertEnd(view, "B");
    await act(async () => {
      rendered.byTestID<HTMLButtonElement>("configuration-generate").click();
      await flushMicrotasks(4);
    });
    await waitFor(
      () => Boolean(rendered.queryTestID("retry-config-save")),
      "plain save failure shown",
    );
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0]![1]).toBe(1);

    await act(async () => {
      await rendered.unmount();
    });
    await act(async () => {
      await flushAllEntityWriters().catch(() => {});
      await flushMicrotasks(3);
    });
    const loadsBeforeExternalEdit = configLoads;
    const commitsBeforeExternalEdit = commitCalls.length;
    config = {
      ...config,
      revision: 2,
      expected_revision: 2,
      prompt: promptTokensFromText("X"),
    };
    failWithPlainError = false;

    await act(async () => {
      await expect(retryFailedEntityWrites(["node-detached-escalate"])).rejects.toThrow();
    });
    expect(configLoads).toBe(loadsBeforeExternalEdit);
    expect(commitCalls).toHaveLength(commitsBeforeExternalEdit + 1);
    const firstRetry = commitCalls[commitCalls.length - 1]!;
    expect(firstRetry[1]).toBe(1);
    expect(promptTokensPlainText(firstRetry[2] as PromptToken[])).toBe("A");
    expect(promptTokensPlainText(firstRetry[3] as PromptToken[])).toBe("AB");
    expect(getFailedEntityWrite("node-detached-escalate")?.revisionConflict).toBe(true);
    expect(config.revision).toBe(2);
    expect(promptTokensPlainText(config.prompt)).toBe("X");

    await act(async () => {
      await retryFailedEntityWrites(["node-detached-escalate"]);
    });
    expect(configLoads).toBe(loadsBeforeExternalEdit + 1);
    expect(commitCalls).toHaveLength(commitsBeforeExternalEdit + 2);
    const secondRetry = commitCalls[commitCalls.length - 1]!;
    expect(secondRetry[1]).toBe(2);
    expect(promptTokensPlainText(secondRetry[2] as PromptToken[])).toBe("X");
    expect(promptTokensPlainText(secondRetry[3] as PromptToken[])).toBe("AB");
    expect(config.revision).toBe(3);
    expect(promptTokensPlainText(config.prompt)).toBe("AB");
    expect(getFailedEntityWrite("node-detached-escalate")).toBeUndefined();
    await flushAllEntityWriters();
  });

  test("rapid A -> B -> A switch queues new initial load after previous session settlement and adopts failed state", async () => {
    const views = captureViews();
    const configs: Record<string, NodeConfig> = {
      "node-a": makeConfig({ revision: 1, prompt: "A" }),
      "node-b": makeConfig({ revision: 1, prompt: "B" }),
    };
    const order: string[] = [];
    let failCommit = true;
    const commitGate = Promise.withResolvers<void>();
    registerCleanup(() => commitGate.resolve());
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "image" });
      if (method === "Nodes.GetNodeConfig") {
        order.push(`load:${String(args[0])}`);
        return structuredClone(configs[String(args[0])]!);
      }
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.CommitPromptEdit") {
        const targetNodeID = String(args[0]);
        order.push(`commit:${targetNodeID}`);
        if (targetNodeID === "node-a" && failCommit) {
          await commitGate.promise;
          throw new Error('kurobako_err:{"code":"node_locked"}');
        }
        const finalPrompt = args[3] as PromptToken[];
        configs[targetNodeID] = {
          ...configs[targetNodeID]!,
          revision: configs[targetNodeID]!.revision + 1,
          expected_revision: configs[targetNodeID]!.revision + 1,
          prompt: finalPrompt,
        };
        return structuredClone(configs[targetNodeID]!);
      }
      return [];
    });

    const view = await render(dockElement("node-a"));
    registerCleanup(settle);
    await waitFor(() => views.size === 1, "editor ready");
    const editorView = [...views][0]!;
    const dom = view.byTestID("configuration-prompt-input");
    await waitFor(() => editorView.state.doc.textContent === "A", "node-a loaded");
    order.length = 0;

    await insertEnd(editorView, "B");
    await view.rerender(dockElement("node-b"));
    await act(async () => {
      await flushMicrotasks(2);
    });
    await waitFor(() => editorView.state.doc.textContent === "B", "node-b loaded");
    // 切回 A 时旧 A 会话结算仍在途，新 A 首载必须排在它之后
    await view.rerender(dockElement("node-a"));
    await act(async () => {
      await flushMicrotasks(3);
    });
    expect(order).toEqual(["commit:node-a", "load:node-b"]);
    expect(view.queryTestID("retry-config-save")).toBeNull();

    await act(async () => {
      commitGate.resolve();
      await flushAllEntityWriters().catch(() => {});
      await flushMicrotasks(3);
    });
    await waitFor(() => Boolean(view.queryTestID("retry-config-save")), "adopted failure shown");
    const loadAIndex = order.indexOf("load:node-a");
    expect(loadAIndex).toBeGreaterThan(0);
    expect(order.slice(0, loadAIndex + 1)).toEqual([
      "commit:node-a",
      "load:node-b",
      "load:node-a",
    ]);
    expect(editorView.state.doc.textContent).toBe("AB");
    expect(dom).toBeTruthy();

    failCommit = false;
    await click(view.byTestID("retry-config-save"));
    await waitFor(() => view.queryTestID("retry-config-save") === null, "adopted failure retried");
    expect(promptTokensPlainText(configs["node-a"]!.prompt)).toBe("AB");
  });

  test("local Ctrl+Z inside the prompt input never triggers project undo even after local history is exhausted", async () => {
    const views = captureViews();
    const config = makeConfig({ revision: 1, prompt: "A" });
    installMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-local-undo", type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.UpdateNodeConfig" || method === "Nodes.CommitPromptEdit") {
        return structuredClone(config);
      }
      return [];
    });
    let undoCount = 0;
    let redoCount = 0;
    const rendered = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="node-local-undo"
          projectID="project"
          anchor={anchorFor("node-local-undo")}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          onUndo={async () => {
            undoCount += 1;
          }}
          onRedo={async () => {
            redoCount += 1;
          }}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>,
    );
    registerCleanup(settle);
    await waitFor(() => views.size >= 1, "editor ready");
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => view.state.doc.textContent === "A", "initial prompt");
    await insertEnd(view, "B");
    await pressKey(dom, "z", { ctrlKey: true });
    expect(view.state.doc.textContent).toBe("A");
    expect(undoCount).toBe(0);
    await pressKey(dom, "z", { ctrlKey: true });
    expect(view.state.doc.textContent).toBe("A");
    expect(undoCount).toBe(0);
    await pressKey(dom, "z", { ctrlKey: true, shiftKey: true });
    expect(view.state.doc.textContent).toBe("AB");
    expect(redoCount).toBe(0);
    await pressKey(dom, "z", { ctrlKey: true });
    await pressKey(dom, "y", { ctrlKey: true });
    expect(view.state.doc.textContent).toBe("AB");
    expect(redoCount).toBe(0);
    await pressKey(dom, "y", { ctrlKey: true });
    await pressKey(dom, "Z", { ctrlKey: true, shiftKey: true });
    expect(view.state.doc.textContent).toBe("AB");
    expect(undoCount).toBe(0);
    expect(redoCount).toBe(0);
  });

  test("read-only locked prompt input isolates undo and redo shortcuts from the project timeline", async () => {
    const views = captureViews();
    const config = makeConfig({ revision: 1, prompt: "锁定提示词" });
    installMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-readonly-prompt", type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.UpdateNodeConfig" || method === "Nodes.CommitPromptEdit") {
        return structuredClone(config);
      }
      return [];
    });
    let undoCount = 0;
    let redoCount = 0;
    const rendered = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="node-readonly-prompt"
          projectID="project"
          anchor={anchorFor("node-readonly-prompt")}
          suspended={false}
          activeTask={deriveTaskUnit([makeTaskSummary({
            id: "task-readonly-prompt",
            node_id: "node-readonly-prompt",
            status: "running",
          })])}
          failureTask={null}
          enqueue={(work) => work()}
          onUndo={async () => {
            undoCount += 1;
          }}
          onRedo={async () => {
            redoCount += 1;
          }}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>,
    );
    registerCleanup(settle);
    await waitFor(() => views.size >= 1, "editor ready");
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => rendered.byTestID("node-configuration-dock").dataset.readOnly === "true", "read-only dock");
    await act(async () => dom.focus());
    for (const options of [
      { key: "z", ctrlKey: true },
      { key: "z", ctrlKey: true, shiftKey: true },
      { key: "y", ctrlKey: true },
      { key: "Z", metaKey: true, shiftKey: true },
      { key: "Y", metaKey: true },
    ]) {
      const event = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ...options,
      });
      await act(async () => {
        dom.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
    }
    expect(undoCount).toBe(0);
    expect(redoCount).toBe(0);
  });

  test("external project undo refreshes open prompt editor, resets local history, baseline and confirmed revision", async () => {
    const views = captureViews();
    let config = makeConfig({ revision: 1, prompt: "A" });
    const commitCalls: unknown[][] = [];
    const bus = installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-undo", type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.CommitPromptEdit") {
        commitCalls.push(args);
        const finalPrompt = args[3] as PromptToken[];
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: finalPrompt,
        };
        return structuredClone(config);
      }
      return [];
    });

    const rendered = await renderDock("node-undo", views);
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => view.state.doc.textContent === "A", "initial prompt");
    await insertEnd(view, "B");
    await act(async () => {
      dom.dispatchEvent(new FocusEvent("blur"));
      await flushAllEntityWriters();
    });
    expect(commitCalls).toHaveLength(1);
    expect(view.state.doc.textContent).toBe("AB");

    // 模拟外部项目撤销恢复提示词并发布节点更新
    config = { ...config, revision: config.revision + 1, expected_revision: config.revision + 1, prompt: promptTokensFromText("A") };
    await act(async () => {
      bus.emit("resourceChanged", { resource: "node", kind: "updated", id: "node-undo" });
      await flushMicrotasks(3);
    });
    await waitFor(() => view.state.doc.textContent === "A", "external undo refreshed prompt");
    // 本地历史已重置：再次 Ctrl+Z 既不会恢复 AB 也不会穿透提交
    await pressKey(dom, "z", { ctrlKey: true });
    expect(view.state.doc.textContent).toBe("A");
    expect(commitCalls).toHaveLength(1);

    await insertEnd(view, "C");
    await act(async () => {
      dom.dispatchEvent(new FocusEvent("blur"));
      await flushAllEntityWriters();
    });
    expect(commitCalls).toHaveLength(2);
    expect(commitCalls[1]![1]).toBe(3);
    expect(promptTokensPlainText(commitCalls[1]![2] as PromptToken[])).toBe("A");
    expect(promptTokensPlainText(commitCalls[1]![3] as PromptToken[])).toBe("AC");
  });
});
