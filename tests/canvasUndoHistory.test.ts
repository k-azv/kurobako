import { describe, expect, test } from "bun:test";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasUndoHistory, restoreSkipNotice } from "@/features/canvas/canvasUndoHistory";
import {
  CanvasVersionCoordinator,
  type VersionDraftController,
} from "@/features/canvas/canvasVersionCoordinator";
import type { Node, NodeVersion, RestoreNodesResult } from "@/mygo";

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : "未知错误";
}

function restoreResult(overrides: Partial<RestoreNodesResult> = {}): RestoreNodesResult {
  return {
    restored_node_ids: [],
    updated_node_ids: [],
    skipped_asset_count: 0,
    skipped_version_count: 0,
    skipped_reference_count: 0,
    skipped_node_count: 0,
    ...overrides,
  };
}

function nodeValue(selectedVersionID: string): Node {
  return {
    node_references: [],
    draft_assets: [],
    id: "version-node",
    project_id: "project",
    type: "image",
    type_locked: false,
    current_asset_id: "asset-version",
    selected_version_id: selectedVersionID,
    next_version_number: 3,
    version_count: 2,
    text_body: "",
  };
}

function versionValue(id: string): NodeVersion {
  return {
    id,
    project_id: "project",
    node_id: "version-node",
    task_id: `task-${id}`,
    version_number: 1,
    output_asset_id: `asset-${id}`,
    created_at: 0,
    selected: false,
  };
}

function createHarness() {
  const queueErrors: unknown[] = [];
  const notices: string[] = [];
  const queue = new CanvasSerialQueue((cause) => queueErrors.push(cause));
  const history = new CanvasUndoHistory({
    queue,
    formatError,
    onNotice: (message) => notices.push(message),
  });
  return { queue, history, queueErrors, notices };
}

describe("CanvasUndoHistory stack", () => {
  test("executes entries in LIFO order", async () => {
    const { history } = createHarness();
    const executed: string[] = [];
    history.push(async () => {
      executed.push("first");
    });
    history.push(async () => {
      executed.push("second");
    });

    await Promise.all([history.undo(), history.undo()]);

    expect(executed).toEqual(["second", "first"]);
    expect(history.size).toBe(0);
  });

  test("reads the top entry only when the queued task starts", async () => {
    const { queue, history } = createHarness();
    const blockerStarted = Promise.withResolvers<void>();
    const releaseBlocker = Promise.withResolvers<void>();
    const executed: string[] = [];
    const blocker = queue.enqueue(async () => {
      blockerStarted.resolve();
      await releaseBlocker.promise;
    });
    await blockerStarted.promise;

    history.push(async () => {
      executed.push("first");
    });
    const undo = history.undo();
    history.push(async () => {
      executed.push("late");
    });
    releaseBlocker.resolve();
    await blocker;
    await undo;

    expect(executed).toEqual(["late"]);
    expect(history.size).toBe(1);
    await history.undo();
    expect(executed).toEqual(["late", "first"]);
  });

  test("pops only when the executed entry is still the top entry", async () => {
    const { history } = createHarness();
    const executed: string[] = [];
    history.push(async () => {
      history.push(async () => {
        executed.push("new");
      });
      executed.push("first");
    });

    await history.undo();

    expect(executed).toEqual(["first"]);
    expect(history.size).toBe(2);
    await history.undo();
    expect(executed).toEqual(["first", "new"]);
    expect(history.size).toBe(1);
  });

  test("resolves without side effects when the stack is empty", async () => {
    const { history, queueErrors, notices } = createHarness();

    await history.undo();

    expect(history.size).toBe(0);
    expect(queueErrors).toEqual([]);
    expect(notices).toEqual([]);
  });
});

