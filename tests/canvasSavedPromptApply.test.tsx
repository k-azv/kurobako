import { afterEach, describe, expect, test } from "bun:test";
import { enqueueEntityWrite } from "@/api/useEntityWriter";
import { createCanvasAssetActions } from "@/features/canvas/canvasAssetActions";
import type {
  ConfigApplicationReceipt,
  VersionApplyError,
} from "@/components/shared/workspaceContracts";
import type { ConfigOverwritePreview } from "@/lib/configOverwrite";
import { archivedPromptTokensFromText, promptTokensFromText } from "@/lib/promptTokens";
import type { SavedPrompt } from "@/mygo";
import { makeCanvasNode, makeConfig, makeInputMode, makeNode } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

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
  prompt: archivedPromptTokensFromText("保存提示词"),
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
  confirmConfigOverwrite: (preview: ConfigOverwritePreview) => Promise<boolean>;
  onConfigApplied?: (receipt: ConfigApplicationReceipt) => void;
  onVersionApplyError?: (error: VersionApplyError | null) => void;
  reloadCanvas?: ActionsOpts["reloadCanvas"];
  showNotice?: (text: string) => void;
}) {
  const actions = createCanvasAssetActions({
    setMenu: noop,
    run: (work) => work(),
    flow: opts.flow ?? { current: null },
    canvas: { current: null },
    records: opts.records ?? { current: [] },
    projectID: "project",
    reloadCanvas: opts.reloadCanvas ?? (async () => {}),
    showNotice: opts.showNotice ?? noop,
    isTaskLocked: () => false,
    setError: noop,
    confirmConfigOverwrite: opts.confirmConfigOverwrite,
    onConfigApplied: opts.onConfigApplied ?? noop,
    onVersionApplyError: opts.onVersionApplyError,
  });
  return { actions };
}

