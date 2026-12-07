import { afterEach, describe, expect, test } from "bun:test";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasUndoHistory } from "@/features/canvas/canvasUndoHistory";
import { createCanvasAssetActions } from "@/features/canvas/canvasAssetActions";
import type { DraftApplicationReceipt } from "@/features/configuration/DraftApplyNotice";
import type { DraftOverwritePreview } from "@/features/configuration/draftOverwrite";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import type { NodeDraft, SavedPrompt } from "@/mygo";
import { makeCanvasNode, makeDraft, makeInputMode, makeNode } from "./helpers/factories";

afterEach(() => void Reflect.deleteProperty(globalThis, "mygo"));

const savedPrompt: SavedPrompt = {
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

type ActionsOpts = Parameters<typeof createCanvasAssetActions>[0];
const noop = () => {};
function createActions(opts: {
  flow?: ActionsOpts["flow"];
  records?: ActionsOpts["records"];
  controller: NodeDraftController;
  nodeID: string;
  confirmDraftOverwrite: (preview: DraftOverwritePreview) => Promise<boolean>;
  onDraftApplied?: (receipt: DraftApplicationReceipt) => void;
}) {
  const undoHistory = new CanvasUndoHistory({
    queue: new CanvasSerialQueue(),
    formatError: String,
    onNotice: noop,
  });
  const actions = createCanvasAssetActions({
    setMenu: noop,
    run: (work) => work(),
    flow: opts.flow ?? { current: null },
    canvas: { current: null },
    records: opts.records ?? { current: [] },
    projectID: "project",
    undoHistory,
    syncCoordinator: { reload: async () => {} } as unknown as ActionsOpts["syncCoordinator"],
    showNotice: noop,
    isTaskLocked: () => false,
    setError: noop,
    draftControllerFor: () => opts.controller,
    draftControllers: { current: new Map([[opts.nodeID, opts.controller]]) },
    confirmDraftOverwrite: opts.confirmDraftOverwrite,
    onDraftApplied: opts.onDraftApplied ?? noop,
  });
  return { actions, undoHistory };
}

describe("saved prompt draft application", () => {
  test("applies directly to newly created node when canvas projection has not caught up", async () => {
    const [calls, initialized]: [unknown[][], NodeDraft[]] = [[], []];
    const controller = {
      flush: async () => {},
      effectiveDraft: () => undefined,
      initialize: (val: NodeDraft) => initialized.push(val),
      applyVersionConfig: async (
        exec: (rev: number) => Promise<{ draft: NodeDraft; notice: string }>,
        options?: { expectedRevision?: number },
      ) => {
        const res = await exec(7);
        return {
          ...res,
          appliedRevision: res.draft.revision,
          coupledTracked: options?.expectedRevision === 7,
        };
      },
      tryUndoCoupledApply: async () => ({ reverted: true, skippedDueToIndependentEdit: false }),
      snapshot: {},
    };
    const draft = makeDraft({ revision: 7, expected_revision: 7, input_mode: "reference" });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push([method, ...args]);
          if (method === "Projects.CreateCanvasNode") return { node: { id: "created-node" } };
          if (method === "Nodes.GetNodeDraft") return structuredClone(draft);
          if (method === "Nodes.ApplySavedPrompt")
            return { ...draft, revision: 8, expected_revision: 8, prompt: "保存提示词" };
          throw new Error(`unexpected call ${method}`);
        },
      },
    });
    const { actions, undoHistory } = createActions({
      nodeID: "created-node",
      controller: controller as unknown as NodeDraftController,
      flow: {
        current: { screenToFlowPosition: (pt: { x: number; y: number }) => pt },
      } as ActionsOpts["flow"],
      confirmDraftOverwrite: async () =>
        Promise.reject(new Error("新建节点的空草稿不应请求覆盖确认")),
    });

    await expect(actions.applyLibraryPrompt(savedPrompt, undefined)).resolves.toBe("applied");
    expect(calls.filter(([mName]) => mName === "Projects.CreateCanvasNode")).toHaveLength(1);
    expect(calls.filter(([mName]) => mName === "Nodes.GetNodeDraft")).toEqual([
      ["Nodes.GetNodeDraft", "created-node"],
    ]);
    expect(calls.filter(([mName]) => mName === "Nodes.ApplySavedPrompt")).toEqual([
      ["Nodes.ApplySavedPrompt", "created-node", 7, "prompt"],
    ]);
    expect(calls.some(([mName]) => mName === "Projects.DeleteCanvasNodes")).toBe(false);
    expect(initialized.map((value) => value.revision)).toEqual([7]);
    expect(undoHistory.size).toBe(1);
  });

  test("cancelling preview returns without writing, and confirming binds coupled undo receipt", async () => {
    const model = {
      id: "model",
      label: "模型",
      provider_id: "provider",
      provider_name: "服务商",
      preset_id: "",
      protocol: "",
      node_kind: "video",
      supports_cancel: false,
      modes: [makeInputMode({ id: "reference", label: "参考", roles: { reference: ["image"] } })],
      parameters: [],
      constraints: [],
    };
    const runExisting = (accept: boolean) => {
      let draft = makeDraft({ input_mode: "reference", prompt: "已有草稿" });
      const [applyCalls, previews, receipts]: [
        unknown[][],
        DraftOverwritePreview[],
        DraftApplicationReceipt[],
      ] = [[], [], []];
      Object.assign(globalThis, {
        mygo: {
          call: async (method: string, ...args: unknown[]) => {
            applyCalls.push([method, ...args]);
            if (method === "Generation.ListModels" || method === "Generation.ResolveProviderModel")
              return method === "Generation.ListModels" ? [model] : model;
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
        save: async (_id, val) => ((draft = structuredClone(val)), structuredClone(draft)),
        refreshView: async (_id, val) => val,
        deleteAsset: async () => {},
        onChange: noop,
        isLive: () => true,
      });
      controller.initialize(draft);
      const { actions } = createActions({
        nodeID: "node",
        controller,
        records: { current: [makeCanvasNode({ node: makeNode({ id: "node", type: "video" }) })] },
        confirmDraftOverwrite: async (preview) => (previews.push(preview), accept),
        onDraftApplied: (receipt) => receipts.push(receipt),
      });
      return { actions, controller, previews, applyCalls, receipts };
    };

    const cancelH = runExisting(false);
    await expect(cancelH.actions.applyLibraryPrompt(savedPrompt, "node")).resolves.toBe(
      "cancelled",
    );
    expect(cancelH.previews).toHaveLength(1);
    expect(cancelH.applyCalls.filter(([mName]) => mName === "Nodes.ApplySavedPrompt")).toEqual([]);
    expect(cancelH.receipts).toEqual([]);
    expect(cancelH.controller.snapshot.pendingDraft?.prompt).toBe("已有草稿");

    const applyH = runExisting(true);
    await expect(applyH.actions.applyLibraryPrompt(savedPrompt, "node")).resolves.toBe("applied");
    expect(applyH.previews).toHaveLength(1);
    expect(applyH.applyCalls.filter(([mName]) => mName === "Nodes.ApplySavedPrompt")).toEqual([
      ["Nodes.ApplySavedPrompt", "node", 1, "prompt"],
    ]);
    const receipt = applyH.receipts[0]!;
    expect(applyH.controller.snapshot.undoableApplicationToken).toBe(receipt.token);
    await expect(applyH.controller.tryUndoCoupledApply(receipt.token)).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(applyH.controller.snapshot.pendingDraft?.prompt).toBe("已有草稿");
  });
});
