import { describe, expect, test } from "bun:test";
import { TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import type { HighlightedReferenceEdge } from "@/components/shared/workspaceContracts";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resetConfigurationCaches } from "@/features/configuration/ConfigurationControls";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import type { InputMode, ModelCapabilities, NodeConfigPatch, NodeConfig } from "@/mygo";
import { render, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeConfig,
  makeMediaPreview,
  makeNode,
  nodeReferenceSlot,
} from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 25)));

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

const anchorFor = (nodeID: string) => ({
  nodeID,
  type: "video" as const,
  x: 100,
  y: 100,
  width: 240,
  height: 160,
  right: 340,
  bottom: 260,
  centerX: 220,
  centerY: 180,
});

function videoModelWithModes(): ModelCapabilities {
  const firstLast: InputMode = {
    id: "first-last-frame",
    roles: {
      first_frame: ["image"],
      last_frame: ["image"],
      reference: ["text"],
    },
    role_meta: {
      first_frame: { fixed: true },
      last_frame: { fixed: true },
      reference: { fixed: false },
    },
    role_rules: {
      first_frame: { kinds: ["image"], min: 1, max: 1, exclusive_with: [] },
      last_frame: { kinds: ["image"], min: 0, max: 1, exclusive_with: [] },
    },
    limits: { image: 2 },
    max_total_media: 2,
    parameter_overrides: {},
  };
  const omni: InputMode = {
    id: "omni-reference",
    roles: {
      reference: ["image", "video", "audio", "text"],
    },
    role_meta: {
      reference: { fixed: false },
    },
    role_rules: {},
    limits: { image: 9, video: 3, audio: 3 },
    max_total_media: 12,
    parameter_overrides: {},
  };
  const textOnly: InputMode = {
    id: "text-to-video",
    roles: {
      reference: ["text"],
    },
    role_meta: {
      reference: { fixed: false },
    },
    role_rules: {},
    limits: {},
    max_total_media: 0,
    parameter_overrides: {},
  };
  return {
    provider_id: "provider",
    provider_name: "服务商",
    preset_id: "minimax",
    protocol: "minimax_video_v2",
    id: "model",
    label: "视频模型",
    node_kind: "video",
    supports_cancel: false,
    modes: [firstLast, omni, textOnly],
    parameters: [],
    constraints: [],
  };
}

