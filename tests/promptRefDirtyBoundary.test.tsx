import { describe, expect, test } from "bun:test";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { resetConfigurationCaches } from "@/features/configuration/ConfigurationControls";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import { promptTokensPlainText } from "@/lib/promptTokens";
import type { NodeConfigPatch, NodeConfig } from "@/mygo";
import { render, waitFor } from "./helpers/dom";
import { makeConfig, makeNode, nodeReferenceSlot } from "./helpers/factories";
import { registerCleanup } from "./setup";

function captureEditorViews() {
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

describe("source rename keeps downstream prompt clean", () => {
  test("refreshing a renamed source never marks the prompt dirty or writes config", async () => {
    resetConfigurationCaches();
    const views = captureEditorViews();
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    let listener: ((change: { resource: string; kind: string; id?: string }) => void) | null = null;
    let sourceRenamed = false;
    let configFetches = 0;
    const updates: NodeConfigPatch[] = [];
    let config: NodeConfig = makeConfig({
      prompt: "镜头",
      references: [nodeReferenceSlot("source-node", "asset-text")],
    });

    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") {
          const id = String(args[0]);
          if (id === "source-node") {
            return makeNode({
              id,
              type: "text",
              name: sourceRenamed ? "来源新名" : "来源旧名",
              current_asset_id: "asset-text",
              text_body: "正文",
            });
          }
          return makeNode({
            id,
            type: "video",
            node_references: [
              { source_node_id: "source-node", source_type: "text", current_asset_id: "asset-text" },
            ],
          });
        }
        if (method === "Nodes.GetNodeConfig") {
          configFetches += 1;
          return structuredClone(config);
        }
        if (method === "Nodes.UpdateNodeConfig") {
          const patch = args[1] as NodeConfigPatch;
          updates.push(patch);
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: patch.prompt ?? config.prompt,
          };
          return structuredClone(config);
        }
        if (method === "Nodes.CommitPromptEdit") {
          const finalPrompt = args[3] as NodeConfig["prompt"];
          updates.push({ prompt: finalPrompt });
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: finalPrompt,
          };
          return structuredClone(config);
        }
        if (method === "Generation.ListModels") return [];
        return [];
      },
      on: (name: string, callback: typeof listener) => {
        if (name === "resourceChanged") listener = callback;
        return () => {};
      },
    };
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      resetConfigurationCaches();
    });

    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-downstream"
          projectID="project"
          anchor={{
            nodeID: "node-downstream",
            type: "video",
            x: 100,
            y: 100,
            width: 240,
            height: 160,
            right: 340,
            bottom: 260,
            centerX: 220,
            centerY: 180,
          }}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </ProviderManagerProvider>,
    );
    await waitFor(
      () => view.container.querySelector(".ProseMirror")?.textContent === "镜头",
      "initial prompt loaded",
    );

    const editorView = [...views][0]!;
    await act(async () => {
      editorView.dispatch(
        editorView.state.tr.insertText("推进", editorView.state.doc.content.size - 1),
      );
    });
    await act(async () => flushAllEntityWriters());
    await waitFor(() => updates.length === 1, "prompt saved");
    expect(promptTokensPlainText(config.prompt)).toBe("镜头推进");
    const fetchedBeforeRename = configFetches;
    expect(view.byTestID("node-configuration-dock").dataset.configDirty).toBe("false");

    sourceRenamed = true;
    await act(async () => listener?.({ resource: "node", kind: "updated", id: "source-node" }));
    await waitFor(() => configFetches > fetchedBeforeRename, "config refreshed after rename");
    await waitFor(
      () => view.container.querySelector(".ProseMirror")?.textContent === "镜头推进",
      "prompt preserved after rename",
    );
    expect(updates).toHaveLength(1);
    expect(view.byTestID("node-configuration-dock").dataset.configDirty).toBe("false");
    expect(promptTokensPlainText(config.prompt)).toBe("镜头推进");
  });
});
