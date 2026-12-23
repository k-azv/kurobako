import { afterEach, describe, expect, test } from "bun:test";
import { registerEntityFlusher } from "@/api/useEntityWriter";
import { createCanvasNodeActions } from "@/features/canvas/canvasAssetActions";
import { flushMicrotasks } from "./helpers/dom";
import { registerCleanup } from "./setup";

afterEach(() => void Reflect.deleteProperty(globalThis, "mygo"));

function createNodeActions(options: {
  log?: string[];
  flusher?: { nodeID: string; gate: Promise<void> };
  edges?: ReadonlyArray<{ id: string; source: string; target: string }>;
  run: <Value>(work: () => Promise<Value>) => Promise<Value>;
}) {
  const log = options.log ?? [];
  if (options.flusher) {
    const unregister = registerEntityFlusher(
      () => options.flusher!.nodeID,
      async () => {
        log.push(`flush:${options.flusher!.nodeID}`);
        await options.flusher!.gate;
      },
    );
    registerCleanup(unregister);
  }
  return createCanvasNodeActions({
    projectID: "project",
    rejectTaskLockedContentChange: () => false,
    canvas: { current: null },
    run: options.run,
    records: { current: [] },
    replaceMedia: async () => {},
    setMenu: () => {},
    createMedia: async () => "",
    setConfigurationNode: () => {},
    setEditing: () => {},
    setViewer: () => {},
    isTaskLocked: () => false,
    textSaver: {
      discardTextState: (nodeID: string) => log.push(`discard:${nodeID}`),
    } as never,
    setSaveLibrarySource: () => {},
    setError: () => {},
    setSavePromptSource: () => {},
    editorRequest: { current: 0 },
    bumpTextRevision: () => {},
    editorSession: { current: 0 },
    editing: null,
    taskViewRef: { current: { lockedNodeIDs: new Set<string>() } as never },
    audioDrawerHeights: { current: new Map<string, number>() },
    closeMatchingNodeUI: () => {},
    reloadCanvas: async () => {
      log.push("reload");
    },
    edgesRef: { current: (options.edges ?? []) as never },
    connectionVisibility: {
      isEdgeInteractive: () => true,
      endDrag: () => {},
      revealCreatedEdges: () => {},
    },
    connectionDrag: { current: null },
    exportCoordinator: {} as never,
  });
}

describe("canvas reference writes serialize with prompt sessions", () => {
  test("single-wire changeReference flushes target prompt session before serialized reference IPC", async () => {
    const log: string[] = [];
    const gate = Promise.withResolvers<void>();
    registerCleanup(() => gate.resolve());
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Nodes.AddNodeReference") {
            log.push(`add:${String(args[0])}->${String(args[1])}`);
            return undefined;
          }
          if (method === "Nodes.RemoveNodeReference") {
            log.push(`remove:${String(args[0])}->${String(args[1])}`);
            return undefined;
          }
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });
    const actions = createNodeActions({
      log,
      flusher: { nodeID: "target", gate: gate.promise },
      run: (work) => work(),
    });

    const connectPromise = actions.changeReference("source", "target", true);
    await flushMicrotasks(3);
    expect(log).toEqual(["flush:target"]);
    gate.resolve();
    await connectPromise;
    expect(log).toEqual(["flush:target", "add:source->target", "reload"]);
  });

  test("deleteNodes flushes surviving removed-edge targets and skips deleting targets", async () => {
    const log: string[] = [];
    const gate = Promise.withResolvers<void>();
    registerCleanup(() => gate.resolve());
    const tasks: Promise<unknown>[] = [];
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Projects.DeleteCanvasSelection") {
            log.push(`delete:${(args[1] as string[]).join(",")}`);
            return { nodes: [], references: [] };
          }
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });
    const actions = createNodeActions({
      log,
      flusher: { nodeID: "target", gate: gate.promise },
      run: (work) => {
        const promise = work();
        tasks.push(promise);
        return promise;
      },
    });

    actions.deleteNodes(["source"], [{ id: "edge-1", source: "source", target: "target" }]);
    await flushMicrotasks(3);
    expect(log).toEqual(["flush:target"]);
    gate.resolve();
    await Promise.all(tasks);
    expect(log).toEqual([
      "flush:target",
      "delete:source",
      "discard:source",
      "reload",
    ]);

    log.length = 0;
    tasks.length = 0;
    actions.deleteNodes(
      ["source", "target"],
      [{ id: "edge-2", source: "source", target: "target" }],
    );
    await Promise.all(tasks);
    expect(log).toEqual(["delete:source,target", "discard:source", "discard:target", "reload"]);
  });

  test("deleteNodes flushes surviving downstream targets of implicit removed edges without selected edges", async () => {
    const log: string[] = [];
    const gate = Promise.withResolvers<void>();
    registerCleanup(() => gate.resolve());
    const tasks: Promise<unknown>[] = [];
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Projects.DeleteCanvasSelection") {
            log.push(`delete:${(args[1] as string[]).join(",")}`);
            return { nodes: [], references: [] };
          }
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });
    const actions = createNodeActions({
      log,
      flusher: { nodeID: "target", gate: gate.promise },
      edges: [
        { id: "edge-1", source: "source", target: "target" },
        { id: "edge-2", source: "source", target: "deleted-target" },
      ],
      run: (work) => {
        const promise = work();
        tasks.push(promise);
        return promise;
      },
    });

    actions.deleteNodes(["source", "deleted-target"]);
    await flushMicrotasks(3);
    expect(log).toEqual(["flush:target"]);
    gate.resolve();
    await Promise.all(tasks);
    expect(log).toEqual(["flush:target", "delete:source,deleted-target", "discard:source", "discard:deleted-target", "reload"]);
  });
});
