import { act } from "react";
import { describe, expect, mock, test } from "bun:test";
import { DraftApplyNotice } from "@/components/shared/DraftOverwriteDialog";
import type { CanvasOverlaySlotProps } from "@/components/shared/workspaceContracts";
import { Canvas } from "@/features/canvas/Canvas";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { SavedPrompt, UndoResult } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, render, waitFor } from "./helpers/dom";
import {
  makeApplyVersionResult,
  makeCanvasNode,
  makeDraft,
  makeInputMode,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { registerCleanup } from "./setup";

const emptyTaskView = deriveProjectTaskView([], new Set());
const savedPrompt: SavedPrompt = {
  id: "prompt-1",
  scope: "project",
  project_id: "project",
  folder_id: "",
  name: "测试提示词",
  node_kind: "video",
  provider_id: "provider",
  model_id: "model",
  input_mode: "reference",
  prompt: "新提示词",
  params_json: "{}",
  attachments: [],
  created_at: 0,
  updated_at: 0,
};

function mountCanvasWithUndo(options: {
  undoHandler: (
    projectID: string,
    scope: string,
    nodeID: string,
    commandID: string,
  ) => UndoResult | Promise<UndoResult>;
  applyVersionUndo?: { id?: string; scope?: string };
  switchVersionUndo?: { id?: string; scope?: string };
  promptUndo?: { id?: string; scope?: string };
}) {
  const project = makeProject();
  const node = makeNode({
    id: "node-1",
    type: "video",
    selected_version_id: "ver-1",
    version_count: 2,
  });
  const ver1 = makeVersion({ id: "ver-1", node_id: "node-1", version_number: 1, selected: true });
  const ver2 = makeVersion({ id: "ver-2", node_id: "node-1", version_number: 2, selected: false });
  const draft = makeDraft({
    revision: 5,
    expected_revision: 5,
    input_mode: "reference",
    prompt: "",
  });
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

  const backend = createWorkspaceBackend({
    project,
    nodes: [makeCanvasNode({ node })],
    drafts: { "node-1": draft },
    handle: async (method, args) => {
      switch (method) {
        case "Generation.ListModels":
          return [model];
        case "Generation.ResolveProviderModel":
          return model;
        case "Nodes.ListNodeVersions":
          return [ver1, ver2];
        case "Assets.GetAssetMetadata":
          return {
            asset_id: String(args[0]),
            project_id: project.id,
            provider_id: "provider",
            model_id: "model",
            input_mode: "reference",
            prompt: "新提示词",
            params_json: "{}",
            created_at: 0,
            inputs: [],
          };
        case "Nodes.ApplyVersionConfigToDraft":
          return makeApplyVersionResult(makeDraft({ revision: 6, prompt: "新提示词" }), {
            ...(options.applyVersionUndo?.id
              ? { undo_command_id: options.applyVersionUndo.id }
              : {}),
            ...(options.applyVersionUndo?.scope
              ? { undo_scope: options.applyVersionUndo.scope }
              : {}),
          });
        case "Nodes.SelectNodeVersionWithConfig":
          return {
            node: { ...node, selected_version_id: String(args[1]) },
            applied_config: Boolean(args[2]),
            apply_result: makeApplyVersionResult(makeDraft({ revision: 6, prompt: "新提示词" })),
            ...(options.switchVersionUndo?.id
              ? { undo_command_id: options.switchVersionUndo.id }
              : {}),
            ...(options.switchVersionUndo?.scope
              ? { undo_scope: options.switchVersionUndo.scope }
              : {}),
          };
        case "Nodes.ApplySavedPrompt":
          return makeDraft({
            revision: 6,
            prompt: "新提示词",
            ...(options.promptUndo?.id ? { undo_command_id: options.promptUndo.id } : {}),
            ...(options.promptUndo?.scope ? { undo_scope: options.promptUndo.scope } : {}),
          });
        case "Undo.UndoCommand":
          return options.undoHandler(
            String(args[0]),
            String(args[1]),
            String(args[2]),
            String(args[3]),
          );
        default:
          return undefined;
      }
    },
  });

  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = backend.mygo;
  registerCleanup(() => {
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });

  let slot: CanvasOverlaySlotProps | null = null;
  const viewPromise = render(
    <Canvas
      projectID={project.id}
      viewport={project.viewport}
      taskView={emptyTaskView}
      pendingTaskActions={{}}
      taskActionErrors={{}}
      onTaskAction={() => {}}
      onDismissTaskActionError={() => {}}
      onMove={() => {}}
      onNodeProjectionChange={() => {}}
      onCanvasReadStateChange={() => {}}
      onFocusNode={() => {}}
      renderOverlays={(nextSlot) => {
        slot = nextSlot;
        return null;
      }}
    >
      {null}
    </Canvas>,
  );

  return {
    backend,
    ver2,
    getSlot: () => slot!,
    ready: async () => {
      const view = await viewPromise;
      await waitFor(() => Boolean(slot) && Boolean(document.querySelector('[data-id="node-1"]')), "canvas ready");
      return view;
    },
  };
}

describe("DraftApplyNotice", () => {
  test("renders applied label and wires undo and dismiss actions", async () => {
    const onUndo = mock(() => {});
    const onDismiss = mock(() => {});
    const view = await render(
      <DraftApplyNotice
        receipt={{ nodeID: "node", label: "已应用提示词", undoCommandID: "cmd-1" }}
        onUndo={onUndo}
        onDismiss={onDismiss}
      />,
    );
    expect(view.byTestID("draft-apply-notice").textContent).toContain("已应用提示词");

    await click(view.byTestID("undo-draft-apply"));
    expect(onUndo).toHaveBeenCalledTimes(1);

    await click(document.querySelector<HTMLButtonElement>('[aria-label="关闭应用提示"]')!);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    await view.unmount();

    const noUndoView = await render(
      <DraftApplyNotice
        receipt={{ nodeID: "node", label: "配置已是最新" }}
        onUndo={onUndo}
        onDismiss={onDismiss}
      />,
    );
    expect(noUndoView.byTestID("draft-apply-notice").textContent).toContain("配置已是最新");
    expect(noUndoView.queryTestID("undo-draft-apply")).toBeNull();
  });

  test("undoes applied draft receipts by exact backend command ID and displays result notices", async () => {
    const undoResponses: UndoResult[] = [
      {
        applied: true,
        scope: "config",
        command_id: "cmd-ver-1",
        state: { project_id: "project", can_undo: false, depth: 0 },
      },
      {
        applied: false,
        scope: "canvas",
        notice: "已有更新操作，无法撤销本次应用",
        state: { project_id: "project", can_undo: true, depth: 2 },
      },
      {
        applied: true,
        scope: "config",
        command_id: "cmd-prompt-1",
        notice: "已撤销配置变更，跳过 1 条已删除参考",
        state: { project_id: "project", can_undo: false, depth: 0 },
      },
    ];
    const harness = mountCanvasWithUndo({
      applyVersionUndo: { id: "cmd-ver-1", scope: "config" },
      switchVersionUndo: { id: "cmd-switch-1", scope: "canvas" },
      promptUndo: { id: "cmd-prompt-1", scope: "config" },
      undoHandler: () => undoResponses.shift()!,
    });
    const view = await harness.ready();

    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    await waitFor(() => Boolean(view.queryTestID("draft-apply-notice")), "apply version toast");
    await click(view.byTestID("undo-draft-apply"));
    await waitFor(() => !view.queryTestID("draft-apply-notice"), "toast dismissed after undo");
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("已撤销本次应用") ?? false,
      "default undo notice",
    );
    expect(harness.backend.calls.filter((entry) => entry.method === "Undo.UndoCommand")).toEqual([
      { method: "Undo.UndoCommand", args: ["project", "config", "node-1", "cmd-ver-1"] },
    ]);

    const reloadsBeforeStale = harness.backend.calls.filter(
      (entry) => entry.method === "Projects.GetCanvas",
    ).length;
    await act(async () => {
      await harness
        .getSlot()
        .versionSwitchFlow.onRequestSwitchVersion("node-1", harness.ver2, true, {
          basis: { revision: 5, wires: [] },
          preview: null,
        });
    });
    expect(
      harness.backend.calls.filter((entry) => entry.method === "Nodes.SelectNodeVersionWithConfig"),
    ).toEqual([
      { method: "Nodes.SelectNodeVersionWithConfig", args: ["node-1", "ver-2", true, 5, "[]"] },
    ]);
    await waitFor(() => Boolean(view.queryTestID("draft-apply-notice")), "switch version toast");
    const reloadsAfterSwitch = harness.backend.calls.filter(
      (entry) => entry.method === "Projects.GetCanvas",
    ).length;
    expect(reloadsAfterSwitch).toBeGreaterThan(reloadsBeforeStale);

    await click(view.byTestID("undo-draft-apply"));
    await waitFor(() => !view.queryTestID("draft-apply-notice"), "stale toast dismissed");
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes("已有更新操作，无法撤销本次应用") ??
        false,
      "backend stale notice",
    );
    expect(
      harness.backend.calls.filter((entry) => entry.method === "Projects.GetCanvas").length,
    ).toBe(reloadsAfterSwitch);

    await act(async () => {
      await harness.getSlot().applyLibraryPrompt(savedPrompt, "node-1");
    });
    await waitFor(() => Boolean(view.queryTestID("draft-apply-notice")), "prompt toast");
    await click(view.byTestID("undo-draft-apply"));
    await waitFor(() => !view.queryTestID("draft-apply-notice"), "prompt toast dismissed");
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes(
          "已撤销配置变更，跳过 1 条已删除参考",
        ) ?? false,
      "backend partial notice",
    );
    expect(harness.backend.calls.filter((entry) => entry.method === "Undo.UndoCommand")).toEqual([
      { method: "Undo.UndoCommand", args: ["project", "config", "node-1", "cmd-ver-1"] },
      { method: "Undo.UndoCommand", args: ["project", "canvas", "node-1", "cmd-switch-1"] },
      { method: "Undo.UndoCommand", args: ["project", "config", "node-1", "cmd-prompt-1"] },
    ]);
    expect(
      harness.backend.calls.filter(
        (entry) => entry.method === "Undo.Undo" || entry.method === "Undo.UndoNodeConfig",
      ),
    ).toEqual([]);
  });

  test("omits undo button and performs no undo call when backend returns no command ID", async () => {
    const harness = mountCanvasWithUndo({
      applyVersionUndo: {},
      undoHandler: () => {
        throw new Error("should not call Undo.UndoCommand without command ID");
      },
    });
    const view = await harness.ready();

    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    await waitFor(() => Boolean(view.queryTestID("draft-apply-notice")), "no-op toast");
    expect(view.byTestID("draft-apply-notice").textContent).toContain("配置已是最新");
    expect(view.queryTestID("undo-draft-apply")).toBeNull();
    await click(document.querySelector<HTMLButtonElement>('[aria-label="关闭应用提示"]')!);
    await waitFor(() => !view.queryTestID("draft-apply-notice"), "no-op toast dismissed");
    expect(
      harness.backend.calls.filter((entry) => entry.method.startsWith("Undo.")),
    ).toEqual([]);
  });
});
