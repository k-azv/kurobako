import { describe, expect, test } from "bun:test";
import { TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { canvasStore } from "@/features/canvas/canvasStore";
import { promptTokensPlainText } from "@/lib/promptTokens";
import type { CanvasNode, NodeConfig, PromptToken, ReferenceSlot, UndoResult } from "@/mygo";
import {
  cardElement,
  chooseVisibility,
  clickCard,
  edgeClasses,
  edgeElement,
  feedbackGraphNodes,
  feedbackProject,
  mockReducedMotion,
  mountFeedbackWorkspace,
  prepareCanvasFeedbackTestEnvironment,
  renderedEdgeIDs,
} from "./helpers/canvasConnectionFeedback";
import { click, flushMicrotasks, pressKey, waitFor } from "./helpers/dom";
import { makeEvaluatedConfig, makeConfig, makeMediaPreview, makeNode } from "./helpers/factories";
import { installFakeClock } from "./helpers/fakeTimers";
import { imageAndTextMode, makeReadyAdmission } from "./helpers/mentionLinkHarness";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();
prepareCanvasFeedbackTestEnvironment();

function captureViews(): Set<EditorView> {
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

function makeTargetConfig(overrides: Partial<NodeConfig> = {}): NodeConfig {
  return makeConfig({
    revision: 1,
    input_mode: "omni-reference",
    evaluated: makeEvaluatedConfig({
      active_mode: "omni-reference",
      modes: [imageAndTextMode()],
      can_submit: true,
    }),
    reference_admission: makeReadyAdmission(),
    ...overrides,
  });
}

function readyMentionNodes(): CanvasNode[] {
  const nodes = feedbackGraphNodes();
  const source = nodes.find((entry) => entry.node.id === "node-a")!;
  source.node.current_asset_id = "asset-a";
  source.node.media = makeMediaPreview({ name: "甲", mime_type: "image/png" });
  const target = nodes.find((entry) => entry.node.id === "node-d")!;
  target.node.type = "video";
  return nodes;
}

function readViewportDataset(): { x: string; y: string; zoom: string } {
  const workspace = document.querySelector<HTMLElement>('[data-testid="workspace"]')!;
  return {
    x: workspace.dataset.viewportX ?? "",
    y: workspace.dataset.viewportY ?? "",
    zoom: workspace.dataset.viewportZoom ?? "",
  };
}

async function openTargetPrompt(nodeID: string, views: Set<EditorView>) {
  await clickCard(nodeID);
  await waitFor(
    () => document.querySelector<HTMLElement>('[data-testid="node-configuration-dock"]')?.dataset.nodeId === nodeID,
    "target configuration dock",
  );
  await waitFor(() => views.size >= 1, "prompt editor view");
  const promptDOM = document.querySelector<HTMLElement>('[data-testid="configuration-prompt-input"]')!;
  await waitFor(() => promptDOM.getAttribute("aria-disabled") === "false", "prompt editable");
  const view = Array.from(views).at(-1)!;
  return { view, promptDOM };
}

async function selectCanvasMention(view: EditorView, query: string, sourceNodeID: string) {
  await act(async () => {
    const end = view.state.doc.content.size - 1;
    view.focus();
    const tr = view.state.tr.insertText(`@${query}`, end);
    tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
    view.dispatch(tr);
  });
  await waitFor(
    () =>
      Boolean(
        document.querySelector(
          `[data-testid="prompt-mention-item"][data-source="canvas_node"][data-node-id="${sourceNodeID}"]`,
        ),
      ),
    `canvas mention candidate ${sourceNodeID}`,
  );
  const item = document.querySelector<HTMLButtonElement>(
    `[data-testid="prompt-mention-item"][data-source="canvas_node"][data-node-id="${sourceNodeID}"]`,
  )!;
  await click(item);
}

function cloneSlots(slots: readonly ReferenceSlot[]): ReferenceSlot[] {
  return slots.map((slot) => ({ ...slot }));
}

describe("canvas prompt @ mention link feedback and two-layer undo", () => {
  test("hidden mode reveals newly linked edge with 1200ms hold + 150ms fade while keeping camera still, panel open, and prompt focused", async () => {
    const clock = installFakeClock(150);
    const views = captureViews();
    const nodes = readyMentionNodes();
    let config = makeTargetConfig();
    const { view: workspace, backend } = await mountFeedbackWorkspace({
      nodes,
      config,
      handleOverride: (method, args, state) => {
        if (method === "Nodes.GetNodeConfig" && String(args[0]) === "node-d") {
          return { value: structuredClone(config) };
        }
        if (method === "Nodes.AddPickerNodeReference") {
          const sourceID = String(args[0]);
          const targetID = String(args[1]);
          const nextNodes = structuredClone(state.getNodes());
          const target = nextNodes.find((entry) => entry.node.id === targetID)!;
          target.node.node_references = [
            ...(target.node.node_references ?? []),
            { source_node_id: sourceID, source_type: "image", current_asset_id: "asset-a" },
          ];
          state.setNodes(nextNodes);
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            references: [
              ...config.references,
              {
                id: "slot-mention-a",
                kind: "node_reference",
                source_node_id: sourceID,
                asset_id: "asset-a",
                role: "reference",
              },
            ],
          };
          return { value: { config: structuredClone(config), slot_id: "slot-mention-a" } };
        }
        return undefined;
      },
    });
    registerCleanup(async () => {
      await act(async () => {
        await flushAllEntityWriters().catch(() => {});
      });
    });

    await chooseVisibility(workspace, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden initial edges");
    const { view: editor, promptDOM } = await openTargetPrompt("node-d", views);
    const viewportBefore = readViewportDataset();

    await selectCanvasMention(editor, "甲", "node-a");
    await waitFor(
      () =>
        backend.calls.some(
          (call) =>
            call.method === "Nodes.AddPickerNodeReference" &&
            call.args[0] === "node-a" &&
            call.args[1] === "node-d",
        ),
      "mention link write",
    );
    await waitFor(
      () => Boolean(workspace.queryTestID("prompt-ref-pill")?.dataset.valid === "true"),
      "valid inline pill inserted",
    );
    await waitFor(() => Boolean(edgeElement("node-a->node-d")), "hidden reveal edge mounted");
    expect(edgeClasses("node-a->node-d")).toContain("is-connection-feedback");
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created");
    expect(edgeElement("node-c->node-d")).toBeNull();
    expect(workspace.queryTestID("node-configuration-dock")?.dataset.nodeId).toBe("node-d");
    expect(promptDOM.contains(document.activeElement)).toBe(true);
    expect(readViewportDataset()).toEqual(viewportBefore);

    await clock.advance(1199);
    expect(edgeElement("node-a->node-d")).not.toBeNull();
    expect(edgeClasses("node-a->node-d")).not.toContain("is-recently-created-fading");
    await clock.advance(1);
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created-fading");
    await clock.advance(150);
    expect(renderedEdgeIDs()).toEqual([]);
  });

  test("hidden mode with prefers-reduced-motion holds full 1200ms then removes revealed edge without fading", async () => {
    mockReducedMotion(true);
    const clock = installFakeClock(150);
    const views = captureViews();
    const nodes = readyMentionNodes();
    let config = makeTargetConfig();
    const { view: workspace } = await mountFeedbackWorkspace({
      nodes,
      config,
      handleOverride: (method, args, state) => {
        if (method === "Nodes.GetNodeConfig" && String(args[0]) === "node-d") {
          return { value: structuredClone(config) };
        }
        if (method === "Nodes.AddPickerNodeReference") {
          const sourceID = String(args[0]);
          const targetID = String(args[1]);
          const nextNodes = structuredClone(state.getNodes());
          const target = nextNodes.find((entry) => entry.node.id === targetID)!;
          target.node.node_references = [
            ...(target.node.node_references ?? []),
            { source_node_id: sourceID, source_type: "image", current_asset_id: "asset-a" },
          ];
          state.setNodes(nextNodes);
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            references: [
              {
                id: "slot-rm-a",
                kind: "node_reference",
                source_node_id: sourceID,
                asset_id: "asset-a",
                role: "reference",
              },
            ],
          };
          return { value: { config: structuredClone(config), slot_id: "slot-rm-a" } };
        }
        return undefined;
      },
    });
    registerCleanup(async () => {
      await act(async () => {
        await flushAllEntityWriters().catch(() => {});
      });
    });

    await chooseVisibility(workspace, "hidden");
    const { view: editor } = await openTargetPrompt("node-d", views);
    await selectCanvasMention(editor, "甲", "node-a");
    await waitFor(() => Boolean(edgeElement("node-a->node-d")), "reduced motion reveal mounted");
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created");
    await clock.advance(1199);
    expect(edgeElement("node-a->node-d")).not.toBeNull();
    expect(edgeClasses("node-a->node-d")).not.toContain("is-recently-created-fading");
    await clock.advance(1);
    expect(renderedEdgeIDs()).toEqual([]);
  });

  test("all and focused modes show newly linked edges immediately as interactive edges without reveal feedback", async () => {
    for (const mode of ["all", "focused"] as const) {
      const views = captureViews();
      const nodes = readyMentionNodes();
      let config = makeTargetConfig();
      const { view: workspace } = await mountFeedbackWorkspace({
        nodes,
        config,
        handleOverride: (method, args, state) => {
          if (method === "Nodes.GetNodeConfig" && String(args[0]) === "node-d") {
            return { value: structuredClone(config) };
          }
          if (method === "Nodes.AddPickerNodeReference") {
            const sourceID = String(args[0]);
            const targetID = String(args[1]);
            const nextNodes = structuredClone(state.getNodes());
            const target = nextNodes.find((entry) => entry.node.id === targetID)!;
            target.node.node_references = [
              ...(target.node.node_references ?? []),
              { source_node_id: sourceID, source_type: "image", current_asset_id: "asset-a" },
            ];
            state.setNodes(nextNodes);
            config = {
              ...config,
              revision: config.revision + 1,
              expected_revision: config.revision + 1,
              references: [
                {
                  id: `slot-${mode}-a`,
                  kind: "node_reference",
                  source_node_id: sourceID,
                  asset_id: "asset-a",
                  role: "reference",
                },
              ],
            };
            return { value: { config: structuredClone(config), slot_id: `slot-${mode}-a` } };
          }
          return undefined;
        },
      });
      await chooseVisibility(workspace, mode);
      const { view: editor, promptDOM } = await openTargetPrompt("node-d", views);
      const viewportBefore = readViewportDataset();

      await selectCanvasMention(editor, "甲", "node-a");
      await waitFor(() => Boolean(edgeElement("node-a->node-d")), `${mode} edge visible`);
      expect(edgeClasses("node-a->node-d")).not.toContain("is-connection-feedback");
      expect(edgeClasses("node-a->node-d")).not.toContain("is-recently-created");
      expect(workspace.queryTestID("node-configuration-dock")?.dataset.nodeId).toBe("node-d");
      expect(promptDOM.contains(document.activeElement)).toBe(true);
      expect(readViewportDataset()).toEqual(viewportBefore);

      await act(async () => {
        await flushAllEntityWriters().catch(() => {});
      });
      await workspace.unmount();
    }
  });

  test("hidden mode stays silent for concurrent node_already_referenced reuse, background refresh, and reference picker adds", async () => {
    const views = captureViews();
    const nodes = readyMentionNodes();
    let config = makeTargetConfig();
    let eventRev = 10;
    const { view: workspace, backend, setNodes } = await mountFeedbackWorkspace({
      nodes,
      config,
      handleOverride: (method, args, state) => {
        if (method === "Nodes.GetNodeConfig" && String(args[0]) === "node-d") {
          return { value: structuredClone(config) };
        }
        if (method === "Nodes.AddPickerNodeReference") {
          const sourceID = String(args[0]);
          const targetID = String(args[1]);
          if (sourceID === "node-a") {
            const nextNodes = structuredClone(state.getNodes());
            const target = nextNodes.find((entry) => entry.node.id === targetID)!;
            target.node.node_references = [
              ...(target.node.node_references ?? []),
              { source_node_id: "node-a", source_type: "image", current_asset_id: "asset-a" },
            ];
            state.setNodes(nextNodes);
            config = {
              ...config,
              revision: config.revision + 1,
              expected_revision: config.revision + 1,
              references: [
                ...config.references,
                {
                  id: "slot-race-a",
                  kind: "node_reference",
                  source_node_id: "node-a",
                  asset_id: "asset-a",
                  role: "reference",
                },
              ],
            };
            throw new Error('kurobako_err:{"code":"node_already_referenced"}');
          }
          const nextNodes = structuredClone(state.getNodes());
          const target = nextNodes.find((entry) => entry.node.id === targetID)!;
          target.node.node_references = [
            ...(target.node.node_references ?? []),
            { source_node_id: sourceID, source_type: "image", current_asset_id: "asset-b" },
          ];
          state.setNodes(nextNodes);
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            references: [
              ...config.references,
              {
                id: "slot-picker-b",
                kind: "node_reference",
                source_node_id: sourceID,
                asset_id: "asset-b",
                role: "reference",
              },
            ],
          };
          queueMicrotask(() => {
            backend.emit("resourceChanged", {
              resource: "node",
              id: targetID,
              kind: "updated",
              revision: ++eventRev,
            });
          });
          return { value: { config: structuredClone(config), slot_id: "slot-picker-b" } };
        }
        return undefined;
      },
    });
    const nodeB = nodes.find((entry) => entry.node.id === "node-b")!;
    nodeB.node.current_asset_id = "asset-b";
    nodeB.node.media = makeMediaPreview({ name: "乙", mime_type: "image/png" });
    setNodes(nodes);
    registerCleanup(async () => {
      await act(async () => {
        await flushAllEntityWriters().catch(() => {});
      });
    });

    await chooseVisibility(workspace, "hidden");
    const { view: editor } = await openTargetPrompt("node-d", views);
    await selectCanvasMention(editor, "甲", "node-a");
    await waitFor(
      () => workspace.queryTestID("prompt-ref-pill")?.dataset.slotId === "slot-race-a",
      "concurrent reuse inserted existing slot pill",
    );
    await flushMicrotasks(4);
    expect(renderedEdgeIDs()).toEqual([]);

    // 后台刷新带来新边也不触发回显
    const updated = structuredClone(nodes);
    updated.find((entry) => entry.node.id === "node-d")!.node.node_references = [
      { source_node_id: "node-c", source_type: "image", current_asset_id: "" },
      { source_node_id: "node-a", source_type: "image", current_asset_id: "asset-a" },
    ];
    setNodes(updated);
    backend.emit("resourceChanged", {
      resource: "node",
      id: "node-d",
      kind: "updated",
      revision: ++eventRev,
    });
    await waitFor(
      () => canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-d"),
      "background sync added edge",
    );
    await flushMicrotasks(4);
    expect(renderedEdgeIDs()).toEqual([]);

    // 居中模态参考选择器新增引用在隐藏模式下仍保持静默
    await click(workspace.byTestID("reference-slot-add"));
    await waitFor(() => Boolean(workspace.queryTestID("reference-picker-dialog")), "picker open");
    const choice = document.querySelector<HTMLButtonElement>(
      '[data-testid="reference-picker-dialog"] [data-node-id="node-b"]',
    )!;
    await click(choice);
    await waitFor(
      () => canvasStore.getState().edges.some((edge) => edge.id === "node-b->node-d"),
      "picker edge synced",
    );
    await waitFor(() => !workspace.queryTestID("reference-picker-dialog"), "picker closed");
    await flushMicrotasks(4);
    expect(renderedEdgeIDs()).toEqual([]);
  });

  test("project Ctrl+Z and Ctrl+Shift+Z round-trip @ link and prompt edit symmetrically across canvas and panel", async () => {
    const views = captureViews();
    const nodes = readyMentionNodes();
    let config = makeTargetConfig({
      prompt: [{ type: "text", text: "基线" }],
    });
    interface StackEntry {
      kind: "add_reference" | "edit_config";
      undo: () => UndoResult;
      redo: () => UndoResult;
    }
    const undoStack: StackEntry[] = [];
    const redoStack: StackEntry[] = [];
    const stackState = () => ({
      project_id: feedbackProject.id,
      can_undo: undoStack.length > 0,
      depth: undoStack.length,
      next_kind: undoStack.at(-1)?.kind,
      can_redo: redoStack.length > 0,
      redo_depth: redoStack.length,
      next_redo_kind: redoStack.at(-1)?.kind,
    });
    const setEdge = (
      state: { getNodes: () => CanvasNode[]; setNodes: (next: CanvasNode[]) => void },
      sourceID: string,
      targetID: string,
      present: boolean,
    ) => {
      const next = structuredClone(state.getNodes());
      const target = next.find((entry) => entry.node.id === targetID)!;
      const refs = (target.node.node_references ?? []).filter(
        (slot) => slot.source_node_id !== sourceID,
      );
      if (present) {
        refs.push({ source_node_id: sourceID, source_type: "image", current_asset_id: "asset-a" });
      }
      target.node.node_references = refs;
      state.setNodes(next);
    };

    let backendState!: { getNodes: () => CanvasNode[]; setNodes: (next: CanvasNode[]) => void };
    const { view: workspace, backend } = await mountFeedbackWorkspace({
      nodes,
      config,
      handleOverride: (method, args, state) => {
        backendState = state;
        if (method === "Nodes.GetNode") {
          const found = state.getNodes().find((entry) => entry.node.id === String(args[0]))?.node;
          return { value: structuredClone(found ?? makeNode({ id: String(args[0]) })) };
        }
        if (method === "Nodes.GetNodeConfig" && String(args[0]) === "node-d") {
          return { value: structuredClone(config) };
        }
        if (method === "Nodes.AddPickerNodeReference") {
          const sourceID = String(args[0]);
          const targetID = String(args[1]);
          const slotID = "slot-roundtrip-a";
          const addedSlot: ReferenceSlot = {
            id: slotID,
            kind: "node_reference",
            source_node_id: sourceID,
            asset_id: "asset-a",
            role: "reference",
          };
          setEdge(backendState, sourceID, targetID, true);
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            references: [...config.references, addedSlot],
          };
          redoStack.length = 0;
          undoStack.push({
            kind: "add_reference",
            undo: () => {
              setEdge(backendState, sourceID, targetID, false);
              config = {
                ...config,
                revision: config.revision + 1,
                expected_revision: config.revision + 1,
                references: config.references.filter((slot) => slot.id !== slotID),
              };
              backend.emit("resourceChanged", {
                resource: "node",
                id: targetID,
                kind: "updated",
                revision: config.revision,
              });
              return {
                applied: true,
                kind: "add_reference",
                target_node_id: targetID,
                opens_config: false,
                state: stackState(),
              };
            },
            redo: () => {
              setEdge(backendState, sourceID, targetID, true);
              config = {
                ...config,
                revision: config.revision + 1,
                expected_revision: config.revision + 1,
                references: [...config.references, { ...addedSlot }],
              };
              backend.emit("resourceChanged", {
                resource: "node",
                id: targetID,
                kind: "updated",
                revision: config.revision,
              });
              return {
                applied: true,
                kind: "add_reference",
                target_node_id: targetID,
                opens_config: false,
                state: stackState(),
              };
            },
          });
          return { value: { config: structuredClone(config), slot_id: slotID } };
        }
        if (method === "Nodes.CommitPromptEdit") {
          const targetID = String(args[0]);
          const beforePrompt = structuredClone(args[2] as PromptToken[]);
          const afterPrompt = structuredClone(args[3] as PromptToken[]);
          const expectedSources = new Map(
            cloneSlots(config.references).map((slot) => [slot.id, slot.source_node_id]),
          );
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: afterPrompt,
          };
          if (JSON.stringify(beforePrompt) !== JSON.stringify(afterPrompt)) {
            redoStack.length = 0;
            undoStack.push({
              kind: "edit_config",
              undo: () => {
                config = {
                  ...config,
                  revision: config.revision + 1,
                  expected_revision: config.revision + 1,
                  prompt: structuredClone(beforePrompt),
                };
                backend.emit("resourceChanged", {
                  resource: "node",
                  id: targetID,
                  kind: "updated",
                  revision: config.revision,
                });
                return {
                  applied: true,
                  kind: "edit_config",
                  target_node_id: targetID,
                  opens_config: true,
                  state: stackState(),
                };
              },
              redo: () => {
                for (const token of afterPrompt) {
                  if (token.type !== "ref" || !token.slot_id) continue;
                  const match = config.references.find((slot) => slot.id === token.slot_id);
                  if (!match || match.source_node_id !== expectedSources.get(token.slot_id)) {
                    throw new Error("prompt ref slot source mismatch on redo");
                  }
                }
                config = {
                  ...config,
                  revision: config.revision + 1,
                  expected_revision: config.revision + 1,
                  prompt: structuredClone(afterPrompt),
                };
                backend.emit("resourceChanged", {
                  resource: "node",
                  id: targetID,
                  kind: "updated",
                  revision: config.revision,
                });
                return {
                  applied: true,
                  kind: "edit_config",
                  target_node_id: targetID,
                  opens_config: true,
                  state: stackState(),
                };
              },
            });
          }
          return { value: structuredClone(config) };
        }
        if (method === "Undo.Undo") {
          const entry = undoStack.pop();
          if (!entry) return { value: { applied: false, state: stackState() } };
          redoStack.push(entry);
          return { value: entry.undo() };
        }
        if (method === "Undo.Redo") {
          const entry = redoStack.pop();
          if (!entry) return { value: { applied: false, state: stackState() } };
          undoStack.push(entry);
          return { value: entry.redo() };
        }
        return undefined;
      },
    });
    registerCleanup(async () => {
      await act(async () => {
        await flushAllEntityWriters().catch(() => {});
      });
    });

    await chooseVisibility(workspace, "all");
    const { view: editor, promptDOM } = await openTargetPrompt("node-d", views);
    await waitFor(() => editor.state.doc.textContent === "基线", "baseline prompt loaded");
    await act(async () => {
      editor.dispatch(editor.state.tr.insertText(" ", editor.state.doc.content.size - 1));
    });
    await selectCanvasMention(editor, "甲", "node-a");
    await waitFor(
      () => workspace.queryTestID("prompt-ref-pill")?.dataset.slotId === "slot-roundtrip-a",
      "roundtrip pill inserted",
    );
    await waitFor(() => Boolean(edgeElement("node-a->node-d")), "roundtrip edge created");

    const dock = workspace.byTestID("node-configuration-dock");
    await act(async () => {
      promptDOM.dispatchEvent(new FocusEvent("blur"));
      dock.focus();
      await flushAllEntityWriters();
      await flushMicrotasks(4);
    });
    expect(undoStack.map((entry) => entry.kind)).toEqual(["add_reference", "edit_config"]);

    // 项目级 Ctrl+Z 第 1 步：撤回提示词编辑，保留画布连线与槽位
    await pressKey(dock, "z", { ctrlKey: true });
    await waitFor(
      () => promptTokensPlainText(config.prompt) === "基线",
      "first undo restores baseline prompt",
    );
    await waitFor(() => !workspace.queryTestID("prompt-ref-pill"), "pill removed after first undo");
    expect(edgeElement("node-a->node-d")).not.toBeNull();
    expect(config.references.some((slot) => slot.id === "slot-roundtrip-a")).toBe(true);

    // 项目级 Ctrl+Z 第 2 步：断开画布连线并移除槽位
    await pressKey(dock, "z", { ctrlKey: true });
    await waitFor(() => edgeElement("node-a->node-d") === null, "second undo removes edge");
    expect(config.references.some((slot) => slot.id === "slot-roundtrip-a")).toBe(false);

    // 项目级 Ctrl+Shift+Z 第 1 步：按原槽位 ID 恢复连线
    await pressKey(dock, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(() => Boolean(edgeElement("node-a->node-d")), "first redo restores edge");
    expect(config.references.some((slot) => slot.id === "slot-roundtrip-a")).toBe(true);
    expect(workspace.queryTestID("prompt-ref-pill")).toBeNull();

    // 项目级 Ctrl+Shift+Z 第 2 步：恢复含有效引用胶囊的提示词
    await pressKey(dock, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(
      () =>
        workspace.queryTestID("prompt-ref-pill")?.dataset.slotId === "slot-roundtrip-a" &&
        workspace.queryTestID("prompt-ref-pill")?.dataset.valid === "true",
      "second redo restores valid pill",
    );
    expect(cardElement("node-d")).not.toBeNull();
  });
});
