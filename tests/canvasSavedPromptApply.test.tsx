import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasUndoHistory } from "@/features/canvas/canvasUndoHistory";
import { createCanvasAssetActions } from "@/features/canvas/canvasAssetActions";
import type { DraftApplicationReceipt } from "@/features/configuration/DraftApplyNotice";
import type { DraftOverwritePreview } from "@/features/configuration/draftOverwrite";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import type { NodeDraft, SavedPrompt } from "@/mygo";

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "mygo");
  await GlobalRegistrator.unregister();
});

describe("saved prompt draft application", () => {
  test("applies directly to the node returned by creation when the canvas projection has not caught up", async () => {
    const calls: unknown[][] = [];
    const initializedDrafts: NodeDraft[] = [];
    const controller = {
      flush: async () => {},
      effectiveDraft: () => undefined,
      initialize: (value: NodeDraft) => {
        initializedDrafts.push(value);
      },
      applyVersionConfig: async (
        execute: (expectedRevision: number) => Promise<{ draft: NodeDraft; notice: string }>,
        options?: { expectedRevision?: number },
      ) => {
        const result = await execute(7);
        return {
          ...result,
          appliedRevision: result.draft.revision,
          coupledTracked: Boolean(options?.expectedRevision === 7),
        };
      },
      tryUndoCoupledApply: async () => ({
        reverted: true,
        skippedDueToIndependentEdit: false,
      }),
      snapshot: {},
    };
    const draft = {
      ...draftValue(),
      revision: 7,
      expected_revision: 7,
      prompt: "",
    };
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push([method, ...args]);
          switch (method) {
            case "Projects.CreateCanvasNode":
              return { node: { id: "created-node" } };
            case "Nodes.GetNodeDraft":
              return structuredClone(draft);
            case "Generation.ListModels":
              return [model()];
            case "Generation.ResolveProviderModel":
              return model();
            case "Nodes.ApplySavedPrompt":
              return {
                ...draft,
                revision: 8,
                expected_revision: 8,
                prompt: "保存提示词",
              };
            default:
              throw new Error(`unexpected call ${method}`);
          }
        },
      },
    });
    const queue = new CanvasSerialQueue();
    const undoHistory = new CanvasUndoHistory({
      queue,
      formatError: (cause) => String(cause),
      onNotice: () => {},
    });
    let action: ReturnType<typeof createCanvasAssetActions>;
    action = createCanvasAssetActions({
      setMenu: () => {},
      run: (work) => work(),
      flow: {
        current: {
          screenToFlowPosition: ({ x: screenX, y: screenY }: { x: number; y: number }) => ({
            x: screenX,
            y: screenY,
          }),
        },
      } as Parameters<typeof createCanvasAssetActions>[0]["flow"],
      canvas: { current: null },
      records: { current: [] },
      projectID: "project",
      undoHistory,
      syncCoordinator: { reload: async () => {} },
      showNotice: () => {},
      isTaskLocked: () => false,
      setError: () => {},
      draftControllerFor: () => controller as unknown as NodeDraftController,
      draftControllers: {
        current: new Map([["created-node", controller as unknown as NodeDraftController]]),
      },
      confirmDraftOverwrite: async () => {
        throw new Error("新建节点的空草稿不应请求覆盖确认");
      },
      onDraftApplied: () => {},
    });

    await expect(action.applyLibraryPrompt(prompt(), undefined)).resolves.toBe("applied");

    expect(calls.filter(([method]) => method === "Projects.CreateCanvasNode")).toHaveLength(1);
    expect(calls.filter(([method]) => method === "Nodes.GetNodeDraft")).toEqual([
      ["Nodes.GetNodeDraft", "created-node"],
      ["Nodes.GetNodeDraft", "created-node"],
    ]);
    expect(calls.filter(([method]) => method === "Nodes.ApplySavedPrompt")).toEqual([
      ["Nodes.ApplySavedPrompt", "created-node", 7, "prompt"],
    ]);
    expect(calls.some(([method]) => method === "Projects.DeleteCanvasNodes")).toBe(false);
    expect(initializedDrafts.map((value) => value.revision)).toEqual([7]);
    expect(undoHistory.size).toBe(1);
  });
});

