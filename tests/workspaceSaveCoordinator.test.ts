import { describe, expect, test } from "bun:test";
import type { Viewport } from "@/mygo";
import {
  WorkspaceSaveCoordinator,
  sameViewport,
  syncWorkspaceProjectChange,
} from "@/features/workspace/workspaceSaveCoordinator";

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("等待条件超时");
    await sleep(5);
  }
}

function createWorkspaceHarness({
  debounceMs,
  renameProject = async (_projectID, name) => ({ name }),
  updateViewport = async (_projectID, viewport) => ({ viewport }),
  flushCanvas = async () => {},
}: {
  debounceMs?: number;
  renameProject?: (projectID: string, name: string) => Promise<{ name: string }>;
  updateViewport?: (projectID: string, viewport: Viewport) => Promise<{ viewport: Viewport }>;
  flushCanvas?: () => Promise<void>;
} = {}) {
  const calls: string[] = [];
  const renameArguments: string[] = [];
  const renameTimes: number[] = [];
  const viewportArguments: Viewport[] = [];
  const externalViewports: Viewport[] = [];
  const externalSnapshotNames: string[] = [];
  let backCalls = 0;
  let coordinator!: WorkspaceSaveCoordinator;
  const handlers = { renameProject, updateViewport, flushCanvas };

  coordinator = new WorkspaceSaveCoordinator({
    projectID: "project",
    initialName: "Project",
    initialViewport: { x: 0, y: 0, zoom: 1 },
    renameProject: async (projectID, name) => {
      calls.push("rename");
      renameArguments.push(name);
      renameTimes.push(performance.now());
      return handlers.renameProject(projectID, name);
    },
    updateViewport: async (projectID, viewport) => {
      calls.push("viewport");
      viewportArguments.push(viewport);
      return handlers.updateViewport(projectID, viewport);
    },
    flushCanvas: async () => {
      calls.push("canvas");
      await handlers.flushCanvas();
    },
    onBack: () => {
      calls.push("back");
      backCalls += 1;
    },
    onExternalViewport: (viewport) => {
      calls.push("external-viewport");
      externalViewports.push(viewport);
      externalSnapshotNames.push(coordinator.getSnapshot().name);
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : "格式化失败"),
    debounceMs,
  });

  return {
    coordinator,
    calls,
    renameArguments,
    renameTimes,
    viewportArguments,
    externalViewports,
    externalSnapshotNames,
    handlers,
    get backCalls() {
      return backCalls;
    },
  };
}

