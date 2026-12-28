import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { TaskAbandonDialog } from "@/components/tasks/TaskAbandonDialog";
import { MediaViewer } from "@/features/media/MediaViewer";
import { MediaViewerGrid, buildViewerBatchGridItems } from "@/features/media/MediaViewerGrid";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveTaskUnit, type TaskActionController } from "@/lib/taskState";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, pressKey, render, waitFor } from "./helpers/dom";
import {
  makeBatchTaskMembers,
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(async () => {
  await cleanupDom();
  resetLocaleForTest();
});

function makeController(overrides: Partial<TaskActionController> = {}): TaskActionController {
  return {
    pendingUnitActions: {},
    unitActionErrors: {},
    unitActionNotices: {},
    onUnitAction: mock(() => {}),
    onDismissUnitFeedback: mock(() => {}),
    pendingMemberActions: {},
    memberActionErrors: {},
    memberActionNotices: {},
    onMemberAction: mock(() => {}),
    onDismissMemberFeedback: mock(() => {}),
    ...overrides,
  };
}

describe("MediaViewer grid flat batch retry and on-demand history", () => {
  test("renders toolbar retry_failed, per-member placeholder actions, and nodeAvailable gating", async () => {
    const settledMembers = makeBatchTaskMembers("b-grid", ["succeeded", "failed", "cancelled"], {
      node_id: "node-1",
      model_id: "img-model",
    });
    settledMembers[0] = {
      ...settledMembers[0]!,
      version_id: "v1",
      version_number: 1,
      output_asset_id: "a1",
    };
    const settledUnit = deriveTaskUnit(settledMembers);
    const v1 = makeVersion({
      id: "v1",
      node_id: "node-1",
      task_id: settledMembers[0]!.id,
      batch_id: "b-grid",
      batch_index: 0,
      version_number: 1,
      output_asset_id: "a1",
      selected: true,
      media: makeMediaPreview({ media_url: "https://media.test/v1.png" }),
    });
    const controller = makeController();
    const settledItems = buildViewerBatchGridItems([v1], settledUnit);
    const arbitrator = {
      registerPause: () => () => {},
      startPlayback: () => {},
      reportPlayback: () => {},
      finishPlayback: () => {},
      pauseAll: () => {},
    };
    const view = await render(
      <MediaViewerGrid
        kind="image"
        scope="batch"
        hasBatchScope
        batchUnit={settledUnit}
        batchItems={settledItems}
        allVersions={[v1]}
        previewVersionID="v1"
        selectedVersionID="v1"
        taskLocked={false}
        nodeAvailable
        taskControl={controller}
        canSelectVersion
        canBranchVersion
        switchingVersionID={null}
        branchingVersionID={null}
        arbitrator={arbitrator}
        onScopeChange={() => {}}
        onSelectVersion={() => {}}
        onOpenSingle={() => {}}
        onUseVersion={() => {}}
        onBranchVersion={() => {}}
      />,
    );
    await click(view.byTestID("viewer-grid-retry-failed-b-grid-0"));
    expect(controller.onUnitAction).toHaveBeenCalledWith("retry_failed", settledUnit);
    await click(view.byTestID("viewer-grid-candidate-action-retry-1"));
    expect(controller.onMemberAction).toHaveBeenCalledWith("retry", "b-grid-1");

    await view.rerender(
      <MediaViewerGrid
        kind="image"
        scope="batch"
        hasBatchScope
        batchUnit={settledUnit}
        batchItems={settledItems}
        allVersions={[v1]}
        previewVersionID="v1"
        selectedVersionID="v1"
        taskLocked={false}
        nodeAvailable={false}
        taskControl={controller}
        canSelectVersion
        canBranchVersion
        switchingVersionID={null}
        branchingVersionID={null}
        arbitrator={arbitrator}
        onScopeChange={() => {}}
        onSelectVersion={() => {}}
        onOpenSingle={() => {}}
        onUseVersion={() => {}}
        onBranchVersion={() => {}}
      />,
    );
    expect(view.queryTestID("viewer-grid-retry-failed-b-grid-0")).toBeNull();
    expect(view.queryTestID("viewer-grid-candidate-action-retry-1")).toBeNull();

    const activeMembers = makeBatchTaskMembers("b-act", ["succeeded", "uncertain"], {
      node_id: "node-1",
      model_id: "img-model",
    });
    activeMembers[0] = {
      ...activeMembers[0]!,
      version_id: "v1",
      version_number: 1,
      output_asset_id: "a1",
    };
    activeMembers[1] = { ...activeMembers[1]!, allowed_actions: ["refresh", "abandon"] };
    const activeUnit = deriveTaskUnit(activeMembers);
    await view.rerender(
      <MediaViewerGrid
        kind="image"
        scope="batch"
        hasBatchScope
        batchUnit={activeUnit}
        batchItems={buildViewerBatchGridItems([v1], activeUnit)}
        allVersions={[v1]}
        previewVersionID="v1"
        selectedVersionID="v1"
        taskLocked={false}
        nodeAvailable
        taskControl={controller}
        canSelectVersion
        canBranchVersion
        switchingVersionID={null}
        branchingVersionID={null}
        arbitrator={arbitrator}
        onScopeChange={() => {}}
        onSelectVersion={() => {}}
        onOpenSingle={() => {}}
        onUseVersion={() => {}}
        onBranchVersion={() => {}}
      />,
    );
    await click(view.byTestID("viewer-grid-candidate-action-abandon-1"));
    expect(controller.onMemberAction).toHaveBeenCalledWith("abandon", "b-act-1");
  });

  test("fetches historical batch on demand via ListBatchTasks when outside project snapshot", async () => {
    const project = makeProject({ id: "proj-hist", name: "历史批次" });
    const v1 = makeVersion({
      id: "v1",
      node_id: "node-1",
      task_id: "old-batch-0",
      batch_id: "old-batch",
      batch_index: 0,
      version_number: 1,
      output_asset_id: "a1",
      selected: true,
      media: makeMediaPreview({ media_url: "https://media.test/old.png" }),
    });
    const histMembers = makeBatchTaskMembers("old-batch", ["succeeded", "failed"], {
      project_id: project.id,
      node_id: "node-1",
      version_id: "v1",
    });
    histMembers[0] = { ...histMembers[0]!, version_id: "v1", version_number: 1, output_asset_id: "a1" };
    const backend = createWorkspaceBackend({
      project,
      nodes: [
        makeCanvasNode({
          node: makeNode({
            id: "node-1",
            project_id: project.id,
            name: "图 1",
            type: "image",
            selected_version_id: "v1",
            version_count: 1,
            media: v1.media,
          }),
        }),
      ],
      tasks: histMembers,
      handle: async (method, args) => {
        if (method === "Nodes.ListNodeVersions") {
          return structuredClone([v1]);
        }
        if (method === "Generation.GetProjectTasksSnapshot") {
          return { list_tasks: [], node_latest_tasks: [] };
        }
        if (method === "Generation.ListBatchTasks") {
          return args[0] === "old-batch" ? structuredClone(histMembers) : [];
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "node rendered");
    const close = mock(() => {});
    const viewer = await render(
      <MediaViewer
        value={{
          kind: "image",
          nodeID: "node-1",
          versionID: "v1",
          selectedVersionID: "v1",
          assetID: "a1",
          media: v1.media!,
          versions: [v1],
        }}
        close={close}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        tasksByID={new Map()}
        latestUnit={undefined}
      />,
    );
    await waitFor(
      () => backend.calls.some((call) => call.method === "Generation.ListBatchTasks"),
      "on-demand ListBatchTasks fired",
    );
    await viewer.unmount();
    await view.unmount();
  });

  test("Escape closes TaskAbandonDialog without closing underlying MediaViewer", async () => {
    const members = makeBatchTaskMembers("b-esc", ["succeeded", "uncertain"], {
      node_kind: "image",
      allowed_actions: ["refresh", "abandon"],
    });
    const unit = deriveTaskUnit(members);
    const closeViewer = mock(() => {});
    const closeDialog = mock(() => {});
    const dialogView = await render(
      <>
        <MediaViewer
          value={{
            kind: "image",
            nodeID: "node-1",
            assetID: "a1",
            media: makeMediaPreview({ media_url: "https://media.test/1.png" }),
          }}
          close={closeViewer}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />
        <TaskAbandonDialog
          open
          target={{ kind: "task", taskID: "b-esc-1" }}
          unit={unit}
          member={members[1]!}
          onClose={closeDialog}
          onRefresh={async () => ({})}
          onConfirm={async () => ({})}
        />
      </>,
    );
    await pressKey(dialogView.byTestID("task-abandon-dialog"), "Escape");
    expect(closeDialog).toHaveBeenCalledTimes(1);
    expect(closeViewer).not.toHaveBeenCalled();
  });

  test("routes error feedback and preserves full batch when retrying an out-of-window historical batch member", async () => {
    const project = makeProject({ id: "proj-oow", name: "越窗重试" });
    const v1 = makeVersion({
      id: "v1",
      node_id: "node-1",
      task_id: "oow-batch-0",
      batch_id: "oow-batch",
      batch_index: 0,
      version_number: 1,
      output_asset_id: "a1",
      selected: true,
      media: makeMediaPreview({ media_url: "https://media.test/oow.png" }),
    });
    const histMembers = makeBatchTaskMembers("oow-batch", ["succeeded", "failed"], {
      project_id: project.id,
      node_id: "node-1",
    });
    histMembers[0] = {
      ...histMembers[0]!,
      version_id: "v1",
      version_number: 1,
      output_asset_id: "a1",
    };
    let retryAttempt = 0;
    const pendingSnapshot: {
      resolve?: (value: { list_tasks: never[]; node_latest_tasks: never[] }) => void;
    } = {};
    let snapshotCalls = 0;
    const backend = createWorkspaceBackend({
      project,
      nodes: [
        makeCanvasNode({
          node: makeNode({
            id: "node-1",
            project_id: project.id,
            name: "图 1",
            type: "image",
            selected_version_id: "v1",
            version_count: 1,
            media: v1.media,
          }),
        }),
      ],
      tasks: [],
      handle: async (method, args) => {
        if (method === "Nodes.ListNodeVersions") {
          return structuredClone([v1]);
        }
        if (method === "Generation.GetProjectTasksSnapshot") {
          snapshotCalls += 1;
          if (snapshotCalls === 1) {
            return { list_tasks: [], node_latest_tasks: [] };
          }
          // Hold refetch open after retry succeeds to verify optimistic cache patch keeps both tiles.
          return await new Promise((resolve) => {
            pendingSnapshot.resolve = resolve;
          });
        }
        if (method === "Generation.ListBatchTasks") {
          return args[0] === "oow-batch" ? structuredClone(histMembers) : [];
        }
        if (method === "Generation.RetryTask") {
          retryAttempt += 1;
          if (retryAttempt === 1) {
            throw { code: "retry_model_binding_changed", message: "binding changed" };
          }
          return {
            ...histMembers[1]!,
            status: "pending",
            hidden_at: 0,
            error_code: "",
            allowed_actions: [],
            batch_allowed_actions: ["withdraw"],
            updated_at: 50,
          };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () => Boolean(document.querySelector('[data-canvas-main-card="node-1"]')),
      "node card mounted",
    );
    await act(async () => {
      document
        .querySelector('[data-canvas-main-card="node-1"]')!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "grid toggle ready");
    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-grid-candidate-action-retry-1")),
      "out-of-window retry button rendered",
    );

    // 1. Failure routes into memberActionErrors so MediaViewerGrid shows inline error feedback.
    await click(view.byTestID("viewer-grid-candidate-action-retry-1"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-grid-candidate-error-1")),
      "member error feedback rendered on out-of-window batch retry",
    );

    // 2. Success updates batch cache and merges full batch into project snapshot without splitting to 1 tile.
    await click(view.byTestID("viewer-grid-candidate-action-retry-1"));
    await waitFor(
      () => view.queryTestID("viewer-grid-placeholder-1")?.getAttribute("data-candidate-status") === "pending",
      "retried member transitioned to pending",
    );
    expect(view.queryTestID("viewer-grid-tile-v1")).not.toBeNull();
    expect(view.byTestID("viewer-grid-scope-batch").textContent).toBe("本次 (2)");
    pendingSnapshot.resolve?.({ list_tasks: [], node_latest_tasks: [] });
    await view.unmount();
  });

  test("preserves all batch members in list_tasks when retrying a cleared latest batch while refetch is pending", async () => {
    const project = makeProject({ id: "proj-cleared-latest", name: "已清理最新批次重试" });
    const v1 = makeVersion({
      id: "v1",
      node_id: "node-1",
      task_id: "clr-batch-0",
      batch_id: "clr-batch",
      batch_index: 0,
      version_number: 1,
      output_asset_id: "a1",
      selected: true,
      media: makeMediaPreview({ media_url: "https://media.test/clr.png" }),
    });
    const batchMembers = makeBatchTaskMembers("clr-batch", ["succeeded", "failed"], {
      project_id: project.id,
      node_id: "node-1",
      hidden_at: 100,
    });
    batchMembers[0] = {
      ...batchMembers[0]!,
      version_id: "v1",
      version_number: 1,
      output_asset_id: "a1",
      batch_allowed_actions: ["retry_failed"],
    };
    batchMembers[1] = {
      ...batchMembers[1]!,
      allowed_actions: ["retry"],
      batch_allowed_actions: ["retry_failed"],
    };
    const pendingSnapshot: {
      resolve?: (value: { list_tasks: never[]; node_latest_tasks: typeof batchMembers }) => void;
    } = {};
    let snapshotCalls = 0;
    let listBatchCalls = 0;
    const backend = createWorkspaceBackend({
      project,
      nodes: [
        makeCanvasNode({
          node: makeNode({
            id: "node-1",
            project_id: project.id,
            name: "图 1",
            type: "image",
            selected_version_id: "v1",
            version_count: 1,
            media: v1.media,
          }),
        }),
      ],
      tasks: batchMembers,
      handle: async (method) => {
        if (method === "Nodes.ListNodeVersions") {
          return structuredClone([v1]);
        }
        if (method === "Generation.GetProjectTasksSnapshot") {
          snapshotCalls += 1;
          if (snapshotCalls === 1) {
            // Cleared completed batch: absent from list_tasks, still present in node_latest_tasks.
            return { list_tasks: [], node_latest_tasks: structuredClone(batchMembers) };
          }
          return await new Promise((resolve) => {
            pendingSnapshot.resolve = resolve;
          });
        }
        if (method === "Generation.ListBatchTasks") {
          listBatchCalls += 1;
          return structuredClone(batchMembers);
        }
        if (method === "Generation.RetryTask") {
          return {
            ...batchMembers[1]!,
            status: "pending",
            hidden_at: 0,
            error_code: "",
            allowed_actions: [],
            batch_allowed_actions: ["withdraw"],
            updated_at: 50,
          };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () => Boolean(document.querySelector('[data-canvas-main-card="node-1"]')),
      "node card mounted",
    );
    await act(async () => {
      document
        .querySelector('[data-canvas-main-card="node-1"]')!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "grid toggle ready");
    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-grid-candidate-action-retry-1")),
      "cleared latest batch retry button rendered",
    );

    await click(view.byTestID("viewer-grid-candidate-action-retry-1"));
    await waitFor(
      () => view.queryTestID("viewer-grid-placeholder-1")?.getAttribute("data-candidate-status") === "pending",
      "retried member transitioned to pending while refetch held",
    );
    expect(listBatchCalls).toBe(0);
    expect(view.queryTestID("viewer-grid-tile-v1")).not.toBeNull();
    expect(view.byTestID("viewer-grid-scope-batch").textContent).toBe("本次 (2)");

    // Close viewer and inspect task list: both batch members must be in list_tasks immediately (no 1-member split).
    await pressKey(view.byTestID("media-viewer"), "Escape");
    await waitFor(() => view.queryTestID("media-viewer") === null, "media viewer closed");
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("task-item-clr-batch-0")), "batch unit restored in task list");
    const taskCard = view.byTestID("task-item-clr-batch-0");
    expect(taskCard.textContent).toContain("1/2 成功");

    pendingSnapshot.resolve?.({ list_tasks: [], node_latest_tasks: structuredClone(batchMembers) });
    await view.unmount();
  });
});
