import { act, createRef, useState } from "react";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ReactFlowProvider } from "@xyflow/react";
import { createStore } from "zustand/vanilla";
import {
  NodeNameContext,
  type NodeNameEditorStoreState,
} from "@/components/shared/NodeNameControl";
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import {
  PlaybackSuspensionContext,
  VersionSelectorContext,
  type ExpandedVersionStoreState,
} from "@/features/canvas/contexts";
import { NodeFrame } from "@/features/canvas/nodes/NodeFrame";
import { VersionSelector } from "@/features/canvas/nodes/VersionSelector";
import { createCanvasPlaybackCoordinator } from "@/features/canvas/usePlaybackLifecycle";
import { deriveProjectTaskView, deriveTaskUnit } from "@/lib/taskState";
import { Nodes, type CanvasNode, type NodeVersion, type Project, type TaskSummary } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, flushMicrotasks, render, waitFor, type RenderedView } from "./helpers/dom";
import {
  makeBatchTaskMembers,
  makeCanvasNode,
  makeConfig,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

let listVersionsSpy: ReturnType<typeof spyOn<typeof Nodes, "listNodeVersions">> | undefined;
let restoreClock: (() => void) | undefined;

afterEach(() => {
  restoreClock?.();
  restoreClock = undefined;
  listVersionsSpy?.mockRestore();
  listVersionsSpy = undefined;
});

function installPointerClock() {
  const [realSet, realClear] = [window.setTimeout, window.clearTimeout];
  const pending = new Map<number, { dueAt: number; callback: () => void }>();
  let [now, nextID] = [0, 200_000];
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
  restoreClock = () => {
    pending.clear();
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
      await flushMicrotasks(2);
    },
  };
}

const media = (id: string, kind: "image" | "audio" = "image") =>
  makeMediaPreview({
    name: `${id}.${kind === "audio" ? "mp3" : "png"}`,
    mime_type: kind === "audio" ? "audio/mpeg" : "image/png",
    media_url: `http://127.0.0.1:41000/media/${id}.${kind === "audio" ? "mp3" : "png"}`,
    width: kind === "audio" ? 0 : 160,
    height: kind === "audio" ? 0 : 90,
    duration_ms: kind === "audio" ? 5000 : 0,
  });

const makeVer = (
  id: string,
  num: number,
  batchID: string,
  kind: "image" | "audio" = "image",
  nodeID = "node-1",
): NodeVersion =>
  makeVersion({
    id,
    node_id: nodeID,
    task_id: batchID ? `${batchID}-${Math.max(0, num - 1)}` : "",
    batch_id: batchID,
    batch_index: Math.max(0, num - 1),
    version_number: num,
    media: media(id, kind),
  });

const batchMembers = (
  batchID: string,
  nodeID: string,
  statuses: readonly TaskSummary["status"][],
  over: Partial<TaskSummary> = {},
): TaskSummary[] => makeBatchTaskMembers(batchID, statuses, { node_id: nodeID, ...over });

const versionButton = (view: RenderedView, id: string, placement: "inline" | "audio") =>
  placement === "audio"
    ? view.container.querySelector<HTMLElement>(`[data-version-id="${id}"]`)!
    : view.container.querySelector<HTMLElement>(`[data-version-id="${id}"] .version-thumbnail-select`)!;

const hasJargonLabels = (text: string) =>
  ["本批", "新出", "新生成", "Batch", "New"].some((word) => text.includes(word));