describe("saved prompt application on existing nodes", () => {
  test("cancelling the preview returns without writing", async () => {
    const harness = createHarness();
    harness.accept = false;

    await expect(harness.actions.applyLibraryPrompt(prompt(), "node")).resolves.toBe("cancelled");

    expect(harness.previews).toHaveLength(1);
    expect(harness.applyCalls.filter(([method]) => method === "Nodes.ApplySavedPrompt")).toEqual(
      [],
    );
    expect(harness.receipts).toEqual([]);
    expect(harness.controller.snapshot.pendingDraft?.prompt).toBe("已有草稿");
  });

  test("writes through the bound server-apply undo path and exposes its receipt", async () => {
    const harness = createHarness();

    await expect(harness.actions.applyLibraryPrompt(prompt(), "node")).resolves.toBe("applied");

    expect(harness.previews).toHaveLength(1);
    expect(harness.applyCalls.filter(([method]) => method === "Nodes.ApplySavedPrompt")).toEqual([
      ["Nodes.ApplySavedPrompt", "node", 1, "prompt"],
    ]);
    expect(harness.receipts).toHaveLength(1);
    const receipt = harness.receipts[0]!;
    expect(harness.controller.snapshot.undoableApplicationToken).toBe(receipt.token);

    await expect(harness.controller.tryUndoCoupledApply(receipt.token)).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(harness.controller.snapshot.pendingDraft?.prompt).toBe("已有草稿");
  });
});

function createHarness() {
  let draft = draftValue();
  const applyCalls: unknown[][] = [];
  const previews: DraftOverwritePreview[] = [];
  const receipts: DraftApplicationReceipt[] = [];
  const model = {
    id: "model",
    label: "模型",
    provider_id: "provider",
    provider_name: "服务商",
    preset_id: "",
    protocol: "",
    node_kind: "video",
    supports_cancel: false,
    modes: [
      {
        id: "reference",
        label: "参考",
        roles: { reference: ["image"] },
        role_rules: {},
        limits: {},
        parameter_overrides: {},
      },
    ],
    parameters: [],
    constraints: [],
  };
  Object.assign(globalThis, {
    mygo: {
      call: async (method: string, ...args: unknown[]) => {
        applyCalls.push([method, ...args]);
        if (method === "Generation.ListModels") return [model];
        if (method === "Generation.ResolveProviderModel") return model;
        if (method === "Nodes.GetNodeDraft") return structuredClone(draft);
        if (method === "Nodes.ApplySavedPrompt") {
          draft = {
            ...draft,
            revision: Number(args[1]) + 1,
            expected_revision: Number(args[1]) + 1,
            prompt: "保存提示词",
          };
          return structuredClone(draft);
        }
        throw new Error(`unexpected call ${method}`);
      },
    },
  });
  const controller = new NodeDraftController("node", {
    load: async () => draft,
    save: async (_nodeID, value) => {
      draft = structuredClone(value);
      return structuredClone(draft);
    },
    refreshView: async (_nodeID, value) => value,
    deleteAsset: async () => {},
    onChange: () => {},
    isLive: () => true,
  });
  controller.initialize(draft);
  const queue = new CanvasSerialQueue();
  const undoHistory = new CanvasUndoHistory({
    queue,
    formatError: (cause) => String(cause),
    onNotice: () => {},
  });
  const harness = {
    actions: null as ReturnType<typeof createCanvasAssetActions> | null,
    controller,
    previews,
    applyCalls,
    receipts,
    accept: true,
    confirm: async (preview: DraftOverwritePreview) => {
      previews.push(preview);
      return harness.accept;
    },
  };
  harness.actions = createCanvasAssetActions({
    setMenu: () => {},
    run: (work) => work(),
    flow: { current: null },
    canvas: { current: null },
    records: {
      current: [
        {
          node: { id: "node", type: "video" },
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          z_index: 0,
        },
      ],
    },
    projectID: "project",
    undoHistory,
    syncCoordinator: { reload: async () => {} },
    showNotice: () => {},
    isTaskLocked: () => false,
    setError: () => {},
    draftControllerFor: () => controller,
    draftControllers: { current: new Map([["node", controller]]) },
    confirmDraftOverwrite: (preview) => harness.confirm(preview),
    onDraftApplied: (receipt) => receipts.push(receipt),
  } as Parameters<typeof createCanvasAssetActions>[0]);
  return harness;
}

function model() {
  return {
    id: "model",
    label: "模型",
    provider_id: "provider",
    provider_name: "服务商",
    preset_id: "",
    protocol: "",
    node_kind: "video",
    supports_cancel: false,
    modes: [
      {
        id: "reference",
        label: "参考",
        roles: { reference: ["image"] },
        role_rules: {},
        limits: {},
        parameter_overrides: {},
      },
    ],
    parameters: [],
    constraints: [],
  };
}

function draftValue(): NodeDraft {
  return {
    revision: 1,
    expected_revision: 1,
    provider_id: "provider",
    provider_name: "服务商",
    provider_available: true,
    model_id: "model",
    model_available: true,
    input_mode: "reference",
    prompt: "已有草稿",
    params: {},
    param_stash: {},
    references: [],
    errors: [],
    warnings: [],
  };
}

function prompt(): SavedPrompt {
  return {
    id: "prompt",
    scope: "project-library",
    project_id: "project",
    folder_id: "",
    name: "参考配置",
    node_kind: "video",
    provider_id: "provider",
    model_id: "model",
    input_mode: "reference",
    prompt: "保存提示词",
    params_json: "{}",
    attachments: [],
    created_at: 0,
    updated_at: 0,
  };
}