describe("WorkspaceSaveCoordinator", () => {
  test("keeps a stable snapshot until one of its five fields changes", () => {
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    const initial = harness.coordinator.getSnapshot();

    expect(harness.coordinator.getSnapshot()).toBe(initial);
    harness.coordinator.updateViewport({ x: 0.0005, y: -0.0005, zoom: 1.00005 });
    expect(harness.coordinator.getSnapshot()).toBe(initial);

    harness.coordinator.updateName("Next");
    const renamed = harness.coordinator.getSnapshot();
    expect(renamed).not.toBe(initial);
    expect(renamed).toMatchObject({
      name: "Next",
      status: "pending",
      saveError: "",
      leaving: false,
    });
    expect(harness.coordinator.getSnapshot()).toBe(renamed);
    harness.coordinator.dispose();
  });

  test("uses the 420ms debounce, saves the name before the viewport, and writes back normalization", async () => {
    const harness = createWorkspaceHarness();
    harness.handlers.renameProject = async (_projectID, name) => ({ name: name.trim() });
    harness.coordinator.updateName("  Next  ");
    await sleep(120);
    harness.coordinator.updateViewport({ x: 5, y: 6, zoom: 1.5 });
    const viewportChangedAt = performance.now();
    await waitUntil(
      () => harness.calls.length === 2 && harness.coordinator.getSnapshot().status === "saved",
    );
    const elapsedSinceViewportChange = harness.renameTimes[0]! - viewportChangedAt;
    expect(harness.calls).toEqual(["rename", "viewport"]);
    expect(elapsedSinceViewportChange).toBeGreaterThan(350);
    expect(elapsedSinceViewportChange).toBeLessThan(1200);
    expect(harness.renameArguments).toEqual(["  Next  "]);
    expect(harness.viewportArguments).toEqual([{ x: 5, y: 6, zoom: 1.5 }]);
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      name: "Next",
      viewport: { x: 5, y: 6, zoom: 1.5 },
      status: "saved",
    });
  });

  test("does not debounce a name edit after failure, but blur and retry still save it", async () => {
    const harness = createWorkspaceHarness({ debounceMs: 10 });
    harness.handlers.renameProject = async () => {
      throw new Error("write failed");
    };
    harness.coordinator.updateName(" broken ");
    expect(await harness.coordinator.flushNow()).toBe(false);
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      name: " broken ",
      status: "error",
      saveError: "write failed",
    });

    const failedCalls = harness.calls.length;
    harness.coordinator.updateName(" fixed ");
    await sleep(30);
    expect(harness.calls).toHaveLength(failedCalls);
    expect(harness.coordinator.getSnapshot().status).toBe("error");

    harness.handlers.renameProject = async (_projectID, name) => ({ name: name.trim() });
    harness.coordinator.commitName();
    await waitUntil(() => harness.coordinator.getSnapshot().status === "saved");
    expect(harness.coordinator.getSnapshot().name).toBe("fixed");
    expect(harness.renameArguments).toEqual([" broken ", " fixed "]);
  });

  test("does not overwrite an error-state name edit with an unchanged external name", async () => {
    const harness = createWorkspaceHarness({
      debounceMs: 1000,
      flushCanvas: async () => {
        throw new Error("canvas blocked");
      },
    });

    await expect(harness.coordinator.flushForQuit()).rejects.toThrow("canvas blocked");
    expect(harness.coordinator.getSnapshot().status).toBe("error");

    harness.coordinator.updateName("Local edit");
    harness.coordinator.applyExternalProject({
      name: "Project",
      viewport: { x: 4, y: 5, zoom: 1.25 },
    });

    expect(harness.coordinator.getSnapshot()).toMatchObject({
      name: "Local edit",
      viewport: { x: 4, y: 5, zoom: 1.25 },
      status: "error",
      saveError: "canvas blocked",
    });
    harness.coordinator.dispose();
  });

  test("leaveToProjects can retry an error-state name edit", async () => {
    let fail = true;
    const harness = createWorkspaceHarness({ debounceMs: 10 });
    harness.handlers.renameProject = async (_projectID, name) => {
      if (fail) throw new Error("write failed");
      return { name: name.trim() };
    };
    harness.coordinator.updateName(" broken ");
    expect(await harness.coordinator.flushNow()).toBe(false);
    harness.coordinator.updateName(" fixed ");

    fail = false;
    await harness.coordinator.leaveToProjects();

    expect(harness.calls).toEqual(["rename", "canvas", "rename", "back"]);
    expect(harness.backCalls).toBe(1);
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      name: "fixed",
      status: "saved",
      leaving: false,
    });
  });
});