function mountVersionSelector(options: {
  versions: NodeVersion[];
  selectedVersionID: string;
  freshBatchTaskID?: string;
  kind?: "image" | "video" | "audio";
  placement?: "inline" | "audio";
  taskLocked?: boolean;
}) {
  const switchCalls: Array<{ versionID: string; applyConfig: boolean }> = [];
  const previewCalls: string[] = [];
  const branchCalls: string[] = [];
  const directSwitchErrors: string[] = [];
  const expandedStore = createStore<ExpandedVersionStoreState>(() => ({
    expandedNodeID: "node-1",
    freshBatchByNode: options.freshBatchTaskID
      ? new Map([["node-1", options.freshBatchTaskID]])
      : new Map(),
  }));
  const arbitrator = createCanvasPlaybackCoordinator();
  const selectedNodeStore = createStore<{ readonly selectedNodeID: string | null }>(() => ({
    selectedNodeID: "node-1",
  }));
  listVersionsSpy?.mockRestore();
  listVersionsSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue(options.versions);

  function Harness() {
    const [selectedID, setSelectedID] = useState(options.selectedVersionID);
    return (
      <PlaybackSuspensionContext
        value={{
          suspended: false,
          selectedNodeStore,
          arbitrator,
          registerFocusListener: () => () => {},
          registerPauseHandler: () => () => {},
          registerVideoPosition: () => () => {},
          readVideoPosition: () => 0,
          pauseAndReadVideoPosition: () => 0,
        }}
      >
        <VersionSelectorContext
          value={{
            expandedStore,
            setExpandedNodeID: (next) => {
              const cur = expandedStore.getState();
              const nextFresh = new Map(cur.freshBatchByNode);
              if (cur.expandedNodeID && cur.expandedNodeID !== next) {
                nextFresh.delete(cur.expandedNodeID);
              }
              expandedStore.setState({ expandedNodeID: next, freshBatchByNode: nextFresh });
            },
            onRequestSwitchVersion: async (_nodeID, target, applyConfig) => {
              switchCalls.push({ versionID: target.id, applyConfig });
              setSelectedID(target.id);
              return { apply: null };
            },
            onDirectSwitchError: (message) => {
              directSwitchErrors.push(message);
            },
            onPreviewVersionConfig: async () => ({
              basis: { revision: 1, wire_signature: "[]" },
              preview: null,
              versionNumber: 1,
            }),
            onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
            onBranchVersion: async (_nodeID, target) => {
              branchCalls.push(target.id);
              return { status: "failed", message: "" };
            },
            onStartVersionDrag: () => {},
            onDeleteVersion: async () => ({ remaining: options.versions, collapsed: false }),
            onRetryVersionConfig: async () => ({ status: "applied", message: "" }),
            onRetryVersionCanvasReload: async () => ({ status: "applied", message: "" }),
            onOpenVersionViewer: (_nodeID, versionID) => {
              previewCalls.push(versionID);
            },
            onVersionListChange: () => {},
            onAudioDrawerResize: () => {},
          }}
        >
          <VersionSelector
            nodeID="node-1"
            kind={options.kind ?? "image"}
            versionCount={options.versions.length}
            selectedVersionID={selectedID}
            taskLocked={options.taskLocked ?? false}
            placement={options.placement ?? "inline"}
          />
        </VersionSelectorContext>
      </PlaybackSuspensionContext>
    );
  }

  return render(<Harness />).then(async (view) => {
    await flushMicrotasks(3);
    return { view, expandedStore, switchCalls, previewCalls, branchCalls, directSwitchErrors };
  });
}