describe("saved prompt config application", () => {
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
      confirmConfigOverwrite: async () =>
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
      reloadCanvas: async () => {
        throw new Error("refresh failed");
      },
      showNotice: (text) => notices.push(text),
      confirmConfigOverwrite: async () => Promise.reject(new Error("不应请求覆盖确认")),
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
      modes: [makeInputMode({ id: "reference", roles: { reference: ["image"] } })],
      parameters: [],
      constraints: [],
    };
    const runExisting = (accept: boolean) => {
      let config = makeConfig({ input_mode: "reference", prompt: "已有草稿" });
      const [applyCalls, previews, receipts]: [
        unknown[][],
        ConfigOverwritePreview[],
        ConfigApplicationReceipt[],
      ] = [[], [], []];
      Object.assign(globalThis, {
        mygo: {
          call: async (method: string, ...args: unknown[]) => {
            applyCalls.push([method, ...args]);
            if (method === "Generation.ListModels" || method === "Generation.ResolveProviderModel")
              return method === "Generation.ListModels" ? [model] : model;
            if (method === "Nodes.GetNodeConfig") return structuredClone(config);
            if (method === "Nodes.ApplySavedPrompt") {
              config = {
                ...config,
                revision: Number(args[1]) + 1,
                expected_revision: Number(args[1]) + 1,
                prompt: promptTokensFromText("保存提示词"),
                undo_command_id: "cmd-prompt-1",
                undo_scope: "config",
              };
              return structuredClone(config);
            }
            throw new Error(`unexpected call ${method}`);
          },
        },
      });
      const { actions } = createActions({
        records: { current: [makeCanvasNode({ node: makeNode({ id: "node", type: "video" }) })] },
        confirmConfigOverwrite: async (preview) => (previews.push(preview), accept),
        onConfigApplied: (receipt) => receipts.push(receipt),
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
      {
        nodeID: "node",
        commitSeq: 1,
        label: "已应用提示词「参考配置」",
        undoScope: "config",
        undoCommandID: "cmd-prompt-1",
      },
    ]);
  });

  test("defers saved prompt receipt when canvas reload fails and emits reload-failed error", async () => {
    const model = {
      id: "model",
      label: "模型",
      provider_id: "provider",
      provider_name: "服务商",
      preset_id: "",
      protocol: "",
      node_kind: "video",
      supports_cancel: false,
      modes: [makeInputMode({ id: "reference", roles: { reference: ["image"] } })],
      parameters: [],
      constraints: [],
    };
    const config = makeConfig({ input_mode: "reference", prompt: "已有草稿" });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Generation.ListModels" || method === "Generation.ResolveProviderModel") {
            return method === "Generation.ListModels" ? [model] : model;
          }
          if (method === "Nodes.GetNodeConfig") return structuredClone(config);
          if (method === "Nodes.ApplySavedPrompt") {
            return {
              ...structuredClone(config),
              revision: Number(args[1]) + 1,
              expected_revision: Number(args[1]) + 1,
              prompt: "保存提示词",
              undo_command_id: "cmd-prompt-reload",
              undo_scope: "config",
            };
          }
          throw new Error(`unexpected call ${method}`);
        },
      },
    });
    const receipts: ConfigApplicationReceipt[] = [];
    const errors: Array<VersionApplyError | null> = [];
    const { actions } = createActions({
      records: { current: [makeCanvasNode({ node: makeNode({ id: "node", type: "video" }) })] },
      reloadCanvas: async () => {
        throw new Error("画布离线");
      },
      confirmConfigOverwrite: async () => true,
      onConfigApplied: (receipt) => receipts.push(receipt),
      onVersionApplyError: (applyError) => errors.push(applyError),
    });

    await expect(actions.applyLibraryPrompt(savedPrompt, "node")).resolves.toBe("applied");
    expect(receipts).toEqual([]);
    expect(errors).toEqual([
      {
        kind: "reload-failed",
        nodeID: "node",
        message: "配置已写入，但画布重读失败：媒体操作失败，请重试",
        pendingReceipt: {
          nodeID: "node",
          commitSeq: 1,
          label: "已应用提示词「参考配置」",
          undoScope: "config",
          undoCommandID: "cmd-prompt-reload",
        },
      },
    ]);
  });

  test("flushes only target node writer and omits undoCommandID when backend leaves stack unchanged", async () => {
    const model = {
      id: "model",
      label: "模型",
      provider_id: "provider",
      provider_name: "服务商",
      preset_id: "",
      protocol: "",
      node_kind: "video",
      supports_cancel: false,
      modes: [makeInputMode({ id: "reference", roles: { reference: ["image"] } })],
      parameters: [],
      constraints: [],
    };
    const config = makeConfig({ input_mode: "reference", prompt: "保存提示词" });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Generation.ListModels" || method === "Generation.ResolveProviderModel") {
            return method === "Generation.ListModels" ? [model] : model;
          }
          if (method === "Nodes.GetNodeConfig") return structuredClone(config);
          if (method === "Nodes.ApplySavedPrompt") {
            return {
              ...structuredClone(config),
              revision: Number(args[1]) + 1,
              expected_revision: Number(args[1]) + 1,
            };
          }
          throw new Error(`unexpected call ${method}`);
        },
      },
    });
    const unrelatedFailure = enqueueEntityWrite("other-node", async () => {
      throw new Error("unrelated node save failed");
    }).catch(() => {});

    const receipts: ConfigApplicationReceipt[] = [];
    const { actions } = createActions({
      records: { current: [makeCanvasNode({ node: makeNode({ id: "node", type: "video" }) })] },
      confirmConfigOverwrite: async () => true,
      onConfigApplied: (receipt) => receipts.push(receipt),
    });

    await expect(actions.applyLibraryPrompt(savedPrompt, "node")).resolves.toBe("applied");
    await unrelatedFailure;
    expect(receipts).toEqual([
      {
        nodeID: "node",
        commitSeq: 1,
        label: "提示词「参考配置」配置已是最新",
      },
    ]);
  });
});
