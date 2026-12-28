import { act } from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { ConfigApplyNotice } from "@/components/shared/ConfigOverwriteDialog";
import type {
  CanvasOverlaySlotProps,
  SelectedNodeAnchor,
} from "@/components/shared/workspaceContracts";
import { MediaViewer } from "@/features/media/MediaViewer";
import { Canvas } from "@/features/canvas/Canvas";
import { computeCanvasBottomHudInset } from "@/lib/canvasHudLayout";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { archivedPromptTokensFromText } from "@/lib/promptTokens";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { ApplyVersionConfigResult, SavedPrompt, UndoResult } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, dispatchPointer, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import {
  makeApplyVersionResult,
  makeCanvasNode,
  makeConfig,
  makeEvaluatedConfig,
  makeInputMode,
  makeModelSummary,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { registerCleanup } from "./setup";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(() => {
  resetLocaleForTest();
});

const emptyTaskView = deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] });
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
  prompt: archivedPromptTokensFromText("新提示词"),
  params_json: "{}",
  attachments: [],
  created_at: 0,
  updated_at: 0,
};

function mountCanvasWithUndo(options: {
  undoHandler: (
    projectID: string,
    commandID: string,
  ) => UndoResult | Promise<UndoResult>;
  applyVersionUndo?: { id?: string };
  applySkipped?: Partial<ApplyVersionConfigResult>;
  applyError?: () => Error | null;
  reloadError?: () => Error | null;
  configPrompt?: string;
  switchVersionUndo?: { id?: string };
  promptUndo?: { id?: string };
  onSelectionAnchorChange?: (anchor: SelectedNodeAnchor | null) => void;
  extraNodes?: boolean;
}) {
  const project = makeProject();
  const node = makeNode({
    id: "node-1",
    type: "video",
    selected_version_id: "ver-1",
    version_count: 2,
  });
  const node2 = makeNode({
    id: "node-2",
    type: "video",
    selected_version_id: "ver-2-1",
    version_count: 2,
  });
  const ver1 = makeVersion({ id: "ver-1", node_id: "node-1", version_number: 1, selected: true });
  const ver2 = makeVersion({ id: "ver-2", node_id: "node-1", version_number: 2, selected: false });
  const ver21 = makeVersion({
    id: "ver-2-1",
    node_id: "node-2",
    version_number: 1,
    selected: true,
  });
  const ver22 = makeVersion({
    id: "ver-2-2",
    node_id: "node-2",
    version_number: 2,
    selected: false,
  });
  const config = makeConfig({
    revision: 5,
    expected_revision: 5,
    input_mode: "reference",
    prompt: options.configPrompt ?? "",
    evaluated: makeEvaluatedConfig({
      provider_name: "供应商",
      model_display_name: "模型",
      active_mode: "reference",
      modes: [makeInputMode({ id: "reference", roles: { reference: ["image"] } })],
    }),
  });
  const model = makeModelSummary({
    provider_id: "provider",
    provider_name: "供应商",
    model_id: "model",
    display_name: "模型",
    node_kind: "video",
  });

  let getCanvasHandler: (() => Promise<unknown>) | undefined;
  let headCommandID = "";
  const canvasNodes = options.extraNodes
    ? [makeCanvasNode({ node }), makeCanvasNode({ node: node2, x: 400 })]
    : [makeCanvasNode({ node })];
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    configs: options.extraNodes ? { "node-1": config, "node-2": config } : { "node-1": config },
    handle: async (method, args) => {
      switch (method) {
        case "Generation.ListModels":
          return [model];
        case "Nodes.ListNodeVersions":
          return String(args[0]) === "node-2" ? [ver21, ver22] : [ver1, ver2];
        case "Assets.GetAssetMetadata":
          return {
            asset_id: String(args[0]),
            project_id: project.id,
            provider_id: "provider",
            model_id: "model",
            input_mode: "reference",
            prompt: [{ type: "text", text: "新提示词" }],
            params_json: "{}",
            created_at: 0,
            inputs: [],
          };
        case "Projects.GetCanvas": {
          if (getCanvasHandler) return getCanvasHandler();
          const reloadErr = options.reloadError?.();
          if (reloadErr) throw reloadErr;
          return { project, nodes: canvasNodes };
        }
        case "Nodes.ApplyVersionConfig": {
          const applyErr = options.applyError?.();
          if (applyErr) throw applyErr;
          if (options.applyVersionUndo?.id) headCommandID = options.applyVersionUndo.id;
          return makeApplyVersionResult(makeConfig({ revision: 6, prompt: "新提示词" }), {
            ...options.applySkipped,
            ...(options.applyVersionUndo?.id
              ? { undo_command_id: options.applyVersionUndo.id }
              : {}),
          });
        }
        case "Nodes.SelectNodeVersionWithConfig":
          if (options.switchVersionUndo?.id) headCommandID = options.switchVersionUndo.id;
          return {
            node: { ...node, selected_version_id: String(args[1]) },
            applied_config: Boolean(args[2]),
            apply_result: makeApplyVersionResult(makeConfig({ revision: 6, prompt: "新提示词" })),
            ...(options.switchVersionUndo?.id
              ? { undo_command_id: options.switchVersionUndo.id }
              : {}),
          };
        case "Nodes.ApplySavedPrompt":
          if (options.promptUndo?.id) headCommandID = options.promptUndo.id;
          return makeConfig({
            revision: 6,
            prompt: "新提示词",
            ...(options.promptUndo?.id ? { undo_command_id: options.promptUndo.id } : {}),
          });
        case "Undo.State":
          return {
            project_id: project.id,
            can_undo: Boolean(headCommandID),
            depth: headCommandID ? 1 : 0,
            can_redo: false,
            redo_depth: 0,
            ...(headCommandID ? { head_command_id: headCommandID } : {}),
          };
        case "Undo.Redo":
          return {
            applied: true,
            kind: "edit_config",
            target_node_id: "node-1",
            opens_config: false,
            command_id: "cmd-redo-1",
            state: { project_id: project.id, can_undo: true, depth: 1, can_redo: false, redo_depth: 0 },
          };
        case "Undo.UndoCommand":
          return options.undoHandler(String(args[0]), String(args[1]));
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
      taskActionNotices={{}}
      onTaskAction={() => {}}
      onDismissTaskActionError={() => {}}
      onMove={() => {}}
      onNodeProjectionChange={() => {}}
      onCanvasReadStateChange={() => {}}
      onFocusNode={() => {}}
      onSelectionAnchorChange={options.onSelectionAnchorChange}
      renderOverlays={(nextSlot) => {
        slot = nextSlot;
        return nextSlot.viewer ? (
          <MediaViewer
            value={nextSlot.viewer}
            close={() => nextSlot.setViewer(null)}
            exportMedia={nextSlot.exportViewerMedia}
            exportState={nextSlot.exportState}
            versionSwitchFlow={nextSlot.versionSwitchFlow}
            onApplyVersionConfig={
              nextSlot.viewer.nodeID && nextSlot.viewer.versionID
                ? (versionID) => nextSlot.applyVersionConfig(nextSlot.viewer!.nodeID!, versionID)
                : undefined
            }
            versionApplyFeedback={nextSlot.versionApplyFeedback}
          />
        ) : null;
      }}
    >
      {null}
    </Canvas>,
  );

  return {
    backend,
    ver2,
    getSlot: () => slot!,
    setGetCanvasHandler: (handler?: () => Promise<unknown>) => {
      getCanvasHandler = handler;
    },
    setHeadCommandID: (commandID: string) => {
      headCommandID = commandID;
    },
    ready: async () => {
      const view = await viewPromise;
      await waitFor(
        () => Boolean(slot) && Boolean(document.querySelector('[data-id="node-1"]')),
        "canvas ready",
      );
      return view;
    },
  };
}

describe("ConfigApplyNotice", () => {
  test("renders applied label, countdown bar, skipped tooltip on hover/focus, and wires undo and dismiss actions", async () => {
    const onUndo = mock(() => {});
    const onDismiss = mock(() => {});
    const longSkipped = `已跳过 1 项已删除参考（${"超长参考图片名称".repeat(6)}）`;
    const view = await render(
      <ConfigApplyNotice
        receipt={{
          id: "r-1",
          kind: "apply-config-only",
          nodeID: "node",
          versionNumber: 2,
          skipped: {
            removedCount: 1,
            removedNames: ["超长参考图片名称".repeat(6)],
            unwiredTextCount: 0,
            unwiredTextNames: [],
          },
          undoCommandID: "cmd-1",
        }}
        ttlMs={6000}
        onUndo={onUndo}
        onDismiss={onDismiss}
      />,
    );
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");
    expect(view.queryTestID("config-apply-ttl")).not.toBeNull();
    const undoBtn = view.byTestID("undo-config-apply");
    expect(undoBtn.getAttribute("aria-label")).toBe("撤销配置覆盖");

    const summary = view.byTestID("config-apply-summary");
    await dispatchPointer(summary, "pointerenter");
    await flushMicrotasks(2);
    expect(document.body.textContent).toContain(longSkipped);
    await dispatchPointer(summary, "pointerleave");
    await flushMicrotasks(2);

    await act(async () => {
      summary.focus();
    });
    await flushMicrotasks(2);
    expect(document.body.textContent).toContain(longSkipped);

    await click(undoBtn);
    expect(onUndo).toHaveBeenCalledTimes(1);

    await click(document.querySelector<HTMLButtonElement>('[aria-label="关闭应用提示"]')!);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    await view.unmount();

    const noUndoView = await render(
      <ConfigApplyNotice
        receipt={{ kind: "apply-config-only", nodeID: "node", versionNumber: 2 }}
        ttlMs={3200}
        onUndo={onUndo}
        onDismiss={onDismiss}
      />,
    );
    expect(noUndoView.byTestID("config-apply-notice").textContent).toContain("当前配置已与 V2 一致");
    expect(noUndoView.queryTestID("undo-config-apply")).toBeNull();
  });

  test("localizes structured receipts by kind and re-renders label, tooltip, and undo action live on locale switch", async () => {
    const onUndo = mock(() => {});
    const view = await render(
      <ConfigApplyNotice
        receipt={{
          id: "r-switch",
          kind: "switch-version-with-config",
          nodeID: "node",
          versionNumber: 2,
          skipped: {
            removedCount: 1,
            removedNames: ["旧图"],
            unwiredTextCount: 0,
            unwiredTextNames: [],
          },
          undoCommandID: "cmd-switch",
        }}
        ttlMs={6000}
        onUndo={onUndo}
        onDismiss={onUndo}
      />,
    );
    const notice = () => view.byTestID("config-apply-notice");
    const undoBtn = () => view.byTestID("undo-config-apply");
    expect(notice().textContent).toContain(
      "已切换至 V2 并应用配置（已跳过 1 项已删除参考（旧图））",
    );
    expect(undoBtn().getAttribute("aria-label")).toBe("撤销版本切换与配置应用");
    expect(undoBtn().getAttribute("title")).toBe("撤销版本切换与配置应用");

    const summary = view.byTestID("config-apply-summary");
    await dispatchPointer(summary, "pointerenter");
    await flushMicrotasks(2);
    expect(document.body.textContent).toContain(
      "已切换至 V2 并应用配置（已跳过 1 项已删除参考（旧图））",
    );
    await dispatchPointer(summary, "pointerleave");
    await flushMicrotasks(2);

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(notice().textContent).toContain(
      "Switched to V2 and applied config (Skipped 1 deleted reference (旧图))",
    );
    expect(undoBtn().getAttribute("aria-label")).toBe("Undo version switch and config application");
    expect(undoBtn().getAttribute("title")).toBe("Undo version switch and config application");
    await dispatchPointer(summary, "pointerenter");
    await flushMicrotasks(2);
    expect(document.body.textContent).toContain(
      "Switched to V2 and applied config (Skipped 1 deleted reference (旧图))",
    );
    await dispatchPointer(summary, "pointerleave");
    await flushMicrotasks(2);

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(notice().textContent).toContain("已切换至 V2 并应用配置");
  });

  test("undoes applied config receipts by exact backend command ID and displays result notices", async () => {
    const undoResponses: UndoResult[] = [
      {
        applied: true,
        command_id: "cmd-ver-1",
        state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
      },
      {
        applied: false,
        notice_code: "superseded_by_newer_edit",
        state: { project_id: "project", can_undo: true, depth: 2, can_redo: false, redo_depth: 0 },
      },
      {
        applied: true,
        command_id: "cmd-prompt-1",
        notice_code: "restored_with_skipped",
        notice_params: { skipped_edges: 1 },
        state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
      },
    ];
    const harness = mountCanvasWithUndo({
      applyVersionUndo: { id: "cmd-ver-1" },
      switchVersionUndo: { id: "cmd-switch-1" },
      promptUndo: { id: "cmd-prompt-1" },
      undoHandler: () => undoResponses.shift()!,
    });
    const view = await harness.ready();

    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    await waitFor(() => Boolean(view.queryTestID("config-apply-notice")), "apply version toast");
    expect(view.byTestID("canvas-bottom-feedback").contains(view.byTestID("config-apply-notice"))).toBe(
      true,
    );
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");
    expect(view.queryTestID("canvas-notice")).toBeNull();
    await click(view.byTestID("undo-config-apply"));
    await waitFor(() => !view.queryTestID("config-apply-notice"), "toast dismissed after undo");
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("已撤销本次应用") ?? false,
      "default undo notice",
    );
    expect(harness.backend.calls.filter((entry) => entry.method === "Undo.UndoCommand")).toEqual([
      { method: "Undo.UndoCommand", args: ["project", "cmd-ver-1"] },
    ]);

    // 定向撤销后按重做快捷键走标准可点击轻提示，不重建回执胶囊
    await pressKey(window, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("已重做：图片 1 · 编辑节点配置") ?? false,
      "redo shortcut after receipt undo",
    );
    expect(harness.backend.calls.filter((entry) => entry.method === "Undo.Redo")).toEqual([{ method: "Undo.Redo", args: ["project"] }]);
    expect(view.queryTestID("config-apply-notice")).toBeNull();

    const reloadsBeforeStale = harness.backend.calls.filter(
      (entry) => entry.method === "Projects.GetCanvas",
    ).length;
    await act(async () => {
      await harness
        .getSlot()
        .versionSwitchFlow.onRequestSwitchVersion("node-1", harness.ver2, true, {
          basis: { revision: 5, wire_signature: "[]" },
          preview: null,
          versionNumber: 2,
        });
    });
    expect(
      harness.backend.calls.filter((entry) => entry.method === "Nodes.SelectNodeVersionWithConfig"),
    ).toEqual([
      { method: "Nodes.SelectNodeVersionWithConfig", args: ["node-1", "ver-2", true, 5, "[]"] },
    ]);
    await waitFor(() => Boolean(view.queryTestID("config-apply-notice")), "switch version toast");
    const reloadsAfterSwitch = harness.backend.calls.filter(
      (entry) => entry.method === "Projects.GetCanvas",
    ).length;
    expect(reloadsAfterSwitch).toBeGreaterThan(reloadsBeforeStale);

    await click(view.byTestID("undo-config-apply"));
    await waitFor(() => !view.queryTestID("config-apply-notice"), "stale toast dismissed");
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
    await waitFor(() => Boolean(view.queryTestID("config-apply-notice")), "prompt toast");
    await click(view.byTestID("undo-config-apply"));
    await waitFor(() => !view.queryTestID("config-apply-notice"), "prompt toast dismissed");
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes("已恢复，跳过 1 条失效连线") ?? false,
      "backend partial notice",
    );
    expect(harness.backend.calls.filter((entry) => entry.method === "Undo.UndoCommand")).toEqual([
      { method: "Undo.UndoCommand", args: ["project", "cmd-ver-1"] },
      { method: "Undo.UndoCommand", args: ["project", "cmd-switch-1"] },
      { method: "Undo.UndoCommand", args: ["project", "cmd-prompt-1"] },
    ]);
    expect(
      harness.backend.calls.filter(
        (entry) => entry.method === "Undo.Undo",
      ),
    ).toEqual([]);
  });

  test("uses distinct copy for combined version switch vs config-only and saved prompt receipts and updates live on locale switch", async () => {
    const undoResults: UndoResult[] = [
      {
        applied: true,
        command_id: "cmd-ver-1",
        state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
      },
      {
        applied: true,
        command_id: "cmd-switch-1",
        state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
      },
      {
        applied: true,
        command_id: "cmd-prompt-1",
        state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
      },
    ];
    const harness = mountCanvasWithUndo({
      applyVersionUndo: { id: "cmd-ver-1" },
      switchVersionUndo: { id: "cmd-switch-1" },
      promptUndo: { id: "cmd-prompt-1" },
      undoHandler: () => undoResults.shift()!,
    });
    const view = await harness.ready();

    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    await waitFor(
      () =>
        view.queryTestID("config-apply-notice")?.textContent?.includes("已应用 V2 配置") ?? false,
      "config-only receipt",
    );
    expect(view.byTestID("undo-config-apply").getAttribute("aria-label")).toBe("撤销配置覆盖");
    await click(view.byTestID("undo-config-apply"));
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("已撤销本次应用") ?? false,
      "config-only undo notice",
    );

    await act(async () => {
      await harness.getSlot().versionSwitchFlow.onRequestSwitchVersion("node-1", harness.ver2, true, {
        basis: { revision: 5, wire_signature: "[]" },
        preview: null,
        versionNumber: 2,
      });
    });
    await waitFor(
      () =>
        view
          .queryTestID("config-apply-notice")
          ?.textContent?.includes("已切换至 V2 并应用配置") ?? false,
      "switch receipt",
    );
    expect(view.byTestID("undo-config-apply").getAttribute("aria-label")).toBe(
      "撤销版本切换与配置应用",
    );
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("config-apply-notice").textContent).toContain(
      "Switched to V2 and applied config",
    );
    expect(view.byTestID("undo-config-apply").getAttribute("aria-label")).toBe(
      "Undo version switch and config application",
    );
    await click(view.byTestID("undo-config-apply"));
    await waitFor(
      () =>
        view
          .queryTestID("canvas-notice")
          ?.textContent?.includes("Undid version switch and config application") ?? false,
      "switch undo notice",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    await act(async () => {
      await harness.getSlot().applyLibraryPrompt(savedPrompt, "node-1");
    });
    await waitFor(
      () =>
        view
          .queryTestID("config-apply-notice")
          ?.textContent?.includes("已应用提示词「测试提示词」") ?? false,
      "saved prompt receipt",
    );
    expect(view.byTestID("undo-config-apply").getAttribute("aria-label")).toBe("撤销配置覆盖");
    await click(view.byTestID("undo-config-apply"));
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("已撤销本次应用") ?? false,
      "saved prompt undo notice",
    );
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
    await waitFor(() => Boolean(view.queryTestID("config-apply-notice")), "no-op toast");
    expect(view.byTestID("config-apply-notice").textContent).toContain("当前配置已与 V2 一致");
    expect(view.queryTestID("undo-config-apply")).toBeNull();
    await click(document.querySelector<HTMLButtonElement>('[aria-label="关闭应用提示"]')!);
    await waitFor(() => !view.queryTestID("config-apply-notice"), "no-op toast dismissed");
    expect(
      harness.backend.calls.filter((entry) => entry.method.startsWith("Undo.")),
    ).toEqual([]);
  });

  test("manages receipt TTL pause/resume on hover and focus, resets on replacement, and keeps cancel silent", async () => {
    const anchors: Array<SelectedNodeAnchor | null> = [];
    const undoA = Promise.withResolvers<UndoResult>();
    const harness = mountCanvasWithUndo({
      applyVersionUndo: { id: "cmd-ver-1" },
      configPrompt: "已有提示词",
      onSelectionAnchorChange: (anchor) => anchors.push(anchor),
      undoHandler: () => undoA.promise,
    });
    const view = await harness.ready();
    const feedbackEl = view.byTestID("canvas-bottom-feedback");
    feedbackEl.getBoundingClientRect = () =>
      ({ height: feedbackEl.childElementCount > 0 ? 42 : 0 }) as DOMRect;
    await act(async () => {
      harness.getSlot().setConfigurationNode("node-1");
    });
    await flushMicrotasks(2);

    const clock = installFakeClock();
    let applyPromise!: Promise<unknown>;
    await act(async () => {
      applyPromise = harness.getSlot().applyVersionConfig("node-1", "ver-2");
      await Promise.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("config-overwrite-dialog")), "confirm dialog");
    await click(view.byTestID("config-overwrite-confirm"));
    await act(async () => {
      await applyPromise;
    });
    await waitFor(() => Boolean(view.queryTestID("config-apply-notice")), "receipt shown");
    await flushMicrotasks(2);
    expect(anchors.some((item) => item?.bottomHudInset === computeCanvasBottomHudInset(42))).toBe(
      true,
    );

    // 悬停暂停计时只切换 animationPlayState、不重写 animationDelay，移出恢复剩余时间
    const ttlFill = () =>
      view.byTestID("config-apply-ttl").firstElementChild as HTMLElement;
    expect(ttlFill().style.animationDelay).toBe("");
    expect(ttlFill().style.animationPlayState).toBe("running");

    await clock.advance(3000);
    expect(view.queryTestID("config-apply-notice")).not.toBeNull();
    await dispatchPointer(view.byTestID("config-apply-notice"), "pointerover");
    expect(ttlFill().style.animationPlayState).toBe("paused");
    expect(ttlFill().style.animationDelay).toBe("");
    await clock.advance(5000);
    expect(view.queryTestID("config-apply-notice")).not.toBeNull();
    await dispatchPointer(view.byTestID("config-apply-notice"), "pointerout", {
      relatedTarget: document.body,
    });
    expect(ttlFill().style.animationPlayState).toBe("running");
    expect(ttlFill().style.animationDelay).toBe("");
    await clock.advance(2500);
    expect(view.queryTestID("config-apply-notice")).not.toBeNull();
    await clock.advance(550);
    expect(view.byTestID("config-apply-notice").dataset.exiting).toBe("true");
    expect(view.byTestID("config-apply-notice").className).toContain("pointer-events-none");
    // 淡出期间不接受悬停恢复，220ms 淡出完成后卸载
    await dispatchPointer(view.byTestID("config-apply-notice"), "pointerover");
    await clock.advance(250);
    expect(view.queryTestID("config-apply-notice")).toBeNull();

    // 键盘聚焦与内部换焦保持暂停，取消覆盖确认框完全静默且不清除既有回执
    let apply2!: Promise<unknown>;
    await act(async () => {
      apply2 = harness.getSlot().applyVersionConfig("node-1", "ver-2");
      await Promise.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("config-overwrite-dialog")), "confirm 2");
    await click(view.byTestID("config-overwrite-confirm"));
    await act(async () => {
      await apply2;
    });
    const notice2 = view.byTestID("config-apply-notice");
    const undoBtn = view.byTestID("undo-config-apply");
    const closeBtn = document.querySelector<HTMLButtonElement>('[aria-label="关闭应用提示"]')!;
    await act(async () => {
      undoBtn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    await clock.advance(5500);
    expect(view.queryTestID("config-apply-notice")).not.toBeNull();
    await act(async () => {
      undoBtn.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: closeBtn }));
      closeBtn.dispatchEvent(new FocusEvent("focusin", { bubbles: true, relatedTarget: undoBtn }));
    });
    await clock.advance(5500);
    expect(view.queryTestID("config-apply-notice")).not.toBeNull();

    // 取消确认框静默且保留旧回执
    let cancelledApply!: Promise<unknown>;
    await act(async () => {
      cancelledApply = harness.getSlot().applyVersionConfig("node-1", "ver-2");
      await Promise.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("config-overwrite-dialog")), "confirm cancel");
    await click(view.byTestID("config-overwrite-cancel"));
    await act(async () => {
      await cancelledApply;
    });
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(view.queryTestID("version-apply-error")).toBeNull();
    expect(view.queryTestID("config-apply-notice")).toBe(notice2);

    // 迟到的旧撤销回调不误清后续替换的新回执，且点击撤销立即清除回执
    await act(async () => {
      closeBtn.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    });
    await click(undoBtn);
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    let apply3!: Promise<unknown>;
    await act(async () => {
      apply3 = harness.getSlot().applyVersionConfig("node-1", "ver-2");
      await Promise.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("config-overwrite-dialog")), "confirm 3");
    await click(view.byTestID("config-overwrite-confirm"));
    await act(async () => {
      await apply3;
    });
    undoA.resolve({
      applied: true,
      command_id: "cmd-ver-1",
      state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("config-apply-notice")).not.toBeNull();
  });

  test("handles write-failed and reload-failed in independent error slot with guarded retry and viewer handoff", async () => {
    let applyFailure: Error | null = new Error('kurobako_err:{"code":"node_locked"}');
    let reloadFailure: Error | null = null;
    const harness = mountCanvasWithUndo({
      applyVersionUndo: { id: "cmd-ver-2" },
      applyError: () => applyFailure,
      reloadError: () => reloadFailure,
      undoHandler: () => ({
        applied: true,
        command_id: "cmd-ver-2",
        state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
      }),
    });
    const view = await harness.ready();

    // 终态 A：写入失败展示独立可关闭错误，且不被普通 showNotice 清空
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    expect(view.byTestID("version-apply-error").getAttribute("role")).toBe("alert");
    expect(view.byTestID("version-apply-error").textContent).toContain("节点存在未结束的生成任务");
    await act(async () => {
      harness.getSlot().showNotice("普通画布提示");
    });
    expect(view.byTestID("version-apply-error").textContent).toContain("节点存在未结束的生成任务");
    expect(view.byTestID("canvas-notice").textContent).toContain("普通画布提示");
    await click(view.byTestID("dismiss-version-apply-error"));
    expect(view.queryTestID("version-apply-error")).toBeNull();

    // 终态 B：重读失败不提前发成功胶囊，提供受在途锁保护的重试与直接撤销
    applyFailure = null;
    reloadFailure = new Error('kurobako_err:{"code":"project_not_found"}');
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    expect(view.byTestID("version-apply-error").textContent).toContain("配置已写入，但画布重读失败");
    expect(view.queryTestID("undo-version-apply-reload")).not.toBeNull();

    const reloadGate = Promise.withResolvers<unknown>();
    harness.setGetCanvasHandler(() => reloadGate.promise);
    const retryBtn = view.byTestID<HTMLButtonElement>("retry-version-apply-reload");
    await click(retryBtn);
    expect(retryBtn.disabled).toBe(true);
    expect(retryBtn.getAttribute("aria-busy")).toBe("true");
    await click(retryBtn);
    reloadGate.resolve({ project: makeProject(), nodes: [] });
    await flushMicrotasks(2);
    expect(view.queryTestID("version-apply-error")).toBeNull();
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");
    await click(document.querySelector<HTMLButtonElement>('[aria-label="关闭应用提示"]')!);

    // 重读失败重试期间若错误已被新失败替换或关闭，迟到重读结果不覆盖新错误也不补发旧回执
    harness.setGetCanvasHandler(undefined);
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    const staleReloadGate = Promise.withResolvers<unknown>();
    harness.setGetCanvasHandler(() => staleReloadGate.promise);
    await click(view.byTestID("retry-version-apply-reload"));
    await click(view.byTestID("dismiss-version-apply-error"));
    expect(view.queryTestID("version-apply-error")).toBeNull();
    staleReloadGate.resolve({ project: makeProject(), nodes: [] });
    await flushMicrotasks(2);
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    expect(view.queryTestID("version-apply-error")).toBeNull();

    // 重读失败直接撤销
    harness.setGetCanvasHandler(undefined);
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    reloadFailure = null;
    await click(view.byTestID("undo-version-apply-reload"));
    await waitFor(() => !view.queryTestID("version-apply-error"), "reload error undone");
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    expect(view.byTestID("canvas-notice").textContent).toContain("已撤销本次应用");

    // 大查看器打开时隐藏画布态回执，查看器内 3.2s 行内文案淡出不影响画布侧 6s 回执在关闭后承接剩余 TTL
    const clock = installFakeClock();
    await act(async () => {
      harness.getSlot().setViewer({
        nodeID: "node-1",
        source: "project-asset",
        assetID: "asset-v2",
        kind: "image",
        media: makeMediaPreview({
          name: "v2.png",
          mime_type: "image/png",
          media_url: "/v2.png",
          size_bytes: 10,
          width: 100,
          height: 100,
          duration_ms: 0,
          has_metadata: true,
        }),
        metadataOpen: true,
        versionID: "ver-2",
      });
    });
    await flushMicrotasks(2);
    await click(view.byTestID("viewer-apply-config"));
    await flushMicrotasks(2);
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    expect(view.byTestID("viewer-apply-feedback").textContent).toBe("已应用配置");
    expect(view.queryTestID("viewer-apply-undo")).not.toBeNull();
    await clock.advance(3300);
    expect(view.queryTestID("viewer-apply-feedback")).toBeNull();
    expect(view.queryTestID("viewer-apply-undo")).not.toBeNull();
    await act(async () => {
      harness.getSlot().setViewer(null);
    });
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");
    const handoffFill = view.byTestID("config-apply-ttl").firstElementChild as HTMLElement;
    expect(handoffFill.style.animationDelay).toBe("-3300ms");
    await dispatchPointer(view.byTestID("config-apply-notice"), "pointerover");
    expect(handoffFill.style.animationDelay).toBe("-3300ms");
    expect(handoffFill.style.animationPlayState).toBe("paused");
    await dispatchPointer(view.byTestID("config-apply-notice"), "pointerout", {
      relatedTarget: document.body,
    });
    await clock.advance(2800);
    expect(view.byTestID("config-apply-notice").dataset.exiting).toBe("true");
    await clock.advance(250);
    expect(view.queryTestID("config-apply-notice")).toBeNull();
  });

  test("auto-dismisses no-op receipt at 3200ms without requiring an undo command", async () => {
    const harness = mountCanvasWithUndo({
      applyVersionUndo: {},
      undoHandler: () => ({
        applied: false,
        state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
      }),
    });
    const view = await harness.ready();
    const clock = installFakeClock();

    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    expect(view.byTestID("config-apply-notice").textContent).toContain("当前配置已与 V2 一致");
    expect(view.queryTestID("undo-config-apply")).toBeNull();
    await clock.advance(3100);
    expect(view.queryTestID("config-apply-notice")).not.toBeNull();
    await clock.advance(150);
    expect(view.byTestID("config-apply-notice").dataset.exiting).toBe("true");
    await clock.advance(250);
    expect(view.queryTestID("config-apply-notice")).toBeNull();
  });

  test("keeps cross-node reload-failed error when another node succeeds and prevents late V1 reload from overwriting V2 receipt", async () => {
    let reloadErrForNextCall: Error | null = null;
    const harness = mountCanvasWithUndo({
      extraNodes: true,
      applyVersionUndo: { id: "cmd-cross" },
      switchVersionUndo: { id: "cmd-switch-v2" },
      reloadError: () => reloadErrForNextCall,
      undoHandler: () => ({
        applied: true,
        command_id: "cmd-cross",
        state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
      }),
    });
    const view = await harness.ready();

    // 节点 1 处于 reload-failed，节点 2 应用成功不得清除节点 1 的恢复入口；
    // 节点 1 重读恢复成功后清除错误槽，但不得用节点 1 的旧回执覆盖节点 2 的 V2 回执
    reloadErrForNextCall = new Error('kurobako_err:{"code":"node_not_found"}');
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-1");
    });
    expect(view.byTestID("version-apply-error").textContent).toContain("节点已不存在");
    reloadErrForNextCall = null;
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-2", "ver-2-2");
    });
    expect(view.byTestID("version-apply-error").textContent).toContain("节点已不存在");
    expect(view.queryTestID("retry-version-apply-reload")).not.toBeNull();
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");

    await click(view.byTestID("retry-version-apply-reload"));
    await flushMicrotasks(2);
    expect(view.queryTestID("version-apply-error")).toBeNull();
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");

    // V1 先提交但慢重读，V2 后提交且快重读，最终仅保留 V2 回执（V1 迟到完成或迟到失败均不破坏 V2）
    const slowGate = Promise.withResolvers<unknown>();
    const fastGate = Promise.withResolvers<unknown>();
    let canvasCall = 0;
    harness.setGetCanvasHandler(() => {
      canvasCall += 1;
      return canvasCall === 1 ? slowGate.promise : fastGate.promise;
    });
    let apply1!: Promise<unknown>;
    let apply2!: Promise<unknown>;
    await act(async () => {
      apply1 = harness.getSlot().applyVersionConfig("node-1", "ver-1");
    });
    await flushMicrotasks(2);
    await act(async () => {
      apply2 = harness.getSlot().applyVersionConfig("node-2", "ver-2-2");
    });
    await flushMicrotasks(2);
    fastGate.resolve({ project: makeProject(), nodes: [] });
    await act(async () => {
      await apply2;
    });
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");

    slowGate.resolve({ project: makeProject(), nodes: [] });
    await act(async () => {
      await apply1;
    });
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");

    // 节点 1 慢重读晚于节点 2 提交并失败时，节点 2 合并回执保持可见，同时保留节点 1 的重读/撤销恢复入口；
    // 同一节点（节点 2）上更旧 commitSeq 的 reload-failed 则必须被拦截
    const slowFailGate = Promise.withResolvers<unknown>();
    const fastOkGate = Promise.withResolvers<unknown>();
    canvasCall = 0;
    harness.setGetCanvasHandler(() => {
      canvasCall += 1;
      return canvasCall === 1 ? slowFailGate.promise : fastOkGate.promise;
    });
    let apply3!: Promise<unknown>;
    let apply4!: Promise<unknown>;
    await act(async () => {
      apply3 = harness.getSlot().applyVersionConfig("node-1", "ver-1");
    });
    await flushMicrotasks(2);
    await act(async () => {
      apply4 = harness.getSlot().applyVersionConfig("node-2", "ver-2-2");
    });
    await flushMicrotasks(2);
    fastOkGate.resolve({ project: makeProject(), nodes: [] });
    await act(async () => {
      await apply4;
    });
    slowFailGate.reject(new Error('kurobako_err:{"code":"config_revision_conflict"}'));
    await act(async () => {
      await apply3;
    });
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");
    expect(view.byTestID("version-apply-error").textContent).toContain("节点配置已更新，请重新提交");
    expect(view.queryTestID("retry-version-apply-reload")).not.toBeNull();
    expect(view.queryTestID("undo-version-apply-reload")).not.toBeNull();

    const slowNode2FailGate = Promise.withResolvers<unknown>();
    const fastNode2OkGate = Promise.withResolvers<unknown>();
    canvasCall = 0;
    harness.setGetCanvasHandler(() => {
      canvasCall += 1;
      return canvasCall === 1 ? slowNode2FailGate.promise : fastNode2OkGate.promise;
    });
    let applyOldNode2!: Promise<unknown>;
    let switchNewNode2!: Promise<unknown>;
    await act(async () => {
      applyOldNode2 = harness.getSlot().applyVersionConfig("node-2", "ver-2-1");
    });
    await flushMicrotasks(2);
    await act(async () => {
      switchNewNode2 = harness
        .getSlot()
        .versionSwitchFlow.onRequestSwitchVersion(
          "node-2",
          makeVersion({ id: "ver-2-2", node_id: "node-2", version_number: 2 }),
          true,
        );
    });
    await flushMicrotasks(2);
    fastNode2OkGate.resolve({ project: makeProject(), nodes: [] });
    await act(async () => {
      await switchNewNode2;
    });
    slowNode2FailGate.reject(new Error('kurobako_err:{"code":"node_locked"}'));
    await act(async () => {
      await applyOldNode2;
    });
    expect(view.byTestID("version-apply-error").textContent).toContain("节点配置已更新，请重新提交");
    expect(view.byTestID("version-apply-error").textContent).not.toContain("节点存在未结束的生成任务");
    expect(view.byTestID("config-apply-notice").textContent).toContain("已切换至 V2 并应用配置");
  });

  test("dismisses receipt immediately on undo click even before IPC settles or fails, and skips exit fade under reduced motion", async () => {
    const undoGate = Promise.withResolvers<UndoResult>();
    const harness = mountCanvasWithUndo({
      applyVersionUndo: { id: "cmd-imm" },
      undoHandler: () => undoGate.promise,
    });
    const view = await harness.ready();
    const clock = installFakeClock();

    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    expect(view.queryTestID("config-apply-notice")).not.toBeNull();

    // 点击撤销后立即清除回执（即使后端 IPC 尚未返回），IPC 失败后报错且不保留已失效回执
    await click(view.byTestID("undo-config-apply"));
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    undoGate.reject(new Error('kurobako_err:{"code":"undo_target_changed"}'));
    await flushMicrotasks(2);
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    expect(view.byTestID("canvas-error").textContent).toContain("节点当前状态已变更，无法撤销");

    // 淡出期若新回执到达直接替换并重新计时
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    await clock.advance(6050);
    expect(view.byTestID("config-apply-notice").dataset.exiting).toBe("true");
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    expect(view.byTestID("config-apply-notice").dataset.exiting).toBeUndefined();

    // 减弱动态效果下到期零时长直接卸载
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      await act(async () => {
        await harness.getSlot().applyVersionConfig("node-1", "ver-2");
      });
      await clock.advance(6050);
      expect(view.queryTestID("config-apply-notice")).toBeNull();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
