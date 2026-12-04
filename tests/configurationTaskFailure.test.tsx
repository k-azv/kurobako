import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import type { NodeDraft, TaskSummary } from "@/mygo";

beforeAll(() => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function draft(): NodeDraft {
  return {
    revision: 1,
    expected_revision: 1,
    provider_id: "provider",
    provider_name: "服务商",
    provider_available: true,
    model_id: "model",
    model_available: true,
    input_mode: "generate",
    prompt: "失败后重试",
    params: {},
    param_stash: {},
    references: [],
    errors: [],
    warnings: [],
  };
}

test("configuration failure guidance waits for the explicit generate button", async () => {
  const calls: string[] = [];
  const initial = draft();
  const controller = new NodeDraftController("node-failed-task", {
    load: async () => initial,
    save: async (_nodeID, request) => request,
    refreshView: async (_nodeID, value) => value,
    deleteAsset: async () => {},
    onChange: () => {},
    isLive: () => true,
  });
  controller.initialize(initial);

  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = {
    call: async (method: string, ...args: unknown[]) => {
      switch (method) {
        case "Nodes.GetNode":
          return { id: controller.nodeID, type: "video", node_references: [] };
        case "Nodes.GetNodeDraft":
          return initial;
        case "Generation.ListModels":
          return [];
        case "Nodes.ValidateNodeDraft": {
          const request = args[1] as { draft: NodeDraft };
          calls.push(`validate:${request.draft.revision}:${request.draft.prompt}`);
          return { valid: true, errors: [], warnings: [] };
        }
        case "Nodes.SubmitNodeTask":
          calls.push("submit");
          return {};
        default:
          throw new Error(`Unexpected call: ${method}`);
      }
    },
    on: () => () => {},
  };

  const failureTask: TaskSummary = {
    id: "failed-task",
    project_id: "project",
    node_id: controller.nodeID,
    node_kind: "video",
    provider_id: "provider",
    model_id: "model",
    status: "failed",
    remote_task_id: "remote",
    supports_cancel: false,
    progress: 0,
    error_message: "参考图数量超出上限",
    output_asset_id: "",
    created_at: 1,
    updated_at: 1,
    finished_at: 2,
  };

  const { createRoot } = await import("react-dom/client");
  const { NodeConfiguration } = await import("@/features/configuration/NodeConfiguration");
  const { ProviderManagerProvider } = await import("@/features/providers/ProviderManagerContext");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const settle = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  };
  try {
    await act(async () =>
      root.render(
        <ProviderManagerProvider>
          <NodeConfiguration
            nodeID={controller.nodeID}
            projectID="project"
            anchor={{
              nodeID: controller.nodeID,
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
            controller={controller}
            suspended={false}
            failureTask={failureTask}
            enqueue={(work) => work()}
            close={() => {}}
            closeCanvasLayer={() => {}}
          />
        </ProviderManagerProvider>,
      ),
    );
    await settle();
    expect(container.querySelector('[data-testid="task-failure-guidance-failed-task"]')?.textContent)
      .toContain("检查提示词、输入模式与参考素材配额后重新提交");
    expect(
      container.querySelector('[data-testid="task-failure-resubmit-failed-task"]'),
    ).toBeNull();
    expect(calls).toEqual([]);

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".configuration-generate")!.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(calls).toEqual(["validate:1:失败后重试", "submit"]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    controller.dispose();
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  }
});
