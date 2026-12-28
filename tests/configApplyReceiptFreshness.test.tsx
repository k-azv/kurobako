import { act } from "react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { CanvasOverlaySlotProps } from "@/components/shared/workspaceContracts";
import { Canvas } from "@/features/canvas/Canvas";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { UndoResult } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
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

interface ReceiptHarnessOptions {
  applyUndoID?: () => string | undefined;
  stateHandler?: () => unknown;
  undoHandler?: (projectID: string, commandID: string) => UndoResult | Promise<UndoResult>;
  redoHandler?: (projectID: string) => UndoResult | Promise<UndoResult>;
  reloadError?: () => Error | null;
}

function mountReceiptCanvas(options: ReceiptHarnessOptions = {}) {
  const project = makeProject();
  const node = makeNode({
    id: "node-1",
    type: "video",
    name: "主图节点",
    selected_version_id: "ver-1",
    version_count: 2,
  });
  const ver1 = makeVersion({ id: "ver-1", node_id: "node-1", version_number: 1, selected: true });
  const ver2 = makeVersion({ id: "ver-2", node_id: "node-1", version_number: 2, selected: false });
  const config = makeConfig({
    revision: 5,
    expected_revision: 5,
    input_mode: "reference",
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
  const canvasNodes = [makeCanvasNode({ node })];
  let getCanvasHandler: (() => Promise<unknown>) | undefined;
  let headCommandID = "";

  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    configs: { "node-1": config },
    handle: async (method, args) => {
      switch (method) {
        case "Generation.ListModels":
          return [model];
        case "Nodes.ListNodeVersions":
          return [ver1, ver2];
        case "Nodes.GetNodeConfig":
          return structuredClone(config);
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
          const undoID = options.applyUndoID ? options.applyUndoID() : "cmd-apply";
          if (undoID) headCommandID = undoID;
          return makeApplyVersionResult(
            makeConfig({ revision: 6, prompt: "新提示词" }),
            undoID ? { undo_command_id: undoID } : {},
          );
        }
        case "Undo.State": {
          const handled = options.stateHandler?.();
          if (handled !== undefined) return handled;
          return {
            project_id: project.id,
            can_undo: Boolean(headCommandID),
            depth: headCommandID ? 1 : 0,
            can_redo: false,
            redo_depth: 0,
            ...(headCommandID ? { head_command_id: headCommandID } : {}),
          };
        }
        case "Undo.UndoCommand":
          if (!options.undoHandler) throw new Error("unexpected Undo.UndoCommand");
          return options.undoHandler(String(args[0]), String(args[1]));
        case "Undo.Redo":
          if (!options.redoHandler) throw new Error("unexpected Undo.Redo");
          return options.redoHandler(String(args[0]));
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
                ? (versionID) =>
                    nextSlot.applyVersionConfig(nextSlot.viewer!.nodeID!, versionID)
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
    projectID: project.id,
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

function applyConfigOnNode1(harness: ReturnType<typeof mountReceiptCanvas>): Promise<unknown> {
  return harness.getSlot().applyVersionConfig("node-1", "ver-2");
}

const receiptState = (headCommandID?: string) => ({
  project_id: "project",
  can_undo: Boolean(headCommandID),
  depth: headCommandID ? 1 : 0,
  can_redo: false,
  redo_depth: 0,
  ...(headCommandID ? { head_command_id: headCommandID } : {}),
});

describe("config application receipt stack-head freshness", () => {
  test("rejects stale slow-reload receipts until the backend head matches the command", async () => {
    const harness = mountReceiptCanvas();
    const view = await harness.ready();
    const slowGate = Promise.withResolvers<unknown>();
    let reloads = 0;
    harness.setGetCanvasHandler(() => {
      reloads += 1;
      return slowGate.promise;
    });

    let slowApply!: Promise<unknown>;
    await act(async () => {
      slowApply = applyConfigOnNode1(harness);
      await Promise.resolve();
    });
    await waitFor(() => reloads === 1, "slow reload started");
    harness.setHeadCommandID("cmd-newer");
    slowGate.resolve({ project: makeProject(), nodes: [] });
    await act(async () => {
      await slowApply;
    });
    await flushMicrotasks(3);
    expect(view.queryTestID("config-apply-notice")).toBeNull();

    harness.setGetCanvasHandler(undefined);
    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    await waitFor(
      () => Boolean(view.queryTestID("config-apply-notice")),
      "verified receipt installed",
    );
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");
  });

  test("re-verifies head on reload-failed recovery and never resurfaces stale pending receipts", async () => {
    let reloadFailure: Error | null = null;
    const undoResults: UndoResult[] = [];
    const harness = mountReceiptCanvas({
      reloadError: () => reloadFailure,
      undoHandler: () => undoResults.shift()!,
    });
    const view = await harness.ready();

    reloadFailure = new Error('kurobako_err:{"code":"node_not_found"}');
    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    expect(view.queryTestID("retry-version-apply-reload")).not.toBeNull();

    reloadFailure = null;
    harness.setHeadCommandID("cmd-apply");
    await click(view.byTestID("retry-version-apply-reload"));
    await waitFor(
      () => Boolean(view.queryTestID("config-apply-notice")),
      "verified pending receipt installed after retry",
    );
    expect(view.byTestID("config-apply-notice").textContent).toContain("已应用 V2 配置");

    harness.setHeadCommandID("cmd-cleared");
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "undo",
        kind: "updated",
        id: harness.projectID,
      });
    });
    await waitFor(
      () => view.queryTestID("config-apply-notice") === null,
      "previous receipt cleared before next apply",
    );

    reloadFailure = new Error('kurobako_err:{"code":"node_not_found"}');
    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    reloadFailure = null;
    harness.setHeadCommandID("cmd-newer");
    await click(view.byTestID("retry-version-apply-reload"));
    await waitFor(
      () => view.queryTestID("version-apply-error") === null,
      "reload error cleared",
    );
    await flushMicrotasks(3);
    expect(view.queryTestID("config-apply-notice")).toBeNull();

    reloadFailure = new Error('kurobako_err:{"code":"node_not_found"}');
    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    harness.setHeadCommandID("cmd-newer");
    reloadFailure = null;
    undoResults.push({
      applied: false,
      notice_code: "superseded_by_newer_edit",
      state: receiptState("cmd-newer"),
    });
    await click(view.byTestID("undo-version-apply-reload"));
    await waitFor(
      () =>
        view
          .queryTestID("canvas-notice")
          ?.textContent?.includes("已有更新操作，无法撤销本次应用") ?? false,
      "pending receipt undo still reports backend stale notice",
    );
    expect(
      harness.backend.calls.filter((entry) => entry.method === "Undo.UndoCommand"),
    ).toEqual([{ method: "Undo.UndoCommand", args: ["project", "cmd-apply"] }]);
  });

  test("dismisses active receipt and viewer inline undo when the undo stack head changes", async () => {
    const harness = mountReceiptCanvas();
    const view = await harness.ready();

    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    await waitFor(
      () => Boolean(view.queryTestID("config-apply-notice")),
      "active receipt visible",
    );
    await act(async () => {
      harness.getSlot().setViewer({
        nodeID: "node-1",
        source: "project-asset",
        assetID: "asset-v2",
        kind: "video",
        media: makeMediaPreview({
          name: "v2.mp4",
          mime_type: "video/mp4",
          media_url: "/v2.mp4",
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
    await waitFor(
      () => Boolean(view.queryTestID("viewer-apply-undo")),
      "viewer inline receipt undo visible",
    );

    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "node",
        kind: "updated",
        id: "node-1",
      });
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-apply-undo")).not.toBeNull();

    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "undo",
        kind: "updated",
        id: harness.projectID,
      });
    });
    await flushMicrotasks(3);
    expect(view.queryTestID("viewer-apply-undo")).not.toBeNull();

    harness.setHeadCommandID("cmd-newer");
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "undo",
        kind: "updated",
        id: harness.projectID,
      });
    });
    await waitFor(
      () => view.queryTestID("viewer-apply-undo") === null,
      "viewer inline undo dismissed on head mismatch",
    );
    await act(async () => {
      harness.getSlot().setViewer(null);
    });
    expect(view.queryTestID("config-apply-notice")).toBeNull();
  });

  test("ignores out-of-order State snapshots and re-checks after undo events during in-flight verification", async () => {
    let applyID = "cmd-2";
    type Deferred = ReturnType<typeof Promise.withResolvers<unknown>>;
    const stateQueue: Deferred[] = [];
    const harness = mountReceiptCanvas({
      applyUndoID: () => applyID,
      stateHandler: () => stateQueue.shift()?.promise,
    });
    const view = await harness.ready();
    const stateCalls = () =>
      harness.backend.calls.filter((entry) => entry.method === "Undo.State").length;

    const firstState = Promise.withResolvers<unknown>();
    stateQueue.push(firstState);
    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    await waitFor(() => stateCalls() === 1, "install verification started");
    const secondState = Promise.withResolvers<unknown>();
    stateQueue.push(secondState);
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "undo",
        kind: "updated",
        id: harness.projectID,
      });
    });
    await waitFor(() => stateCalls() === 2, "event verification started");

    await act(async () => {
      secondState.resolve(receiptState("cmd-2"));
      await Promise.resolve();
    });
    await waitFor(
      () => Boolean(view.queryTestID("config-apply-notice")),
      "newer verification installs receipt",
    );
    await act(async () => {
      firstState.resolve(receiptState("cmd-stale"));
      await Promise.resolve();
    });
    await flushMicrotasks(3);
    expect(view.queryTestID("config-apply-notice")).not.toBeNull();

    harness.setHeadCommandID("cmd-cleared");
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "undo",
        kind: "updated",
        id: harness.projectID,
      });
    });
    await waitFor(
      () => view.queryTestID("config-apply-notice") === null,
      "previous active receipt cleared",
    );

    applyID = "cmd-3";
    const oldSnapshot = Promise.withResolvers<unknown>();
    stateQueue.push(oldSnapshot);
    const callsBeforeSecondApply = stateCalls();
    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    await waitFor(
      () => stateCalls() === callsBeforeSecondApply + 1,
      "second install verification started",
    );
    const freshSnapshot = Promise.withResolvers<unknown>();
    stateQueue.push(freshSnapshot);
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "undo",
        kind: "updated",
        id: harness.projectID,
      });
    });
    await waitFor(
      () => stateCalls() === callsBeforeSecondApply + 2,
      "re-query verification started",
    );

    await act(async () => {
      oldSnapshot.resolve(receiptState("cmd-3"));
      await Promise.resolve();
    });
    await flushMicrotasks(3);
    expect(view.queryTestID("config-apply-notice")).toBeNull();

    await act(async () => {
      freshSnapshot.resolve(receiptState("cmd-4"));
      await Promise.resolve();
    });
    await waitFor(
      () => view.queryTestID("config-apply-notice") === null,
      "stale pending receipt never installed",
    );
    expect(stateCalls()).toBe(callsBeforeSecondApply + 2);
  });

  test("fails closed and clears the active receipt when undo-event State verification throws", async () => {
    let failState = false;
    const harness = mountReceiptCanvas({
      stateHandler: () => {
        if (failState) throw new Error("state unavailable");
        return undefined;
      },
    });
    const view = await harness.ready();
    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    await waitFor(
      () => Boolean(view.queryTestID("config-apply-notice")),
      "active receipt visible",
    );

    failState = true;
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "undo",
        kind: "updated",
        id: harness.projectID,
      });
      await flushMicrotasks(3);
    });
    await waitFor(
      () => view.queryTestID("config-apply-notice") === null,
      "receipt cleared on State failure",
    );
  });

  test("re-runs redo shortcut after receipt undo and shows a clickable redo notice that opens config", async () => {
    const redoCalls: unknown[][] = [];
    const harness = mountReceiptCanvas({
      undoHandler: (_projectID, commandID) => ({
        applied: true,
        kind: "select_version_with_config",
        command_id: commandID,
        target_node_id: "node-1",
        opens_config: true,
        state: {
          project_id: "project",
          can_undo: false,
          depth: 0,
          can_redo: true,
          redo_depth: 1,
          next_redo_kind: "select_version_with_config",
        },
      }),
      redoHandler: (projectID) => {
        redoCalls.push([projectID]);
        return {
          applied: true,
          kind: "select_version_with_config",
          command_id: "cmd-apply",
          target_node_id: "node-1",
          opens_config: true,
          state: {
            project_id: "project",
            can_undo: true,
            depth: 1,
            can_redo: false,
            redo_depth: 0,
            head_command_id: "cmd-apply",
          },
        };
      },
    });
    const view = await harness.ready();
    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    await waitFor(
      () => Boolean(view.queryTestID("config-apply-notice")),
      "active receipt visible before redo loop",
    );

    await click(view.byTestID("undo-config-apply"));
    await waitFor(
      () => view.queryTestID("config-apply-notice") === null,
      "receipt dismissed after undo",
    );
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes("已撤销本次应用") ?? false,
      "receipt undo notice",
    );

    await pressKey(window, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(() => redoCalls.length === 1, "redo shortcut calls backend");
    expect(redoCalls[0]).toEqual(["project"]);
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes(
          "已重做：主图节点 · 切换版本并应用配置",
        ) ?? false,
      "redo summary notice",
    );
    const notice = view.byTestID<HTMLButtonElement>("canvas-notice");
    expect(notice.tagName).toBe("BUTTON");
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    expect(harness.getSlot().configurationNode).toBeNull();
    await click(notice);
    await waitFor(
      () => harness.getSlot().configurationNode === "node-1",
      "redo notice opens config per opens_config",
    );
    expect(view.queryTestID("canvas-notice")).toBeNull();
  });

  test("keeps in-flight receipt undo on UndoCommand and surfaces backend superseded notice", async () => {
    const undoGate = Promise.withResolvers<UndoResult>();
    const harness = mountReceiptCanvas({
      undoHandler: () => undoGate.promise,
    });
    const view = await harness.ready();
    await act(async () => {
      await applyConfigOnNode1(harness);
    });
    await waitFor(
      () => Boolean(view.queryTestID("config-apply-notice")),
      "active receipt visible",
    );

    await click(view.byTestID("undo-config-apply"));
    expect(view.queryTestID("config-apply-notice")).toBeNull();
    harness.setHeadCommandID("cmd-newer");
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "undo",
        kind: "updated",
        id: harness.projectID,
      });
    });
    await flushMicrotasks(2);
    undoGate.resolve({
      applied: false,
      notice_code: "superseded_by_newer_edit",
      state: receiptState("cmd-newer"),
    });
    await waitFor(
      () =>
        view
          .queryTestID("canvas-notice")
          ?.textContent?.includes("已有更新操作，无法撤销本次应用") ?? false,
      "backend superseded notice",
    );
    expect(
      harness.backend.calls.filter((entry) => entry.method === "Undo.UndoCommand"),
    ).toEqual([{ method: "Undo.UndoCommand", args: ["project", "cmd-apply"] }]);
    expect(harness.backend.calls.filter((entry) => entry.method === "Undo.Undo")).toEqual([]);
  });
});