describe("WorkspaceSaveCoordinator", () => {

  test("reruns the save loop when a new edit lands during an in-flight save", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    harness.handlers.renameProject = async (_projectID, name) => {
      if (name === "First") {
        started.resolve();
        await release.promise;
      }
      return { name };
    };

    harness.coordinator.updateName("First");
    const saving = harness.coordinator.flushNow();
    await started.promise;
    harness.coordinator.updateName("Second");
    expect(harness.coordinator.canSyncExternal()).toBe(false);
    release.resolve();

    expect(await saving).toBe(true);
    expect(harness.renameArguments).toEqual(["First", "Second"]);
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      name: "Second",
      status: "saved",
    });
    harness.coordinator.dispose();
  });

  test("returns false on write failure and retries name then viewport in order", async () => {
    let fail = true;
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    harness.handlers.renameProject = async (_projectID, name) => {
      if (fail) throw new Error("rename failed");
      return { name };
    };
    harness.coordinator.updateName("Next");
    harness.coordinator.updateViewport({ x: 9, y: 8, zoom: 0.75 });

    expect(await harness.coordinator.flushNow()).toBe(false);
    expect(harness.calls).toEqual(["rename"]);
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      status: "error",
      saveError: "rename failed",
    });

    fail = false;
    expect(await harness.coordinator.flushNow()).toBe(true);
    expect(harness.calls).toEqual(["rename", "rename", "viewport"]);
    expect(harness.coordinator.getSnapshot().status).toBe("saved");
  });

  test("flushForQuit strictly flushes the canvas before project name and viewport", async () => {
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    harness.coordinator.updateName("Next");
    harness.coordinator.updateViewport({ x: 1, y: 2, zoom: 1.25 });

    await harness.coordinator.flushForQuit();

    expect(harness.calls).toEqual(["canvas", "rename", "viewport"]);
    expect(harness.coordinator.getSnapshot().status).toBe("saved");
  });

  test("a canvas flush failure blocks both quit and leave", async () => {
    const quit = createWorkspaceHarness({
      debounceMs: 1000,
      flushCanvas: async () => {
        throw new Error("canvas blocked");
      },
    });
    quit.coordinator.updateName("Quit");
    await expect(quit.coordinator.flushForQuit()).rejects.toThrow("canvas blocked");
    expect(quit.calls).toEqual(["canvas"]);
    expect(quit.coordinator.getSnapshot()).toMatchObject({
      status: "error",
      saveError: "canvas blocked",
      leaving: false,
    });

    const leave = createWorkspaceHarness({
      debounceMs: 1000,
      flushCanvas: async () => {
        throw new Error("canvas blocked");
      },
    });
    leave.coordinator.updateName("Leave");
    await leave.coordinator.leaveToProjects();
    expect(leave.calls).toEqual(["canvas"]);
    expect(leave.backCalls).toBe(0);
    expect(leave.coordinator.getSnapshot()).toMatchObject({
      status: "error",
      saveError: "canvas blocked",
      leaving: false,
    });
    quit.coordinator.dispose();
    leave.coordinator.dispose();
  });

  test("leaveToProjects navigates only after both layers succeed", async () => {
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    harness.coordinator.updateName("Next");
    harness.coordinator.updateViewport({ x: 3, y: 4, zoom: 1.75 });

    await harness.coordinator.leaveToProjects();

    expect(harness.calls).toEqual(["canvas", "rename", "viewport", "back"]);
    expect(harness.backCalls).toBe(1);
    expect(harness.coordinator.getSnapshot().leaving).toBe(false);
  });

  test("leaveToProjects preserves the underlying write error and does not navigate", async () => {
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    harness.handlers.renameProject = async () => {
      throw new Error("disk full");
    };
    harness.coordinator.updateName("Next");

    await harness.coordinator.leaveToProjects();

    expect(harness.calls).toEqual(["canvas", "rename"]);
    expect(harness.backCalls).toBe(0);
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      status: "error",
      saveError: "disk full",
      leaving: false,
    });
    harness.coordinator.dispose();
  });
});

describe("WorkspaceSaveCoordinator", () => {

  test("flushForQuit replaces a failed project save with the unsaved-project error", async () => {
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    harness.handlers.renameProject = async () => {
      throw new Error("disk full");
    };
    harness.coordinator.updateName("Next");

    await expect(harness.coordinator.flushForQuit()).rejects.toThrow("项目仍有未保存的变更");
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      status: "error",
      saveError: "项目仍有未保存的变更",
    });
    harness.coordinator.dispose();
  });

  test("guards external application twice and updates state before syncing the viewport", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    harness.handlers.renameProject = async (_projectID, name) => {
      started.resolve();
      await release.promise;
      return { name };
    };
    harness.coordinator.updateName("Local");
    const saving = harness.coordinator.flushNow();
    await started.promise;

    harness.coordinator.applyExternalProject({
      name: "During save",
      viewport: { x: 20, y: 30, zoom: 2 },
    });
    expect(harness.coordinator.getSnapshot().name).toBe("Local");
    expect(harness.externalViewports).toEqual([]);

    release.resolve();
    expect(await saving).toBe(true);
    expect(harness.coordinator.canSyncExternal()).toBe(true);
    harness.coordinator.applyExternalProject({
      name: "External",
      viewport: { x: 20, y: 30, zoom: 2 },
    });
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      name: "External",
      viewport: { x: 20, y: 30, zoom: 2 },
    });
    expect(harness.externalViewports).toEqual([{ x: 20, y: 30, zoom: 2 }]);
    expect(harness.externalSnapshotNames).toEqual(["External"]);

    const stable = harness.coordinator.getSnapshot();
    harness.coordinator.applyExternalProject({
      name: "External",
      viewport: { x: 20, y: 30, zoom: 2 },
    });
    expect(harness.coordinator.getSnapshot()).toBe(stable);
    expect(harness.externalViewports).toHaveLength(1);
  });

  test("rechecks external synchronization after the caller's first check", () => {
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    expect(harness.coordinator.canSyncExternal()).toBe(true);
    harness.coordinator.updateName("Local edit");

    harness.coordinator.applyExternalProject({
      name: "Stale external",
      viewport: { x: 4, y: 5, zoom: 1.1 },
    });

    expect(harness.coordinator.getSnapshot().name).toBe("Local edit");
    expect(harness.externalViewports).toEqual([]);
    harness.coordinator.dispose();
  });

  test("dispose cancels a pending debounce", async () => {
    const harness = createWorkspaceHarness({ debounceMs: 20 });
    harness.coordinator.updateName("Next");
    harness.coordinator.dispose();
    await sleep(40);
    expect(harness.calls).toEqual([]);
  });
});

