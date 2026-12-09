import { afterEach, describe, expect, test } from "bun:test";
import { createCanvasAssetActions } from "@/features/canvas/canvasAssetActions";
import type { DraftApplicationReceipt } from "@/features/configuration/DraftOverwriteDialog";
import type { DraftOverwritePreview } from "@/features/configuration/draftOverwrite";
import type { SavedPrompt } from "@/mygo";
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
  confirmDraftOverwrite: (preview: DraftOverwritePreview) => Promise<boolean>;
  onDraftApplied?: (receipt: DraftApplicationReceipt) => void;
  syncCoordinator?: ActionsOpts["syncCoordinator"];
  showNotice?: (text: string) => void;
}) {
  const actions = createCanvasAssetActions({
    setMenu: noop,
    run: (work) => work(),
    flow: opts.flow ?? { current: null },
    canvas: { current: null },
    records: opts.records ?? { current: [] },
    projectID: "project",
    syncCoordinator:
      opts.syncCoordinator ?? ({ reload: async () => {} } as unknown as ActionsOpts["syncCoordinator"]),
    showNotice: opts.showNotice ?? noop,
    isTaskLocked: () => false,
    setError: noop,
    confirmDraftOverwrite: opts.confirmDraftOverwrite,
    onDraftApplied: opts.onDraftApplied ?? noop,
  });
  return { actions };
}

describe("saved prompt draft application", () => {
  test("creates the node and applies the saved prompt through one backend transaction", async () => {
    const calls: unknown[][] = [];
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push([method, ...args]);
          if (method === "Projects.CreateCanvasNodeFromSavedPrompt") {
            return { node: { id: "created-node" } };
          }
          throw new Error(`unexpected call ${method}`);
        },
      },
    });
    const { actions } = createActions({
      flow: {
        current: { screenToFlowPosition: (pt: { x: number; y: number }) => pt },
      } as ActionsOpts["flow"],
      confirmDraftOverwrite: async () =>
        Promise.reject(new Error("新建节点不应请求覆盖确认")),
    });

    await expect(
      actions.dropSavedPrompt(savedPrompt, undefined, { x: 200, y: 300 }),
    ).resolves.toBe("applied");
    expect(calls).toEqual([
      ["Projects.CreateCanvasNodeFromSavedPrompt", "project", "prompt", 88, 237],
    ]);
  });

  test("keeps the committed node and reports notice when the canvas reload fails", async () => {
    const [calls, notices]: [unknown[][], string[]] = [[], []];
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push([method, ...args]);
          if (method === "Projects.CreateCanvasNodeFromSavedPrompt") {
            return { node: { id: "created-node" } };
          }
          throw new Error(`unexpected call ${method}`);
        },
      },
    });
    const { actions } = createActions({
      flow: {
        current: { screenToFlowPosition: (pt: { x: number; y: number }) => pt },
      } as ActionsOpts["flow"],
      syncCoordinator: {
        reload: async () => {
          throw new Error("refresh failed");
        },
      } as unknown as ActionsOpts["syncCoordinator"],
      showNotice: (text) => notices.push(text),
      confirmDraftOverwrite: async () => Promise.reject(new Error("不应请求覆盖确认")),
    });

    await expect(actions.applyLibraryPrompt(savedPrompt, undefined)).resolves.toBe("applied");
    expect(calls.filter(([name]) => name === "Projects.DeleteCanvasNodes")).toEqual([]);
    expect(notices).toEqual(["提示词节点已添加到画布，但画布刷新失败：媒体操作失败，请重试"]);
  });

  test("cancelling preview returns without writing, and confirming writes via backend and emits receipt", async () => {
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
      const { actions } = createActions({
        records: { current: [makeCanvasNode({ node: makeNode({ id: "node", type: "video" }) })] },
        confirmDraftOverwrite: async (preview) => (previews.push(preview), accept),
        onDraftApplied: (receipt) => receipts.push(receipt),
      });
      return { actions, previews, applyCalls, receipts };
    };

    const cancelH = runExisting(false);
    await expect(cancelH.actions.applyLibraryPrompt(savedPrompt, "node")).resolves.toBe(
      "cancelled",
    );
    expect(cancelH.previews).toHaveLength(1);
    expect(cancelH.applyCalls.filter(([mName]) => mName === "Nodes.ApplySavedPrompt")).toEqual([]);
    expect(cancelH.receipts).toEqual([]);

    const applyH = runExisting(true);
    await expect(applyH.actions.applyLibraryPrompt(savedPrompt, "node")).resolves.toBe("applied");
    expect(applyH.previews).toHaveLength(1);
    expect(applyH.applyCalls.filter(([mName]) => mName === "Nodes.ApplySavedPrompt")).toEqual([
      ["Nodes.ApplySavedPrompt", "node", 1, "prompt"],
    ]);
    expect(applyH.receipts).toEqual([
      { nodeID: "node", label: "已应用提示词「参考配置」到草稿" },
    ]);
  });
});