function installMygoMock(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  resetConfigurationCaches();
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
    await act(async () => flushAllEntityWriters());
    await settle();
    resetConfigurationCaches();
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

describe("NodeConfiguration prompt mention UX and sync", () => {
  test("cross-highlights slot, text capsule, and incoming canvas edge; live rename causes zero dirty write; slot removal and mode incompatibility block submit", async () => {
    const views = captureViews();
    const model = videoModelWithModes();
    const edgeHighlights: Array<HighlightedReferenceEdge | null> = [];
    const updates: NodeConfigPatch[] = [];

    let heroName = "主角正脸";
    let textBody = "冷雨霓虹街道";
    let config: NodeConfig = makeConfig({
      input_mode: "first-last-frame",
      prompt: [
        { type: "text", text: "让" },
        { type: "ref", slot_id: "slot-first", fallback_label: "主角正脸" },
        { type: "text", text: "按" },
        { type: "ref", slot_id: "slot-text", fallback_label: "脚本" },
        { type: "text", text: "移动" },
      ],
      references: [
        {
          ...nodeReferenceSlot(
            "source-hero",
            "asset-hero",
            "first_frame",
            makeMediaPreview({ media_url: "/hero.png", mime_type: "image/png", name: "hero.png" }),
          ),
          id: "slot-first",
        },
        {
          ...independentReferenceSlot(
            "asset-last",
            "last_frame",
            makeMediaPreview({ media_url: "/last.png", mime_type: "image/png", name: "尾帧图.png" }),
          ),
          id: "slot-last",
        },
        {
          ...nodeReferenceSlot("source-text", "asset-text", "reference"),
          id: "slot-text",
        },
      ],
    });

    const bus = installMygoMock(async (method, ...args) => {
      if (method === "Generation.ListModels") return [model];
      if (method === "Nodes.GetNode") {
        const id = String(args[0]);
        if (id === "source-hero") {
          return makeNode({
            id,
            type: "image",
            name: heroName,
            current_asset_id: "asset-hero",
          });
        }
        if (id === "source-text") {
          return makeNode({
            id,
            type: "text",
            name: "脚本",
            current_asset_id: "asset-text",
            text_body: textBody,
          });
        }
        return makeNode({
          id,
          type: "video",
          node_references: [
            { source_node_id: "source-hero", source_type: "image", current_asset_id: "asset-hero" },
            { source_node_id: "source-text", source_type: "text", current_asset_id: "asset-text" },
          ],
        });
      }
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        updates.push(patch);
        const nextMode = patch.input_mode ?? config.input_mode;
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          input_mode: nextMode,
          ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
          ...(patch.references !== undefined ? { references: patch.references } : {}),
          prompt_slot_issues:
            nextMode === "text-to-video"
              ? {
                  "slot-first": {
                    severity: "error",
                    code: "prompt_ref_invalid",
                    field: "prompt",
                    params: { reason: "unavailable_in_mode" },
                  },
                }
              : undefined,
        };
        return structuredClone(config);
      }
      return [];
    });

    const view = await render(
      <TooltipProvider>
        <ProviderManagerProvider>
          <NodeConfiguration
            nodeID="node-video"
            projectID="project"
            anchor={anchorFor("node-video")}
            suspended={false}
            failureTask={null}
            enqueue={(work) => work()}
            close={() => {}}
            closeCanvasLayer={() => {}}
            onHighlightReferenceEdge={(edge) => edgeHighlights.push(edge)}
          />
        </ProviderManagerProvider>
      </TooltipProvider>,
    );

    await waitFor(
      () => view.container.querySelectorAll('[data-testid="prompt-ref-pill"]').length === 2,
      "2 inline ref pills rendered",
    );
    expect(views.size).toBe(1);

    // 1. Focus first-frame pill -> highlights slot-1 AND incoming canvas edge
    const heroPill = view.container.querySelector<HTMLElement>(
      '[data-testid="prompt-ref-pill"][data-slot-id="slot-first"]',
    )!;
    const textPill = view.container.querySelector<HTMLElement>(
      '[data-testid="prompt-ref-pill"][data-slot-id="slot-text"]',
    )!;

    await act(async () => {
      heroPill.focus();
    });
    await waitFor(
      () => view.byTestID("reference-slot-1").dataset.refHighlighted === "true",
      "media slot highlighted",
    );
    expect(edgeHighlights.at(-1)).toEqual({
      sourceNodeID: "source-hero",
      targetNodeID: "node-video",
    });

    // Focus text pill -> highlights text capsule AND incoming canvas edge
    await act(async () => {
      textPill.focus();
    });
    await waitFor(
      () =>
        view.container.querySelector<HTMLElement>('.configuration-text-pill[data-slot-id="slot-text"]')
          ?.dataset.refHighlighted === "true",
      "text capsule highlighted",
    );
    expect(edgeHighlights.at(-1)).toEqual({
      sourceNodeID: "source-text",
      targetNodeID: "node-video",
    });

    // 2. Rename source node -> pill updates live with ZERO dirty writes
    heroName = "主角新名";
    await act(async () => {
      bus.emit("resourceChanged", { resource: "node", kind: "updated", id: "source-hero" });
    });
    await waitFor(
      () =>
        view.container
          .querySelector<HTMLElement>('[data-testid="prompt-ref-pill"][data-slot-id="slot-first"]')
          ?.textContent?.includes("主角新名") ?? false,
      "inline pill synced renamed source",
    );
    expect(updates).toHaveLength(0);
    expect(view.byTestID("node-configuration-dock").dataset.configDirty).toBe("false");

    // 3. Switch to text-to-video mode -> media ref pill turns red invalid & submit blocked
    const textOnlyTab = Array.from(
      view.byTestID("configuration-mode-tabs").querySelectorAll("button"),
    ).find((button) => button.textContent === "文生视频")!;
    await act(async () => {
      textOnlyTab.click();
    });
    await waitFor(
      () =>
        view.container.querySelector<HTMLElement>(
          '[data-testid="prompt-ref-pill"][data-slot-id="slot-first"]',
        )?.dataset.valid === "false",
      "incompatible media pill turned invalid",
    );
    const generateBtn = view.byTestID<HTMLButtonElement>("configuration-generate");
    expect(generateBtn.disabled).toBe(true);
    expect(generateBtn.dataset.generateState).toBe("invalid");
    expect(view.byTestID("configuration-feedback").textContent).toContain("当前输入模式下不可用");

    // 4. Switch back to first-last-frame -> pill revives valid; then make text source empty -> red invalid & blocked
    const firstLastTab = Array.from(
      view.byTestID("configuration-mode-tabs").querySelectorAll("button"),
    ).find((button) => button.textContent === "首尾帧图生视频")!;
    await act(async () => {
      firstLastTab.click();
    });
    await waitFor(
      () =>
        view.container.querySelector<HTMLElement>(
          '[data-testid="prompt-ref-pill"][data-slot-id="slot-first"]',
        )?.dataset.valid === "true",
      "pill valid again after mode switch back",
    );

    textBody = "   ";
    await act(async () => {
      bus.emit("resourceChanged", { resource: "node", kind: "updated", id: "source-text" });
    });
    await waitFor(
      () =>
        view.container.querySelector<HTMLElement>(
          '[data-testid="prompt-ref-pill"][data-slot-id="slot-text"]',
        )?.dataset.valid === "false",
      "empty text source turns pill invalid",
    );
    expect(view.byTestID<HTMLButtonElement>("configuration-generate").disabled).toBe(true);
    expect(view.byTestID("configuration-feedback").textContent).toContain("参考内容为空");

    // 5. Remove hero slot from references -> hero pill stays in red invalid state with last valid name snapshot ("主角新名")
    config = {
      ...config,
      revision: config.revision + 1,
      expected_revision: config.revision + 1,
      references: config.references.filter((slot) => slot.id !== "slot-first"),
    };
    await act(async () => {
      bus.emit("resourceChanged", { resource: "node", kind: "updated", id: "node-video" });
    });
    await waitFor(
      () =>
        view.container.querySelector<HTMLElement>(
          '[data-testid="prompt-ref-pill"][data-slot-id="slot-first"]',
        )?.dataset.valid === "false",
      "removed slot pill turned invalid",
    );
    expect(
      view.container.querySelector<HTMLElement>(
        '[data-testid="prompt-ref-pill"][data-slot-id="slot-first"]',
      )?.textContent,
    ).toContain("主角新名");
  });

  test("drag-reordering keeps named pills literal while unnamed fallback ordinals recompute, and flushes pending mention before external action", async () => {
    const views = captureViews();
    const model = videoModelWithModes();
    let flushFn: (() => void) | null = null;
    const savedPrompts: Array<NodeConfigPatch["prompt"]> = [];

    let config: NodeConfig = makeConfig({
      input_mode: "omni-reference",
      prompt: [
        { type: "ref", slot_id: "slot-unnamed-1", fallback_label: "图片 1" },
        { type: "text", text: " 和 " },
        { type: "ref", slot_id: "slot-named", fallback_label: "古风建筑" },
      ],
      references: [
        {
          ...independentReferenceSlot(
            "asset-clip-1",
            "reference",
            makeMediaPreview({
              media_url: "/c1.png",
              mime_type: "image/png",
              name: "kurobako-clipboard-1.png",
            }),
          ),
          id: "slot-unnamed-1",
        },
        {
          ...independentReferenceSlot(
            "asset-clip-2",
            "reference",
            makeMediaPreview({
              media_url: "/c2.png",
              mime_type: "image/png",
              name: "kurobako-clipboard-2.png",
            }),
          ),
          id: "slot-unnamed-2",
        },
        {
          ...independentReferenceSlot(
            "asset-named",
            "reference",
            makeMediaPreview({
              media_url: "/arch.png",
              mime_type: "image/png",
              name: "古风建筑.png",
            }),
          ),
          id: "slot-named",
        },
      ],
    });

    const bus = installMygoMock(async (method, ...args) => {
      if (method === "Generation.ListModels") return [model];
      if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        if (patch.prompt !== undefined) savedPrompts.push(patch.prompt);
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
        };
        return structuredClone(config);
      }
      return [];
    });

    const view = await render(
      <TooltipProvider>
        <ProviderManagerProvider>
          <NodeConfiguration
            nodeID="node-reorder"
            projectID="project"
            anchor={anchorFor("node-reorder")}
            suspended={false}
            failureTask={null}
            enqueue={(work) => work()}
            close={() => {}}
            closeCanvasLayer={() => {}}
            registerPromptEditorFlush={(fn) => {
              flushFn = fn;
            }}
          />
        </ProviderManagerProvider>
      </TooltipProvider>,
    );

    await waitFor(
      () => view.container.querySelectorAll('[data-testid="prompt-ref-pill"]').length === 2,
      "initial 2 pills rendered",
    );
    expect(
      view.container.querySelector('[data-testid="prompt-ref-pill"][data-slot-id="slot-unnamed-1"]')
        ?.textContent,
    ).toContain("图片 1");
    expect(
      view.container.querySelector('[data-testid="prompt-ref-pill"][data-slot-id="slot-named"]')
        ?.textContent,
    ).toContain("古风建筑");

    // Reorder slots: move slot-unnamed-2 before slot-unnamed-1, move slot-named to front
    config = {
      ...config,
      revision: config.revision + 1,
      expected_revision: config.revision + 1,
      references: [config.references[2]!, config.references[1]!, config.references[0]!],
    };
    await act(async () => {
      bus.emit("resourceChanged", { resource: "node", kind: "updated", id: "node-reorder" });
    });
    await waitFor(
      () =>
        view.container
          .querySelector('[data-testid="prompt-ref-pill"][data-slot-id="slot-unnamed-1"]')
          ?.textContent?.includes("图片 2") ?? false,
      "unnamed fallback ordinal recomputed to 图片 2",
    );
    expect(
      view.container.querySelector('[data-testid="prompt-ref-pill"][data-slot-id="slot-named"]')
        ?.textContent,
    ).toContain("古风建筑");
    expect(savedPrompts).toHaveLength(0);

    // Open @ menu, insert slot-unnamed-2, then immediately trigger registerPromptEditorFlush (before 300ms debounce)
    const editorView = [...views][0]!;
    await act(async () => {
      const end = editorView.state.doc.content.size - 1;
      editorView.dispatch(
        editorView.state.tr
          .setSelection(TextSelection.create(editorView.state.doc, end))
          .insertText(" @"),
      );
    });
    await waitFor(
      () => document.querySelector('[data-testid="prompt-mention-menu"]') !== null,
      "mention menu opened before flush",
    );
    await act(async () => {
      // Pick first item via Enter, then open another @ and immediately flush
      editorView.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      () => view.container.querySelectorAll('[data-testid="prompt-ref-pill"]').length === 3,
      "3rd pill inserted via @ menu",
    );
    await act(async () => {
      editorView.dispatch(editorView.state.tr.insertText("@", editorView.state.doc.content.size - 1));
    });
    await waitFor(
      () => document.querySelector('[data-testid="prompt-mention-menu"]') !== null,
      "pending @ menu open",
    );

    await act(async () => {
      flushFn?.();
      await flushAllEntityWriters();
    });
    expect(document.querySelector('[data-testid="prompt-mention-menu"]')).toBeNull();
    expect(savedPrompts).toHaveLength(1);
    expect(savedPrompts[0]).toEqual([
      { type: "ref", slot_id: "slot-unnamed-1", fallback_label: "图片 1" },
      { type: "text", text: " 和 " },
      { type: "ref", slot_id: "slot-named", fallback_label: "古风建筑" },
      { type: "text", text: " " },
      { type: "ref", slot_id: "slot-named", fallback_label: "古风建筑" },
      { type: "text", text: "@" },
    ]);
  });
});