describe("WorkspaceSaveCoordinator canvas retry", () => {
  test("re-runs the canvas flush and stays failed until the full path succeeds", async () => {
    let blocked = true;
    const harness = createWorkspaceHarness({
      debounceMs: 60_000,
      flushCanvas: async () => {
        if (blocked) throw new Error("canvas blocked");
      },
    });
    harness.coordinator.updateName("Next");
    await harness.coordinator.leaveToProjects();
    expect(harness.calls).toEqual(["canvas"]);
    expect(harness.coordinator.getSnapshot().status).toBe("error");
    expect(harness.coordinator.getSnapshot().saveError).toBe("canvas blocked");

    await harness.coordinator.retrySave();
    expect(harness.calls).toEqual(["canvas", "canvas"]);
    expect(harness.coordinator.getSnapshot().status).toBe("error");

    blocked = false;
    await harness.coordinator.retrySave();
    expect(harness.calls).toEqual(["canvas", "canvas", "canvas", "rename"]);
    expect(harness.backCalls).toBe(0);
    expect(harness.coordinator.getSnapshot().status).toBe("saved");
    expect(harness.coordinator.getSnapshot().name).toBe("Next");
    harness.coordinator.dispose();
  });

  test("a project-layer failure retries without re-running the canvas flush", async () => {
    let fail = true;
    const harness = createWorkspaceHarness({ debounceMs: 60_000 });
    harness.handlers.renameProject = async (_projectID, name) => {
      if (fail) throw new Error("disk full");
      return { name };
    };
    harness.coordinator.updateName("Next");
    await harness.coordinator.retrySave();
    expect(harness.calls).toEqual(["rename"]);
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      status: "error",
      saveError: "disk full",
    });

    fail = false;
    await harness.coordinator.retrySave();
    expect(harness.calls).toEqual(["rename", "rename"]);
    expect(harness.coordinator.getSnapshot().status).toBe("saved");
    harness.coordinator.dispose();
  });
});

describe("WorkspaceSaveCoordinator stale project saves", () => {
  test("an in-flight project save resolving after the canvas failure cannot report saved", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let blocked = true;
    const harness = createWorkspaceHarness({
      debounceMs: 60_000,
      flushCanvas: async () => {
        if (blocked) throw new Error("canvas blocked");
      },
    });
    harness.handlers.renameProject = async (_projectID, name) => {
      started.resolve();
      await release.promise;
      return { name };
    };

    harness.coordinator.updateName("First");
    const saving = harness.coordinator.flushNow();
    await started.promise;
    await harness.coordinator.leaveToProjects();
    expect(harness.coordinator.getSnapshot().status).toBe("error");
    expect(harness.coordinator.getSnapshot().saveError).toBe("canvas blocked");

    release.resolve();
    expect(await saving).toBe(true);
    expect(harness.coordinator.getSnapshot().name).toBe("First");
    expect(harness.coordinator.getSnapshot().status).toBe("error");
    expect(harness.coordinator.getSnapshot().saveError).toBe("canvas blocked");

    blocked = false;
    await harness.coordinator.retrySave();
    expect(harness.backCalls).toBe(0);
    expect(harness.coordinator.getSnapshot().status).toBe("saved");
    harness.coordinator.dispose();
  });

  test("viewport debounce and name blur cannot clear the canvas failure", async () => {
    let blocked = true;
    const harness = createWorkspaceHarness({
      debounceMs: 10,
      flushCanvas: async () => {
        if (blocked) throw new Error("canvas blocked");
      },
    });
    harness.coordinator.updateName("Next");
    await harness.coordinator.leaveToProjects();

    harness.coordinator.updateViewport({ x: 5, y: 6, zoom: 1.5 });
    await waitUntil(() => harness.calls.includes("viewport"));
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      status: "error",
      saveError: "canvas blocked",
      viewport: { x: 5, y: 6, zoom: 1.5 },
    });

    harness.coordinator.updateName("Renamed");
    harness.coordinator.commitName();
    await waitUntil(() => harness.renameArguments.includes("Renamed"));
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      name: "Renamed",
      status: "error",
      saveError: "canvas blocked",
    });

    blocked = false;
    await harness.coordinator.retrySave();
    expect(harness.coordinator.getSnapshot()).toMatchObject({
      name: "Renamed",
      status: "saved",
      saveError: "",
    });
    harness.coordinator.dispose();
  });
});

