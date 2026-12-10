import { act } from "react";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { DraftApplyNotice } from "@/components/shared/DraftOverwriteDialog";
import type {
  CanvasOverlaySlotProps,
  SelectedNodeAnchor,
} from "@/components/shared/workspaceContracts";
import { MediaViewer } from "@/features/media/MediaViewer";
import { Canvas } from "@/features/canvas/Canvas";
import { computeCanvasBottomHudInset } from "@/lib/canvasHudLayout";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { ApplyVersionConfigResult, SavedPrompt, UndoResult } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, dispatchPointer, flushMicrotasks, render, waitFor } from "./helpers/dom";
import {
  makeApplyVersionResult,
  makeCanvasNode,
  makeDraft,
  makeInputMode,
  makeMediaPreview,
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

let restoreReceiptClock: (() => void) | undefined;
afterEach(() => {
  restoreReceiptClock?.();
  restoreReceiptClock = undefined;
});

function installReceiptClock() {
  const realSet = window.setTimeout;
  const realClear = window.clearTimeout;
  const realDateNow = Date.now;
  const pending = new Map<number, { dueAt: number; callback: () => void }>();
  let now = realDateNow();
  let nextID = 200_000;
  Date.now = () => now;
  window.setTimeout = ((fn: TimerHandler, ms = 0, ...args: unknown[]) => {
    if (typeof fn !== "function" || ms < 200) return realSet(fn, ms, ...args);
    const id = nextID++;
    pending.set(id, {
      dueAt: now + ms,
      callback: () => (fn as (...params: unknown[]) => void)(...args),
    });
    return id;
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) =>
    id !== undefined && pending.delete(id)
      ? undefined
      : realClear(id)) as typeof window.clearTimeout;
  restoreReceiptClock = () => {
    pending.clear();
    Date.now = realDateNow;
    window.setTimeout = realSet;
    window.clearTimeout = realClear;
  };
  return {
    advance: async (ms: number) => {
      now += ms;
      await act(async () => {
        for (const [id, entry] of [...pending.entries()].sort(
          (lhs, rhs) => lhs[1].dueAt - rhs[1].dueAt,
        )) {
          if (entry.dueAt <= now && pending.delete(id)) entry.callback();
        }
        await Promise.resolve();
      });
      await flushMicrotasks(1);
    },
  };
}

function mountCanvasWithUndo(options: {
  undoHandler: (
    projectID: string,
    scope: string,
    nodeID: string,
    commandID: string,
  ) => UndoResult | Promise<UndoResult>;
  applyVersionUndo?: { id?: string; scope?: string };
  applySkipped?: Partial<ApplyVersionConfigResult>;
  applyError?: () => Error | null;
  reloadError?: () => Error | null;
  draftPrompt?: string;
  switchVersionUndo?: { id?: string; scope?: string };
  promptUndo?: { id?: string; scope?: string };
  onSelectionAnchorChange?: (anchor: SelectedNodeAnchor | null) => void;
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
    prompt: options.draftPrompt ?? "",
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

  let getCanvasHandler: (() => Promise<unknown>) | undefined;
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
        case "Projects.GetCanvas": {
          if (getCanvasHandler) return getCanvasHandler();
          const reloadErr = options.reloadError?.();
          if (reloadErr) throw reloadErr;
          return { project, nodes: [makeCanvasNode({ node })] };
        }
        case "Nodes.ApplyVersionConfigToDraft": {
          const applyErr = options.applyError?.();
          if (applyErr) throw applyErr;
          return makeApplyVersionResult(makeDraft({ revision: 6, prompt: "新提示词" }), {
            ...options.applySkipped,
            ...(options.applyVersionUndo?.id
              ? { undo_command_id: options.applyVersionUndo.id }
              : {}),
            ...(options.applyVersionUndo?.scope
              ? { undo_scope: options.applyVersionUndo.scope }
              : {}),
          });
        }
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
            onApplyConfigToDraft={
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

describe("DraftApplyNotice", () => {
  test("renders applied label, countdown bar, skipped tooltip on hover/focus, and wires undo and dismiss actions", async () => {
    const onUndo = mock(() => {});
    const onDismiss = mock(() => {});
    const longSkipped = `已跳过 1 项已删除参考（${"超长参考图片名称".repeat(6)}）`;
    const view = await render(
      <DraftApplyNotice
        receipt={{
          id: "r-1",
          nodeID: "node",
          label: `已应用 V2 配置（${longSkipped}）`,
          skippedSummary: longSkipped,
          undoCommandID: "cmd-1",
        }}
        ttlMs={6000}
        onUndo={onUndo}
        onDismiss={onDismiss}
      />,
    );
    expect(view.byTestID("draft-apply-notice").textContent).toContain("已应用 V2 配置");
    expect(view.queryTestID("draft-apply-ttl")).not.toBeNull();
    const undoBtn = view.byTestID("undo-draft-apply");
    expect(undoBtn.getAttribute("aria-label")).toBe("撤销配置覆盖");

    const summary = view.byTestID("draft-apply-summary");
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
      <DraftApplyNotice
        receipt={{ nodeID: "node", label: "当前配置已与 V2 一致" }}
        ttlMs={3200}
        onUndo={onUndo}
        onDismiss={onDismiss}
      />,
    );
    expect(noUndoView.byTestID("draft-apply-notice").textContent).toContain("当前配置已与 V2 一致");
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
    expect(view.byTestID("canvas-bottom-feedback").contains(view.byTestID("draft-apply-notice"))).toBe(
      true,
    );
    expect(view.byTestID("draft-apply-notice").textContent).toContain("已应用 V2 配置");
    expect(view.queryTestID("canvas-notice")).toBeNull();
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
    expect(view.byTestID("draft-apply-notice").textContent).toContain("当前配置已与 V2 一致");
    expect(view.queryTestID("undo-draft-apply")).toBeNull();
    await click(document.querySelector<HTMLButtonElement>('[aria-label="关闭应用提示"]')!);
    await waitFor(() => !view.queryTestID("draft-apply-notice"), "no-op toast dismissed");
    expect(
      harness.backend.calls.filter((entry) => entry.method.startsWith("Undo.")),
    ).toEqual([]);
  });

  test("manages receipt TTL pause/resume on hover and focus, resets on replacement, and keeps cancel silent", async () => {
    const anchors: Array<SelectedNodeAnchor | null> = [];
    const undoA = Promise.withResolvers<UndoResult>();
    const harness = mountCanvasWithUndo({
      applyVersionUndo: { id: "cmd-ver-1", scope: "config" },
      draftPrompt: "已有提示词",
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

    const clock = installReceiptClock();
    let applyPromise!: Promise<unknown>;
    await act(async () => {
      applyPromise = harness.getSlot().applyVersionConfig("node-1", "ver-2");
      await Promise.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("draft-overwrite-dialog")), "confirm dialog");
    await click(view.byTestID("draft-overwrite-confirm"));
    await act(async () => {
      await applyPromise;
    });
    await waitFor(() => Boolean(view.queryTestID("draft-apply-notice")), "receipt shown");
    await flushMicrotasks(2);
    expect(anchors.some((item) => item?.bottomHudInset === computeCanvasBottomHudInset(42))).toBe(
      true,
    );

    // 悬停暂停计时，移出恢复剩余时间
    await clock.advance(3000);
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();
    await dispatchPointer(view.byTestID("draft-apply-notice"), "pointerover");
    await clock.advance(5000);
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();
    await dispatchPointer(view.byTestID("draft-apply-notice"), "pointerout", {
      relatedTarget: document.body,
    });
    await clock.advance(2500);
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();
    await clock.advance(600);
    expect(view.queryTestID("draft-apply-notice")).toBeNull();

    // 键盘聚焦与内部换焦保持暂停，取消覆盖确认框完全静默且不清除既有回执
    let apply2!: Promise<unknown>;
    await act(async () => {
      apply2 = harness.getSlot().applyVersionConfig("node-1", "ver-2");
      await Promise.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("draft-overwrite-dialog")), "confirm 2");
    await click(view.byTestID("draft-overwrite-confirm"));
    await act(async () => {
      await apply2;
    });
    const notice2 = view.byTestID("draft-apply-notice");
    const undoBtn = view.byTestID("undo-draft-apply");
    const closeBtn = document.querySelector<HTMLButtonElement>('[aria-label="关闭应用提示"]')!;
    await act(async () => {
      undoBtn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    await clock.advance(5500);
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();
    await act(async () => {
      undoBtn.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: closeBtn }));
      closeBtn.dispatchEvent(new FocusEvent("focusin", { bubbles: true, relatedTarget: undoBtn }));
    });
    await clock.advance(5500);
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();

    // 取消确认框静默且保留旧回执
    let cancelledApply!: Promise<unknown>;
    await act(async () => {
      cancelledApply = harness.getSlot().applyVersionConfig("node-1", "ver-2");
      await Promise.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("draft-overwrite-dialog")), "confirm cancel");
    await click(view.byTestID("draft-overwrite-cancel"));
    await act(async () => {
      await cancelledApply;
    });
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(view.queryTestID("version-apply-error")).toBeNull();
    expect(view.queryTestID("draft-apply-notice")).toBe(notice2);

    // 迟到的旧撤销回调不误清后续替换的新回执
    await act(async () => {
      closeBtn.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    });
    await click(undoBtn);
    let apply3!: Promise<unknown>;
    await act(async () => {
      apply3 = harness.getSlot().applyVersionConfig("node-1", "ver-2");
      await Promise.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("draft-overwrite-dialog")), "confirm 3");
    await click(view.byTestID("draft-overwrite-confirm"));
    await act(async () => {
      await apply3;
    });
    undoA.resolve({
      applied: true,
      scope: "config",
      command_id: "cmd-ver-1",
      state: { project_id: "project", can_undo: false, depth: 0 },
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();
  });

  test("handles write-failed and reload-failed in independent error slot with guarded retry and viewer handoff", async () => {
    let applyFailure: Error | null = new Error("写入配置失败");
    let reloadFailure: Error | null = null;
    const harness = mountCanvasWithUndo({
      applyVersionUndo: { id: "cmd-ver-2", scope: "config" },
      applyError: () => applyFailure,
      reloadError: () => reloadFailure,
      undoHandler: () => ({
        applied: true,
        scope: "config",
        command_id: "cmd-ver-2",
        state: { project_id: "project", can_undo: false, depth: 0 },
      }),
    });
    const view = await harness.ready();

    // 终态 A：写入失败展示独立可关闭错误，且不被普通 showNotice 清空
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    expect(view.queryTestID("draft-apply-notice")).toBeNull();
    expect(view.byTestID("version-apply-error").getAttribute("role")).toBe("alert");
    expect(view.byTestID("version-apply-error").textContent).toContain("写入配置失败");
    await act(async () => {
      harness.getSlot().showNotice("普通画布提示");
    });
    expect(view.byTestID("version-apply-error").textContent).toContain("写入配置失败");
    expect(view.byTestID("canvas-notice").textContent).toContain("普通画布提示");
    await click(view.byTestID("dismiss-version-apply-error"));
    expect(view.queryTestID("version-apply-error")).toBeNull();

    // 终态 B：重读失败不提前发成功胶囊，提供受在途锁保护的重试与直接撤销
    applyFailure = null;
    reloadFailure = new Error("画布连接超时");
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    expect(view.queryTestID("draft-apply-notice")).toBeNull();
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
    expect(view.byTestID("draft-apply-notice").textContent).toContain("已应用 V2 配置");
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
    expect(view.queryTestID("draft-apply-notice")).toBeNull();
    expect(view.queryTestID("version-apply-error")).toBeNull();

    // 重读失败直接撤销
    harness.setGetCanvasHandler(undefined);
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    reloadFailure = null;
    await click(view.byTestID("undo-version-apply-reload"));
    await waitFor(() => !view.queryTestID("version-apply-error"), "reload error undone");
    expect(view.queryTestID("draft-apply-notice")).toBeNull();
    expect(view.byTestID("canvas-notice").textContent).toContain("已撤销本次应用");

    // 大查看器打开时隐藏画布态回执，查看器内 3.2s 行内文案淡出不影响画布侧 6s 回执在关闭后承接剩余 TTL
    const clock = installReceiptClock();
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
    expect(view.queryTestID("draft-apply-notice")).toBeNull();
    expect(view.byTestID("viewer-apply-feedback").textContent).toBe("已应用配置");
    expect(view.queryTestID("viewer-apply-undo")).not.toBeNull();
    await clock.advance(3300);
    expect(view.queryTestID("viewer-apply-feedback")).toBeNull();
    expect(view.queryTestID("viewer-apply-undo")).not.toBeNull();
    await act(async () => {
      harness.getSlot().setViewer(null);
    });
    expect(view.byTestID("draft-apply-notice").textContent).toContain("已应用 V2 配置");
    await clock.advance(2800);
    expect(view.queryTestID("draft-apply-notice")).toBeNull();
  });

  test("auto-dismisses no-op receipt at 3200ms and clears active receipt after 300ms node change grace period", async () => {
    const harness = mountCanvasWithUndo({
      applyVersionUndo: {},
      undoHandler: () => ({
        applied: false,
        scope: "config",
        state: { project_id: "project", can_undo: false, depth: 0 },
      }),
    });
    const view = await harness.ready();
    const clock = installReceiptClock();

    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    expect(view.byTestID("draft-apply-notice").textContent).toContain("当前配置已与 V2 一致");
    expect(view.queryTestID("undo-draft-apply")).toBeNull();
    await clock.advance(3100);
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();
    await clock.advance(150);
    expect(view.queryTestID("draft-apply-notice")).toBeNull();

    // 300ms 宽限期内节点变更不误清回执，宽限期后节点配置保存清除回执
    await act(async () => {
      await harness.getSlot().applyVersionConfig("node-1", "ver-2");
    });
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();
    await act(async () => {
      harness.backend.emit("resourceChanged", { resource: "node", kind: "updated", id: "node-1" });
    });
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();

    await clock.advance(350);
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "node",
        kind: "updated",
        id: "other-node",
      });
    });
    expect(view.queryTestID("draft-apply-notice")).not.toBeNull();
    await act(async () => {
      harness.backend.emit("resourceChanged", { resource: "node", kind: "updated", id: "node-1" });
    });
    expect(view.queryTestID("draft-apply-notice")).toBeNull();
  });
});