describe("VersionSelector fresh-batch visual grouping", () => {
  test("distinguishes fresh batch versions purely visually on image strip and audio drawer without text labels", async () => {
    const imageVersions = [
      makeVer("v1", 1, "t-old"),
      makeVer("v2", 2, "t-fresh"),
      makeVer("v3", 3, "t-fresh"),
    ];
    const imageCtx = await mountVersionSelector({
      versions: imageVersions,
      selectedVersionID: "v2",
      freshBatchTaskID: "t-fresh",
      kind: "image",
      placement: "inline",
    });
    const imgStrip = imageCtx.view.byTestID("version-strip-node-1");
    expect(imgStrip.getAttribute("data-fresh-batch")).toBe("true");
    const imgGroup = imageCtx.view.byTestID("version-fresh-group-node-1");
    expect(
      Array.from(imgGroup.querySelectorAll("[data-version-id]")).map(
        (el) => el.getAttribute("data-version-id"),
      ),
    ).toEqual(["v2", "v3"]);
    expect(imgGroup.className).not.toContain("border-canvas");
    expect(imageCtx.view.byTestID("version-fresh-divider-node-1").getAttribute("aria-hidden")).toBe(
      "true",
    );
    const oldThumb = imageCtx.view.container.querySelector('[data-version-id="v1"]')!;
    expect(oldThumb.className).toContain("opacity-55");
    expect(hasJargonLabels(imgStrip.textContent ?? "")).toBe(false);
    await imageCtx.view.unmount();

    const audioVersions = [
      makeVer("a1", 1, "t-old", "audio"),
      makeVer("a2", 2, "t-fresh", "audio"),
      makeVer("a3", 3, "t-fresh", "audio"),
    ];
    const audioCtx = await mountVersionSelector({
      versions: audioVersions,
      selectedVersionID: "a2",
      freshBatchTaskID: "t-fresh",
      kind: "audio",
      placement: "audio",
    });
    const drawer = audioCtx.view.byTestID("audio-version-drawer-node-1");
    expect(drawer.getAttribute("data-fresh-batch")).toBe("true");
    const audioGroup = audioCtx.view.byTestID("version-fresh-group-node-1");
    expect(
      Array.from(audioGroup.querySelectorAll("[data-version-id]")).map(
        (el) => el.getAttribute("data-version-id"),
      ),
    ).toEqual(["a3", "a2"]);
    expect(audioCtx.view.byTestID("version-fresh-divider-node-1").getAttribute("aria-hidden")).toBe(
      "true",
    );
    const oldTrack = audioCtx.view.container.querySelector('[data-version-id="a1"]')!;
    expect(oldTrack.className).not.toContain("opacity-55");
    for (const cls of ["text-ink-secondary", "group-hover/track:text-ink-primary", "group-focus-within/track:text-ink-primary"]) expect(oldTrack.querySelector("b")!.className).toContain(cls);
    expect(oldTrack.querySelector("small")?.className).toContain("text-ink-muted");
    expect(audioGroup.querySelector('[data-version-id="a3"] b')?.className).toContain("text-ink-primary");
    expect(hasJargonLabels(drawer.textContent ?? "")).toBe(false);
    await audioCtx.view.unmount();

    // All-fresh batch omits dangling divider; flat strip renders no grouping cues
    const allFreshCtx = await mountVersionSelector({
      versions: [makeVer("v1", 1, "t-fresh"), makeVer("v2", 2, "t-fresh")],
      selectedVersionID: "v1",
      freshBatchTaskID: "t-fresh",
    });
    expect(allFreshCtx.view.queryTestID("version-fresh-group-node-1")).not.toBeNull();
    expect(allFreshCtx.view.queryTestID("version-fresh-divider-node-1")).toBeNull();
    await allFreshCtx.view.unmount();

    const flatCtx = await mountVersionSelector({
      versions: imageVersions,
      selectedVersionID: "v2",
    });
    expect(flatCtx.view.queryTestID("version-fresh-group-node-1")).toBeNull();
    expect(flatCtx.view.queryTestID("version-fresh-divider-node-1")).toBeNull();
    expect(flatCtx.view.container.querySelector('[data-version-id="v1"]')!.className).not.toContain(
      "opacity-55",
    );
  });

  test("scrolls inline strip to the right edge when 7 versions load asynchronously or freshBatchTaskID activates, without fighting manual scroll", async () => {
    const sevenVersions = [
      makeVer("v1", 1, "t-old"),
      makeVer("v2", 2, "t-old"),
      makeVer("v3", 3, "t-old"),
      makeVer("v4", 4, "t-old"),
      makeVer("v5", 5, "t-fresh"),
      makeVer("v6", 6, "t-fresh"),
      makeVer("v7", 7, "t-fresh"),
    ];
    let resolveVersions!: (items: NodeVersion[]) => void;
    listVersionsSpy?.mockRestore();
    listVersionsSpy = spyOn(Nodes, "listNodeVersions").mockImplementation(
      () =>
        new Promise<NodeVersion[]>((resolve) => {
          resolveVersions = resolve;
        }),
    );

    const expandedStore = createStore<ExpandedVersionStoreState>(() => ({
      expandedNodeID: "node-1",
      freshBatchByNode: new Map(),
    }));
    const noop = () => {};
    const view = await render(
      <VersionSelectorContext
        value={{
          expandedStore,
          setExpandedNodeID: noop,
          onRequestSwitchVersion: async () => ({ apply: null }),
          onPreviewVersionConfig: async () => ({
            basis: { revision: 1, wire_signature: "[]" },
            preview: null,
            versionNumber: 1,
          }),
          onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
          onBranchVersion: async () => ({ status: "failed", message: "" }),
          onStartVersionDrag: noop,
          onDeleteVersion: async () => ({ remaining: sevenVersions, collapsed: false }),
          onRetryVersionConfig: async () => ({ status: "applied", message: "" }),
          onRetryVersionCanvasReload: async () => ({ status: "applied", message: "" }),
          onOpenVersionViewer: noop,
          onVersionListChange: noop,
          onAudioDrawerResize: noop,
        }}
      >
        <VersionSelector
          nodeID="node-1"
          kind="image"
          versionCount={7}
          selectedVersionID="v5"
          taskLocked={false}
          placement="inline"
        />
      </VersionSelectorContext>,
    );

    const scrollEl = view.byTestID("version-strip-node-1").querySelector<HTMLElement>(
      ".version-strip-scroll",
    )!;
    let measuredScrollWidth = 338;
    Object.defineProperty(scrollEl, "scrollWidth", {
      configurable: true,
      get: () => measuredScrollWidth,
    });
    Object.defineProperty(scrollEl, "clientWidth", {
      configurable: true,
      value: 182,
    });

    await act(async () => {
      resolveVersions(sevenVersions);
    });
    await flushMicrotasks(3);
    expect(scrollEl.scrollLeft).toBe(338 - 182);

    // Late freshBatchTaskID activation (adds divider/group padding) re-aligns to the right edge
    measuredScrollWidth = 348;
    await act(async () => {
      expandedStore.setState({
        expandedNodeID: "node-1",
        freshBatchByNode: new Map([["node-1", "t-fresh"]]),
      });
    });
    await flushMicrotasks(2);
    expect(scrollEl.scrollLeft).toBe(348 - 182);

    // Clearing freshBatchTaskID must not override manual scrollLeft
    scrollEl.scrollLeft = 40;
    await act(async () => {
      expandedStore.setState({ expandedNodeID: "node-1", freshBatchByNode: new Map() });
    });
    await flushMicrotasks(2);
    expect(scrollEl.scrollLeft).toBe(40);
  });
});