describe("sameViewport", () => {
  test("uses the persistence tolerances for coordinates and zoom", () => {
    expect(sameViewport({ x: 0, y: 0, zoom: 1 }, { x: 0.0009, y: -0.0009, zoom: 1.00009 })).toBe(
      true,
    );
    expect(sameViewport({ x: 0, y: 0, zoom: 1 }, { x: 0.001, y: 0, zoom: 1 })).toBe(false);
    expect(sameViewport({ x: 0, y: 0, zoom: 1 }, { x: 0, y: 0, zoom: 1.0002 })).toBe(false);
  });
});

describe("syncWorkspaceProjectChange", () => {
  test("applies every current-project notification including viewport updates", async () => {
    for (const kind of ["updated", "viewport-updated"]) {
      const harness = createWorkspaceHarness({ debounceMs: 1000 });
      const getCalls: string[] = [];
      await syncWorkspaceProjectChange(
        { resource: "project", id: "project", kind },
        "project",
        harness.coordinator,
        async (projectID) => {
          getCalls.push(projectID);
          return {
            name: "External",
            viewport: { x: 12, y: 24, zoom: 1.5 },
          };
        },
      );

      expect(getCalls).toEqual(["project"]);
      expect(harness.coordinator.getSnapshot()).toMatchObject({
        name: "External",
        viewport: { x: 12, y: 24, zoom: 1.5 },
      });
      expect(harness.externalViewports).toEqual([{ x: 12, y: 24, zoom: 1.5 }]);
      harness.coordinator.dispose();
    }
  });

  test("skips other projects and non-project resources", async () => {
    const harness = createWorkspaceHarness({ debounceMs: 1000 });
    const getCalls: string[] = [];
    const getProject = async (projectID: string) => {
      getCalls.push(projectID);
      return {
        name: "External",
        viewport: { x: 1, y: 2, zoom: 1 },
      };
    };

    await syncWorkspaceProjectChange(
      { resource: "project", id: "other-project", kind: "updated" },
      "project",
      harness.coordinator,
      getProject,
    );
    await syncWorkspaceProjectChange(
      { resource: "node", id: "project", kind: "updated" },
      "project",
      harness.coordinator,
      getProject,
    );

    await syncWorkspaceProjectChange(
      { resource: "canvas-layout", id: "project", kind: "updated", layout: { node_ids: ["node"] } },
      "project",
      harness.coordinator,
      getProject,
    );

    expect(getCalls).toEqual([]);
    expect(harness.coordinator.getSnapshot().name).toBe("Project");
    harness.coordinator.dispose();
  });

  test("checks external synchronization before the request and after it resolves", async () => {
    const dirtyBeforeRequest = createWorkspaceHarness({ debounceMs: 1000 });
    const skippedCalls: string[] = [];
    dirtyBeforeRequest.coordinator.updateName("Local");
    await syncWorkspaceProjectChange(
      { resource: "project", id: "project", kind: "updated" },
      "project",
      dirtyBeforeRequest.coordinator,
      async (projectID) => {
        skippedCalls.push(projectID);
        return {
          name: "External",
          viewport: { x: 3, y: 4, zoom: 1.25 },
        };
      },
    );
    expect(skippedCalls).toEqual([]);
    expect(dirtyBeforeRequest.coordinator.getSnapshot().name).toBe("Local");
    dirtyBeforeRequest.coordinator.dispose();

    const response = Promise.withResolvers<{
      name: string;
      viewport: Viewport;
    }>();
    const dirtyDuringRequest = createWorkspaceHarness({ debounceMs: 1000 });
    const sync = syncWorkspaceProjectChange(
      { resource: "project", id: "project", kind: "updated" },
      "project",
      dirtyDuringRequest.coordinator,
      async () => response.promise,
    );
    dirtyDuringRequest.coordinator.updateName("Local during request");
    response.resolve({
      name: "External",
      viewport: { x: 3, y: 4, zoom: 1.25 },
    });
    await sync;

    expect(dirtyDuringRequest.coordinator.getSnapshot()).toMatchObject({
      name: "Local during request",
      viewport: { x: 0, y: 0, zoom: 1 },
    });
    expect(dirtyDuringRequest.externalViewports).toEqual([]);
    dirtyDuringRequest.coordinator.dispose();
  });
});