describe("CanvasUndoHistory shared canvas operations", () => {
  test("unwinds creation, movement, connection, content, deletion, and version switch in LIFO order", async () => {
    const { history, notices, queueErrors } = createHarness();
    const errors: string[] = [];
    const unwind: string[] = [];
    const state = {
      nodes: new Set(["existing"]),
      positions: new Map<string, { x: number; y: number }>(),
      edges: new Set<string>(),
      contents: new Map<string, string>(),
    };
    let selectedVersion = "version-a";

    state.nodes.add("created");
    history.push(async () => {
      unwind.push("remove created node");
      state.nodes.delete("created");
    });

    state.positions.set("created", { x: 10, y: 20 });
    history.push(async () => {
      unwind.push("restore position");
      state.positions.set("created", { x: 0, y: 0 });
    });

    state.edges.add("created->existing");
    history.push(async () => {
      unwind.push("remove connection");
      state.edges.delete("created->existing");
    });

    state.contents.set("created", "asset-new");
    history.push(async () => {
      unwind.push("restore content");
      state.contents.set("created", "asset-old");
    });

    state.nodes.delete("created");
    history.push(async () => {
      unwind.push("restore selection");
      state.nodes.add("created");
      const skipped = restoreSkipNotice(
        restoreResult({ skipped_node_count: 1, skipped_asset_count: 2 }),
      );
      if (skipped) notices.push(skipped);
    });

    const controller: VersionDraftController = {
      snapshot: {},
      async applyVersionConfig() {
        throw new Error("unexpected version configuration application");
      },
      async tryUndoCoupledApply() {
        return { reverted: false, skippedDueToIndependentEdit: false };
      },
    };
    const coordinator = new CanvasVersionCoordinator({
      undoHistory: history,
      getDraftController: () => controller,
      isTaskLocked: () => false,
      getNode: async () => nodeValue(selectedVersion),
      selectNodeVersion: async (_nodeID, versionID) => {
        if (versionID === "version-a") unwind.push("restore version");
        selectedVersion = versionID;
        return nodeValue(selectedVersion);
      },
      setNodeContent: async () => nodeValue(selectedVersion),
      applyVersionConfigToDraft: async () => {
        throw new Error("unexpected version configuration application");
      },
      listNodeVersions: async () => [versionValue("version-a")],
      deleteGenerationVersion: async () => [],
      reloadCanvas: async () => {},
      onCollapseVersionUI: () => {},
      onNotice: (message) => notices.push(message),
      onError: (message) => errors.push(message),
      formatError,
      previewVersionConfig: async () => ({
        basis: { revision: 0, wires: [] },
        preview: null,
      }),
      getNodeDraft: async () => {
        throw new Error("unexpected draft read");
      },
      confirmDraftOverwrite: async () => true,
      onDraftApplied: () => {},
      now: () => 0,
    });
    await coordinator.switchVersion("version-node", versionValue("version-b"));

    for (let index = 0; index < 6; index += 1) {
      await history.undo();
    }

    expect(unwind).toEqual([
      "restore version",
      "restore selection",
      "restore content",
      "remove connection",
      "restore position",
      "remove created node",
    ]);
    expect(notices).toEqual(["已恢复，跳过 1 个节点、2 个素材"]);
    expect(selectedVersion).toBe("version-a");
    expect(state.nodes.has("created")).toBe(false);
    expect(state.nodes.has("existing")).toBe(true);
    expect(state.positions.get("created")).toEqual({ x: 0, y: 0 });
    expect(state.edges.size).toBe(0);
    expect(state.contents.get("created")).toBe("asset-old");
    expect(history.size).toBe(0);
    expect(errors).toEqual([]);
    expect(queueErrors).toEqual([]);
  });
});

describe("CanvasUndoHistory failures", () => {
  test("retains the top entry and reports an ordinary queue failure", async () => {
    const { history, queueErrors, notices } = createHarness();
    const failure = new Error("plain failure");
    let calls = 0;
    history.push(async () => {
      calls += 1;
      throw failure;
    });

    await expect(history.undo()).rejects.toBe(failure);
    await Promise.resolve();

    expect(calls).toBe(1);
    expect(history.size).toBe(1);
    expect(queueErrors).toEqual([failure]);
    expect(notices).toEqual([]);
  });

  test("consumes an entry with a removed material error and emits its notice", async () => {
    const { history, queueErrors, notices } = createHarness();
    history.push(async () => {
      throw new Error("素材已删除，无法撤销：任务输出已清理");
    });

    await history.undo();
    await Promise.resolve();

    expect(history.size).toBe(0);
    expect(queueErrors).toEqual([]);
    expect(notices).toEqual(["素材已删除，无法撤销"]);
  });

  test("does not pop a newly pushed top entry after a removed material error", async () => {
    const { history, notices } = createHarness();
    history.push(async () => {
      history.push(async () => {});
      throw new Error("素材已删除，无法撤销");
    });

    await history.undo();

    expect(history.size).toBe(2);
    expect(notices).toEqual(["素材已删除，无法撤销"]);
  });
});

describe("restoreSkipNotice", () => {
  test("returns an empty string when nothing was skipped", () => {
    expect(restoreSkipNotice(restoreResult())).toBe("");
  });

  test("describes a partial restore with the existing wording and order", () => {
    expect(
      restoreSkipNotice(
        restoreResult({
          skipped_node_count: 2,
          skipped_asset_count: 1,
        }),
      ),
    ).toBe("已恢复，跳过 2 个节点、1 个素材");
  });

  test("describes every skipped category", () => {
    expect(
      restoreSkipNotice(
        restoreResult({
          skipped_node_count: 1,
          skipped_asset_count: 2,
          skipped_version_count: 3,
          skipped_reference_count: 4,
        }),
      ),
    ).toBe("已恢复，跳过 1 个节点、2 个素材、3 个版本、4 条失效连线");
  });
});