describe("VersionSelector same-batch direct switch", () => {
  test("switches immediately for matching non-empty batch_id, confirms cross-batch and empty batch_id, and respects task lock", async () => {
    const clock = installPointerClock();
    const versions = [
      makeVer("v1", 1, "t-old"),
      makeVer("v2", 2, "t-batch"),
      makeVer("v3", 3, "t-batch"),
    ];
    const ctx = await mountVersionSelector({
      versions,
      selectedVersionID: "v2",
      freshBatchTaskID: "t-batch",
    });

    // Pointer single-click on same-batch sibling switches immediately after double-click window without dialog
    await act(async () => {
      versionButton(ctx.view, "v3", "inline").dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
      );
    });
    await clock.advance(620);
    expect(ctx.switchCalls).toEqual([{ versionID: "v3", applyConfig: false }]);
    expect(ctx.view.queryTestID("version-switch-dialog")).toBeNull();

    // Keyboard activation (detail: 0) on same-batch sibling switches immediately without dialog
    await click(versionButton(ctx.view, "v2", "inline"));
    await flushMicrotasks(2);
    expect(ctx.switchCalls).toEqual([
      { versionID: "v3", applyConfig: false },
      { versionID: "v2", applyConfig: false },
    ]);
    expect(ctx.view.queryTestID("version-switch-dialog")).toBeNull();

    // Context menu switch on same-batch sibling also switches directly without dialog
    await act(async () => {
      versionButton(ctx.view, "v3", "inline").dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
      );
    });
    await flushMicrotasks(2);
    await click(ctx.view.byTestID("version-context-switch"));
    await flushMicrotasks(2);
    expect(ctx.switchCalls).toHaveLength(3);
    expect(ctx.view.queryTestID("version-switch-dialog")).toBeNull();

    // Double-click still opens preview without switching
    await act(async () => {
      const btn = versionButton(ctx.view, "v2", "inline");
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
      btn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await clock.advance(620);
    expect(ctx.previewCalls).toEqual(["v2"]);
    expect(ctx.switchCalls).toHaveLength(3);

    // Cross-batch switch opens existing confirmation dialog
    await click(versionButton(ctx.view, "v1", "inline"));
    await flushMicrotasks(2);
    expect(ctx.view.queryTestID("version-switch-dialog")).not.toBeNull();
    expect(ctx.switchCalls).toHaveLength(3);
    await ctx.view.unmount();

    // Cloned versions with empty batch_id keep confirmation dialog
    const clonedCtx = await mountVersionSelector({
      versions: [makeVer("c1", 1, ""), makeVer("c2", 2, "")],
      selectedVersionID: "c1",
    });
    await click(versionButton(clonedCtx.view, "c2", "inline"));
    await flushMicrotasks(2);
    expect(clonedCtx.view.queryTestID("version-switch-dialog")).not.toBeNull();
    expect(clonedCtx.switchCalls).toHaveLength(0);
    await clonedCtx.view.unmount();

    // Locked node blocks switch and delete while keeping preview and branch available
    const lockedCtx = await mountVersionSelector({
      versions,
      selectedVersionID: "v2",
      taskLocked: true,
    });
    await click(versionButton(lockedCtx.view, "v3", "inline"));
    await clock.advance(620);
    expect(lockedCtx.switchCalls).toHaveLength(0);
    expect(lockedCtx.view.byTestID<HTMLButtonElement>("version-delete-v3").disabled).toBe(true);
    await act(async () => {
      versionButton(lockedCtx.view, "v3", "inline").dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
      );
    });
    await flushMicrotasks(2);
    expect(
      lockedCtx.view.byTestID("version-context-preview").getAttribute("aria-disabled"),
    ).not.toBe("true");
    expect(
      lockedCtx.view.byTestID("version-context-branch").getAttribute("aria-disabled"),
    ).not.toBe("true");
    expect(
      lockedCtx.view.byTestID("version-context-delete").getAttribute("aria-disabled"),
    ).toBe("true");
  });
});

