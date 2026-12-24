import { describe, expect, test } from "bun:test";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { makeConfig, makeEvaluatedConfig, makeInputMode, makeNode } from "./helpers/factories";
import { render, waitFor } from "./helpers/dom";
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

function makeDockAnchor(nodeID: string, type: "image" | "video" | "audio" | "text") {
  return {
    nodeID,
    type,
    x: 100,
    y: 100,
    width: 240,
    height: 160,
    right: 340,
    bottom: 260,
    centerX: 220,
    centerY: 180,
  };
}

describe("configuration candidate count selector", () => {
  test("renders ×1..×4 on image, video, and audio nodes, persists changes via updateNodeConfig, and omits it on text nodes", async () => {
    const patchesByNode: Array<{ nodeID: string; patch: unknown }> = [];
    const modesByType: Record<"image" | "video" | "audio" | "text", string> = {
      image: "text-to-image",
      video: "text-to-video",
      audio: "text-to-audio",
      text: "script",
    };
    const configs = new Map<string, ReturnType<typeof makeConfig>>();
    for (const kind of ["image", "video", "audio"] as const) {
      const mode = modesByType[kind];
      configs.set(
        `${kind}-node`,
        makeConfig({
          provider_id: `prov-${kind}`,
          provider_name: "MiniMax",
          model_id: `model-${kind}`,
          input_mode: mode,
          candidate_count: 1,
          evaluated: makeEvaluatedConfig({
            provider_name: "MiniMax",
            model_display_name: `model-${kind}`,
            active_mode: mode,
            modes: [makeInputMode({ id: mode })],
          }),
        }),
      );
    }
    installMockMygo(async (method, ...args) => {
      switch (method) {
        case "Nodes.GetNode": {
          const id = String(args[0]);
          const kind = id.replace("-node", "") as "image" | "video" | "audio" | "text";
          return makeNode({ id, type: kind });
        }
        case "Nodes.GetNodeConfig": {
          const id = String(args[0]);
          return configs.get(id) ?? makeConfig({ input_mode: modesByType.text });
        }
        case "Nodes.UpdateNodeConfig": {
          const id = String(args[0]);
          const patch = args[1] as { candidate_count?: number };
          patchesByNode.push({ nodeID: id, patch });
          const currentConfig = configs.get(id)!;
          const next = makeConfig({
            ...currentConfig,
            revision: currentConfig.revision + 1,
            expected_revision: currentConfig.revision + 1,
            candidate_count: patch.candidate_count ?? currentConfig.candidate_count,
          });
          configs.set(id, next);
          return next;
        }
        case "Generation.ListModels":
        case "Generation.ListProviders":
          return [];
        default:
          return null;
      }
    });

    const targetCounts = { image: 3, video: 2, audio: 4 } as const;
    for (const kind of ["image", "video", "audio"] as const) {
      const nodeID = `${kind}-node`;
      const targetCount = targetCounts[kind];
      const view = await render(
        <SettingsModalProvider>
          <NodeConfiguration
            nodeID={nodeID}
            projectID="project"
            anchor={makeDockAnchor(nodeID, kind)}
            suspended={false}
            failureTask={null}
            enqueue={(work) => work()}
            close={() => {}}
            closeCanvasLayer={() => {}}
          />
        </SettingsModalProvider>,
      );
      await waitFor(
        () => Boolean(view.queryTestID("configuration-candidate-count")),
        `${kind} candidate count control rendered`,
      );
      expect(view.byTestID("configuration-candidate-count").textContent?.trim()).toBe("×1");
      await act(async () => {
        view.byTestID("configuration-candidate-count").click();
        await Promise.resolve();
      });
      await waitFor(
        () => Boolean(view.queryTestID(`configuration-candidate-count-${targetCount}`)),
        `${kind} candidate count menu opened`,
      );
      await act(async () => {
        view.byTestID(`configuration-candidate-count-${targetCount}`).click();
        await Promise.resolve();
      });
      await waitFor(
        () => view.byTestID("configuration-candidate-count").textContent?.trim() === `×${targetCount}`,
        `${kind} candidate count updated to ${targetCount}`,
      );
      await view.unmount();
    }
    expect(patchesByNode).toEqual([
      { nodeID: "image-node", patch: { candidate_count: 3 } },
      { nodeID: "video-node", patch: { candidate_count: 2 } },
      { nodeID: "audio-node", patch: { candidate_count: 4 } },
    ]);

    const textView = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="text-node"
          projectID="project"
          anchor={makeDockAnchor("text-node", "text")}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>,
    );
    await waitFor(
      () => Boolean(textView.queryTestID("configuration-footer")),
      "text footer rendered",
    );
    expect(textView.queryTestID("configuration-candidate-count")).toBeNull();
    await textView.unmount();
  });
});