describe("Canvas freshBatchByNode session-transient lifecycle", () => {
  async function mountFreshBatchCanvas(options: {
    project: Project;
    nodes: CanvasNode[];
    versionsByNode: Record<string, NodeVersion[]>;
    initialTasks: TaskSummary[];
    initialTasksReady?: boolean;
  }) {
    let nodesState = structuredClone(options.nodes);
    const versionsByNode = structuredClone(options.versionsByNode);
    const selectCalls: Array<{ nodeID: string; versionID: string }> = [];
    const backend = createWorkspaceBackend({
      project: options.project,
      nodes: nodesState,
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          return {
            project: structuredClone(options.project),
            nodes: structuredClone(nodesState),
            groups: [],
          };
        }
        if (method === "Nodes.ListNodeVersions") {
          return structuredClone(versionsByNode[String(args[0])] ?? []);
        }
        if (method === "Nodes.GetNode") {
          const found = nodesState.find((entry) => entry.node.id === String(args[0]));
          if (!found) throw new Error('kurobako_err:{"code":"node_not_found"}');
          return structuredClone(found.node);
        }
        if (method === "Nodes.GetNodeConfig") {
          return makeConfig();
        }
        if (method === "Nodes.PreviewConfigOverwrite") {
          return {
            basis: { revision: 1, wire_signature: "[]" },
            needs_confirm: false,
            version_number: 1,
          };
        }
        if (method === "Nodes.SelectNodeVersion") {
          const [nodeID, versionID] = [String(args[0]), String(args[1])];
          selectCalls.push({ nodeID, versionID });
          nodesState = nodesState.map((entry) =>
            entry.node.id === nodeID
              ? { ...entry, node: { ...entry.node, selected_version_id: versionID } }
              : entry,
          );
          return structuredClone(nodesState.find((entry) => entry.node.id === nodeID)!.node);
        }
        return undefined;
      },
    });
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = backend.mygo;
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const canvasRef = createRef<CanvasHandle>();
    const renderCanvas = (projectID: string, tasks: TaskSummary[], tasksReady = true) => (
      <Canvas
        ref={canvasRef}
        projectID={projectID}
        viewport={options.project.viewport}
        taskView={deriveProjectTaskView({ list_tasks: tasks, node_latest_tasks: tasks })}
        tasksReady={tasksReady}
        pendingTaskActions={{}}
        taskActionErrors={{}}
        taskActionNotices={{}}
        onTaskAction={() => {}}
        onDismissTaskActionError={() => {}}
        onMove={() => {}}
        onNodeProjectionChange={() => {}}
        onCanvasReadStateChange={() => {}}
        onFocusNode={() => {}}
      >
        {null}
      </Canvas>
    );
    const view = await render(
      renderCanvas(options.project.id, options.initialTasks, options.initialTasksReady ?? true),
    );
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node-1");

    const updateCanvasState = async (
      projectID: string,
      tasks: TaskSummary[],
      nextNodes?: CanvasNode[],
      nextVersions?: Record<string, NodeVersion[]>,
      tasksReady = true,
    ) => {
      if (nextNodes) nodesState = structuredClone(nextNodes);
      if (nextVersions) {
        Object.assign(versionsByNode, structuredClone(nextVersions));
      }
      await view.rerender(renderCanvas(projectID, tasks, tasksReady));
      await flushMicrotasks(4);
    };
    let resourceRevision = 1;
    const triggerCanvasReload = async (
      nextNodes: CanvasNode[],
      nextVersions?: Record<string, NodeVersion[]>,
    ) => {
      nodesState = structuredClone(nextNodes);
      if (nextVersions) {
        Object.assign(versionsByNode, structuredClone(nextVersions));
      }
      backend.emit("resourceChanged", {
        resource: "project",
        id: options.project.id,
        kind: "updated",
        revision: ++resourceRevision,
      });
      await new Promise((resolve) => setTimeout(resolve, 65));
      await flushMicrotasks(8);
    };

    return { view, canvasRef, selectCalls, updateCanvasState, triggerCanvasReload, backend };
  }

  test("ignores historical terminal tasks, auto-expands selected node on live completion, preserves on same-batch switch, and clears on collapse/cross-batch/deselect/project switch", async () => {
    const project = makeProject({ id: "proj-1", name: "批量项目" });
    const imgVersions = [
      makeVer("v1", 1, "t-old", "image", "node-1"),
      makeVer("v2", 2, "t-fresh", "image", "node-1"),
      makeVer("v3", 3, "t-fresh", "image", "node-1"),
    ];
    const audioVersions = [
      makeVer("a1", 1, "t-a-old", "audio", "node-audio"),
      makeVer("a2", 2, "t-a-fresh", "audio", "node-audio"),
      makeVer("a3", 3, "t-a-fresh", "audio", "node-audio"),
    ];
    const initialNodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({
          id: "node-1",
          type: "image",
          name: "主图",
          version_count: 3,
          selected_version_id: "v2",
        }),
        x: 100,
        y: 100,
        z_index: 1,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "node-2",
          type: "image",
          name: "后台图",
          version_count: 2,
          selected_version_id: "b1",
        }),
        x: 420,
        y: 100,
        z_index: 2,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "node-empty",
          type: "image",
          name: "空图",
          version_count: 1,
          selected_version_id: "e1",
        }),
        x: 740,
        y: 100,
        z_index: 3,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "node-audio",
          type: "audio",
          name: "音频",
          version_count: 3,
          selected_version_id: "a2",
        }),
        x: 100,
        y: 340,
        z_index: 4,
      }),
    ];

    const histTask = batchMembers("t-hist", "node-1", ["succeeded", "succeeded", "succeeded", "succeeded"]);
    const bgRunning = batchMembers("t-bg", "node-2", ["succeeded", "running", "queued", "pending"], { progress: 0.5 });
    const emptyRunning = batchMembers("t-empty", "node-empty", ["running", "queued", "pending", "pending"], { progress: 0.5 });
    const ctx = await mountFreshBatchCanvas({
      project,
      nodes: initialNodes,
      versionsByNode: {
        "node-1": imgVersions,
        "node-2": [
          makeVer("b1", 1, "t-bg", "image", "node-2"),
          makeVer("b2", 2, "t-bg", "image", "node-2"),
        ],
        "node-empty": [makeVer("e1", 1, "t-empty", "image", "node-empty")],
        "node-audio": audioVersions,
      },
      initialTasks: [...histTask, ...bgRunning, ...emptyRunning],
    });

    // Historical terminal task on initial load must NOT auto-expand
    await act(async () => {
      ctx.canvasRef.current?.focusNode("node-1");
    });
    await flushMicrotasks(4);
    expect(ctx.view.queryTestID("version-strip-node-1")).toBeNull();

    // Unselected background node completion must NOT interrupt node-1 or auto-expand node-2
    const bgDone = batchMembers("t-bg", "node-2", ["succeeded", "succeeded", "succeeded", "succeeded"]);
    await ctx.updateCanvasState("proj-1", [...histTask, ...bgDone, ...emptyRunning]);
    expect(ctx.view.queryTestID("version-strip-node-2")).toBeNull();
    expect(ctx.view.queryTestID("version-strip-node-1")).toBeNull();

    // Empty node 1-succeeded + 3-failed partial outcome must NOT force open strip
    await act(async () => {
      ctx.canvasRef.current?.focusNode("node-empty");
    });
    await ctx.updateCanvasState("proj-1", [
      ...histTask,
      ...bgDone,
      ...batchMembers("t-empty", "node-empty", ["succeeded", "failed", "failed", "failed"]),
    ]);
    expect(ctx.view.queryTestID("version-strip-node-empty")).toBeNull();

    // Live completion on selected node-1 (even with versionCount arriving via canvas reload right after) auto-expands with pure visual grouping
    await act(async () => {
      ctx.canvasRef.current?.focusNode("node-1");
    });
    const freshRunning = batchMembers("t-fresh", "node-1", ["succeeded", "running", "queued", "pending"]);
    await ctx.updateCanvasState("proj-1", [...histTask, ...bgDone, ...freshRunning]);
    expect(ctx.view.queryTestID("version-strip-node-1")).toBeNull();

    const freshPartial = batchMembers("t-fresh", "node-1", ["succeeded", "succeeded", "failed", "failed"]);
    await ctx.updateCanvasState("proj-1", [...histTask, ...bgDone, ...freshPartial]);
    await waitFor(
      () => Boolean(ctx.view.queryTestID("version-fresh-group-node-1")),
      "node-1 fresh batch group auto-expanded",
    );
    expect(ctx.view.queryTestID("version-fresh-divider-node-1")).not.toBeNull();
    expect(hasJargonLabels(ctx.view.byTestID("version-strip-node-1").textContent ?? "")).toBe(false);

    // Same-batch direct switch preserves fresh-batch state
    await click(versionButton(ctx.view, "v3", "inline"));
    await flushMicrotasks(6);
    expect(ctx.selectCalls).toContainEqual({ nodeID: "node-1", versionID: "v3" });
    expect(ctx.view.queryTestID("version-fresh-group-node-1")).not.toBeNull();

    // Collapse clears fresh-batch state so reopen renders flat strip
    await click(ctx.view.byTestID("version-collapse-node-1"));
    await flushMicrotasks(4);
    await click(ctx.view.byTestID("version-trigger-node-1"));
    await waitFor(() => Boolean(ctx.view.queryTestID("version-strip-node-1")), "reopened strip");
    expect(ctx.view.queryTestID("version-fresh-group-node-1")).toBeNull();
    expect(ctx.view.queryTestID("version-fresh-divider-node-1")).toBeNull();

    // New live batch on selected node-1 -> switch to non-batch V1 clears fresh-batch state immediately
    const secondRun = batchMembers("t-fresh-2", "node-1", ["running", "queued", "pending", "pending"]);
    await ctx.updateCanvasState("proj-1", [...histTask, ...bgDone, ...secondRun]);
    const v4 = makeVer("v4", 4, "t-fresh-2", "image", "node-1");
    await ctx.triggerCanvasReload(
      initialNodes.map((entry) =>
        entry.node.id === "node-1"
          ? {
              ...entry,
              node: { ...entry.node, version_count: 4, selected_version_id: "v4" },
            }
          : entry,
      ),
      { "node-1": [...imgVersions, v4] },
    );
    await ctx.updateCanvasState("proj-1", [
      ...histTask,
      ...bgDone,
      ...batchMembers("t-fresh-2", "node-1", ["succeeded", "succeeded", "succeeded", "succeeded"]),
    ]);
    await waitFor(
      () => Boolean(ctx.view.queryTestID("version-fresh-group-node-1")),
      "second fresh batch group",
    );
    await click(versionButton(ctx.view, "v1", "inline"));
    await flushMicrotasks(2);
    await click(ctx.view.byTestID("version-switch-confirm"));
    await flushMicrotasks(6);
    expect(ctx.view.queryTestID("version-fresh-group-node-1")).toBeNull();

    // Audio drawer parity + deselect clears fresh-batch state
    await act(async () => {
      ctx.canvasRef.current?.focusNode("node-audio");
    });
    const audioRun = batchMembers("t-a-fresh", "node-audio", ["running", "queued", "pending", "pending"]);
    await ctx.updateCanvasState("proj-1", [...histTask, ...bgDone, ...audioRun]);
    await ctx.updateCanvasState("proj-1", [
      ...histTask,
      ...bgDone,
      ...batchMembers("t-a-fresh", "node-audio", ["succeeded", "succeeded", "cancelled", "cancelled"]),
    ]);
    await waitFor(
      () => Boolean(ctx.view.queryTestID("audio-version-drawer-node-audio")),
      "audio drawer auto-expanded",
    );
    expect(ctx.view.queryTestID("version-fresh-group-node-audio")).not.toBeNull();
    expect(ctx.view.queryTestID("version-fresh-divider-node-audio")).not.toBeNull();
    expect(
      hasJargonLabels(ctx.view.byTestID("audio-version-drawer-node-audio").textContent ?? ""),
    ).toBe(false);

    // Deselecting node-audio clears fresh-batch state
    await act(async () => {
      ctx.canvasRef.current?.focusNode("node-1");
    });
    await flushMicrotasks(4);
    await click(ctx.view.byTestID("version-trigger-node-audio"));
    await waitFor(
      () => Boolean(ctx.view.queryTestID("audio-version-drawer-node-audio")),
      "reopened audio drawer",
    );
    expect(ctx.view.queryTestID("version-fresh-group-node-audio")).toBeNull();

    // Verify task-before-canvas race: task finishes while version_count is still 0, then canvas reload lands version_count=2
    const raceRun = batchMembers("t-race", "node-race", ["running", "queued", "pending", "pending"]);
    const raceNodes: CanvasNode[] = [
      ...initialNodes,
      makeCanvasNode({
        node: makeNode({
          id: "node-race",
          type: "image",
          name: "竞态图",
          version_count: 0,
          selected_version_id: "",
        }),
        x: 420,
        y: 340,
        z_index: 5,
      }),
    ];
    await ctx.triggerCanvasReload(raceNodes, { "node-race": [] });
    await act(async () => {
      ctx.canvasRef.current?.focusNode("node-race");
    });
    await ctx.updateCanvasState("proj-1", [...histTask, ...bgDone, ...raceRun]);
    await ctx.updateCanvasState("proj-1", [
      ...histTask,
      ...bgDone,
      ...batchMembers("t-race", "node-race", ["succeeded", "succeeded", "failed", "failed"]),
    ]);
    expect(ctx.view.queryTestID("version-strip-node-race")).toBeNull();
    await ctx.triggerCanvasReload(
      raceNodes.map((entry) =>
        entry.node.id === "node-race"
          ? {
              ...entry,
              node: { ...entry.node, version_count: 2, selected_version_id: "r1" },
            }
          : entry,
      ),
      {
        "node-race": [
          makeVer("r1", 1, "t-race", "image", "node-race"),
          makeVer("r2", 2, "t-race", "image", "node-race"),
        ],
      },
    );
    await waitFor(
      () => Boolean(ctx.view.queryTestID("version-fresh-group-node-race")),
      "race node auto-expanded after canvas reload",
    );

    // Switching projects clears fresh-batch state and ignores historical terminal tasks in new project
    await ctx.updateCanvasState(
      "proj-2",
      batchMembers("t-proj2-hist", "node-1", ["succeeded", "succeeded", "succeeded", "succeeded"], {
        project_id: "proj-2",
      }),
    );
    expect(ctx.view.queryTestID("version-fresh-group-node-1")).toBeNull();
    expect(ctx.view.queryTestID("version-strip-node-1")).toBeNull();
  });

  test("waits for tasksReady before seeding historical tasks, then auto-expands ultra-fast terminal batches across initial and switched projects", async () => {
    const project = makeProject({ id: "proj-fast-1", name: "极快批次项目" });
    const node1Versions = [
      makeVer("v1", 1, "t-hist", "image", "node-1"),
      makeVer("v2", 2, "t-fast", "image", "node-1"),
      makeVer("v3", 3, "t-fast", "image", "node-1"),
    ];
    const node2Versions = [
      makeVer("b1", 1, "t-fast-bg", "image", "node-2"),
      makeVer("b2", 2, "t-fast-bg", "image", "node-2"),
    ];
    const initialNodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({
          id: "node-1",
          type: "image",
          name: "主图",
          version_count: 3,
          selected_version_id: "v2",
        }),
        x: 100,
        y: 100,
        z_index: 1,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "node-2",
          type: "image",
          name: "后台图",
          version_count: 2,
          selected_version_id: "b1",
        }),
        x: 420,
        y: 100,
        z_index: 2,
      }),
    ];

    // 1. 加载态空快照到达时不得提前置位 seeded
    const ctx = await mountFreshBatchCanvas({
      project,
      nodes: initialNodes,
      versionsByNode: { "node-1": node1Versions, "node-2": node2Versions },
      initialTasks: [],
      initialTasksReady: false,
    });
    await act(async () => {
      ctx.canvasRef.current?.focusNode("node-1");
    });
    await flushMicrotasks(4);

    // 2. 首次真实快照到达：历史终态批次只做基线登记，绝不误触发自动展开
    const histTask = batchMembers("t-hist", "node-1", ["succeeded", "succeeded", "succeeded", "succeeded"], {
      project_id: "proj-fast-1",
    });
    await ctx.updateCanvasState("proj-fast-1", histTask, undefined, undefined, true);
    expect(ctx.view.queryTestID("version-strip-node-1")).toBeNull();
    expect(ctx.view.queryTestID("version-fresh-group-node-1")).toBeNull();

    // 3. 未选中节点极快直达终态，不打断当前选中节点也不自动展开
    const bgFast = batchMembers("t-fast-bg", "node-2", ["succeeded", "succeeded"], {
      project_id: "proj-fast-1",
    });
    await ctx.updateCanvasState("proj-fast-1", [...histTask, ...bgFast], undefined, undefined, true);
    expect(ctx.view.queryTestID("version-strip-node-2")).toBeNull();
    expect(ctx.view.queryTestID("version-strip-node-1")).toBeNull();

    // 4. 选中节点新批次跳过所有活跃快照直达终态（<50ms），稳定触发自动展开与视觉分组
    const fastBatch = batchMembers("t-fast", "node-1", ["succeeded", "succeeded", "failed", "failed"], {
      project_id: "proj-fast-1",
    });
    await ctx.updateCanvasState("proj-fast-1", [...histTask, ...bgFast, ...fastBatch], undefined, undefined, true);
    await waitFor(
      () => Boolean(ctx.view.queryTestID("version-fresh-group-node-1")),
      "fast batch auto-expanded with visual group",
    );
    expect(ctx.view.queryTestID("version-fresh-divider-node-1")).not.toBeNull();

    // 5. 切换项目后先经历加载态再进入就绪态：历史终态不误展开，其后的极快新批次正常展开
    await ctx.updateCanvasState("proj-fast-2", [], undefined, undefined, false);
    expect(ctx.view.queryTestID("version-fresh-group-node-1")).toBeNull();
    expect(ctx.view.queryTestID("version-strip-node-1")).toBeNull();

    const p2Hist = batchMembers("t-p2-hist", "node-1", ["succeeded", "succeeded", "succeeded", "succeeded"], {
      project_id: "proj-fast-2",
    });
    await ctx.updateCanvasState("proj-fast-2", p2Hist, undefined, undefined, true);
    await act(async () => {
      ctx.canvasRef.current?.focusNode("node-1");
    });
    await flushMicrotasks(4);
    expect(ctx.view.queryTestID("version-strip-node-1")).toBeNull();

    const p2Fast = batchMembers("t-p2-fast", "node-1", ["succeeded", "succeeded"], {
      project_id: "proj-fast-2",
    });
    await ctx.updateCanvasState(
      "proj-fast-2",
      [...p2Hist, ...p2Fast],
      undefined,
      {
        "node-1": [
          makeVer("p2v1", 1, "t-p2-hist", "image", "node-1"),
          makeVer("p2v2", 2, "t-p2-fast", "image", "node-1"),
          makeVer("p2v3", 3, "t-p2-fast", "image", "node-1"),
        ],
      },
      true,
    );
    await waitFor(
      () => Boolean(ctx.view.queryTestID("version-fresh-group-node-1")),
      "switched project fast batch auto-expanded",
    );
  });
});

describe("NodeFrame audio external task badge", () => {
  test("places audio task chip outside card beside node name while keeping progress bar inside and image chip inset", async () => {
    const editorStore = createStore<NodeNameEditorStoreState>(() => ({ editor: null }));
    const audioTask = deriveTaskUnit(
      batchMembers("t-audio-run", "audio-1", ["succeeded", "submitting", "pending"], {
        node_kind: "audio",
        progress: 0.4,
      }),
    );
    const imageTask = deriveTaskUnit(
      batchMembers("t-image-partial", "img-1", ["succeeded", "succeeded", "succeeded", "failed"], {
        node_kind: "image",
      }),
    );

    const view = await render(
      <ReactFlowProvider>
        <NodeNameContext
          value={{
            editorStore,
            nameFor: () => undefined,
            beginRename: () => {},
            closeRename: () => {},
            saveRename: async () => true,
          }}
        >
          <NodeFrame
            nodeID="audio-1"
            name="海港配音-超长文件名验证省略"
            variant="audio"
            media={media("a1", "audio")}
            taskLocked
            displayTask={audioTask}
          >
            <span data-testid="audio-card-body">海港配音-V1.wav</span>
          </NodeFrame>
          <NodeFrame
            nodeID="img-1"
            name="海港分镜"
            variant="image"
            media={media("i1", "image")}
            displayTask={imageTask}
          >
            <span data-testid="img-card-body">img</span>
          </NodeFrame>
        </NodeNameContext>
      </ReactFlowProvider>,
    );

    const audioCard = view.container.querySelector('[data-canvas-main-card="audio-1"]')!;
    const audioBadge = view.byTestID("node-task-badge-audio-1");
    const audioProgress = view.byTestID("node-task-progress-audio-1");
    const audioNameLabel = view.byTestID("node-name-label-floating-audio-1");
    const audioNameControl = audioNameLabel.closest(".node-name-control")!;

    expect(audioCard.contains(audioBadge)).toBe(false);
    expect(audioCard.contains(audioProgress)).toBe(true);
    expect(audioBadge.parentElement).toBe(audioNameControl.parentElement);
    expect(audioBadge.textContent).toContain("1/3");

    await act(async () => {
      editorStore.setState({ editor: { nodeID: "audio-1", returnFocus: null } });
    });
    expect(audioNameControl.contains(view.byTestID("node-name-input-floating-audio-1"))).toBe(true);

    const imgCard = view.container.querySelector('[data-canvas-main-card="img-1"]')!;
    const imgBadge = view.byTestID("node-task-badge-img-1");
    expect(imgCard.contains(imgBadge)).toBe(true);
    expect(imgBadge.textContent).toContain("3/4");
  });
});
