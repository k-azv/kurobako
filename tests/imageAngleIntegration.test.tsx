import { act, createElement, useState } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import {
  RECENTLY_CREATED_EDGE_FADE_MS,
  RECENTLY_CREATED_EDGE_HOLD_MS,
} from "@/features/canvas/canvasConnectionFeedback";
import { canvasStore } from "@/features/canvas/canvasStore";
import { useCanvasDerivedImageEditor } from "@/features/canvas/useCanvasDerivedImageEditor";
import type { DerivedImageEditTarget } from "@/components/shared/workspaceContracts";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
import {
  type CanvasNode,
  type NodeVersion,
  type Project,
  type SubmitImageAngleTaskRequest,
  type SubmitImageEditTaskResult,
} from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, render, setInput, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeModelSummary,
  makeNode,
  makeProject,
  makeTaskSummary,
  makeVersion,
} from "./helpers/factories";
import {
  flushResizeObservers,
  prepareCanvasFeedbackTestEnvironment,
} from "./helpers/canvasConnectionFeedback";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();
prepareCanvasFeedbackTestEnvironment();

afterEach(() => {
  resetLocaleForTest();
});

const imagePreview = (name: string, overrides: Partial<ReturnType<typeof makeMediaPreview>> = {}) =>
  makeMediaPreview({
    name,
    media_url: `/media/${encodeURIComponent(name)}.png`,
    mime_type: "image/png",
    size_bytes: 2048,
    width: 1280,
    height: 720,
    has_metadata: false,
    has_derivation: false,
    ...overrides,
  });

interface Deferred<Value> {
  promise: Promise<Value>;
  resolve: (value: Value) => void;
  reject: (reason?: unknown) => void;
}

function deferred<Value>(): Deferred<Value> {
  let resolve!: (value: Value) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Value>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MountAngleWorkspaceOptions {
  sourceMediaSize?: { width: number; height: number };
  naturalWidth?: number;
  naturalHeight?: number;
  versionPreview?: {
    versions: NodeVersion[];
    selectedVersionID: string;
  };
  onSubmit?: (req: SubmitImageAngleTaskRequest) => Promise<SubmitImageEditTaskResult> | SubmitImageEditTaskResult;
  onReload?: (
    defaultReload: () => Promise<{ project: Project; nodes: CanvasNode[]; groups: never[] }>,
  ) => Promise<unknown>;
}

function mountAngleWorkspace(options: MountAngleWorkspaceOptions = {}) {
  const project = makeProject({ id: "proj-angle-1", viewport: { x: 0, y: 0, zoom: 1 } });
  const sourceMedia = imagePreview("原图", {
    width: options.sourceMediaSize?.width ?? 1280,
    height: options.sourceMediaSize?.height ?? 720,
    has_metadata: true,
    has_derivation: false,
  });
  const selectedVersion = options.versionPreview?.versions.find(
    (version) => version.id === options.versionPreview?.selectedVersionID,
  );
  const sourceNode = makeCanvasNode({
    node: makeNode({
      id: "src-1",
      type: "image",
      name: "分镜一",
      media: selectedVersion?.media ?? sourceMedia,
      current_asset_id: selectedVersion?.output_asset_id ?? "asset-src-1",
      version_count: options.versionPreview?.versions.length ?? 1,
      selected_version_id: options.versionPreview?.selectedVersionID ?? "v1",
      node_references: [],
    }),
    x: 100,
    y: 100,
    width: 224,
    height: 126,
  });
  const nodes: CanvasNode[] = [sourceNode];
  const submissions: SubmitImageAngleTaskRequest[] = [];
  const fetchedPaths: string[] = [];
  const eventOrder: string[] = [];
  let createdSeq = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    let raw: string;
    if (typeof input === "string") raw = input;
    else if (input instanceof URL) raw = input.toString();
    else raw = input.url;
    const url = new URL(raw, "http://127.0.0.1:41234");
    fetchedPaths.push(url.pathname);
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }) as typeof fetch;

  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let objectCounter = 0;
  URL.createObjectURL = () => `blob:angle-integration-${++objectCounter}`;
  URL.revokeObjectURL = () => {};

  const originalImage = globalThis.Image;
  class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = options.naturalWidth ?? 1280;
    naturalHeight = options.naturalHeight ?? 720;
    private currentSrc = "";
    get src() {
      return this.currentSrc;
    }
    set src(value: string) {
      this.currentSrc = value;
      if (value) {
        queueMicrotask(() => {
          if (this.currentSrc === value) this.onload?.();
        });
      }
    }
  }
  globalThis.Image = MockImage as unknown as typeof Image;

  const backend = createWorkspaceBackend({
    project,
    nodes,
    handle: async (method, args) => {
      if (method === "Assets.ImageUploadURL") {
        return "http://127.0.0.1:41234/upload";
      }
      if (method === "Generation.ListImageEditModels") {
        return {
          protected_mode: false,
          models: [
            makeModelSummary({
              provider_id: "provider-minimax",
              provider_name: "MiniMax",
              model_id: "MiniMax-H3-Image",
              display_name: "MiniMax-H3-Image",
            }),
          ],
        };
      }
      if (method === "Assets.GetAssetMetadata") return null;
      if (method === "Nodes.GetNodeConfig") return null;
      if (method === "Nodes.SubmitImageAngleTask") {
        eventOrder.push("submit");
        const req = args[0] as SubmitImageAngleTaskRequest;
        submissions.push(req);
        if (options.onSubmit) {
          return await options.onSubmit(req);
        }
        createdSeq += 1;
        const linkedEdge = req.source_asset_id === sourceNode.node.current_asset_id;
        const createdNode = makeCanvasNode({
          node: makeNode({
            id: `angle-${createdSeq}`,
            type: "image",
            name: `分镜一 换视角${createdSeq > 1 ? ` ${createdSeq}` : ""}`,
            name_is_auto: true,
            type_locked: true,
            current_asset_id: "",
            node_references: linkedEdge
              ? [
                  {
                    source_node_id: req.source_node_id,
                    source_type: "image",
                    current_asset_id: req.source_asset_id,
                    media: sourceMedia,
                  },
                ]
              : [],
          }),
          x: 360,
          y: 100,
          width: 224,
          height: 126,
        });
        nodes.push(structuredClone(createdNode));
        return {
          node: createdNode,
          source_node_id: req.source_node_id,
          task: makeTaskSummary({ id: `task-angle-${createdSeq}`, node_id: createdNode.node.id }),
          linked_edge: linkedEdge,
        };
      }
      if (method === "Nodes.ListNodeVersions") {
        return structuredClone(options.versionPreview?.versions ?? []);
      }
      if (method === "Projects.GetCanvas") {
        if (submissions.length > 0) eventOrder.push("reload");
        const defaultReload = async () => ({
          project: structuredClone(project),
          nodes: structuredClone(nodes),
          groups: [],
        });
        if (submissions.length > 0 && options.onReload) {
          return await options.onReload(defaultReload);
        }
        return await defaultReload();
      }
      if (method === "Projects.SaveCanvasLayouts") {
        eventOrder.push("flush-layout");
        return undefined;
      }
      return undefined;
    },
  });

  registerCleanup(() => {
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    globalThis.Image = originalImage;
  });

  return { project, sourceMedia, nodes, submissions, fetchedPaths, eventOrder, backend };
}

async function openAngleModalFromCanvasMenu(
  view: Awaited<ReturnType<typeof mountWorkspace>>,
): Promise<void> {
  await act(async () => {
    canvasStore.getState().selectOnlyNode("src-1");
  });
  await waitFor(
    () => view.queryTestID("node-action-bar")?.dataset.nodeId === "src-1",
    "image action bar visible",
  );
  await click(view.byTestID("node-action-bar-edit"));
  await waitFor(() => Boolean(view.queryTestID("node-action-bar-angle")), "angle menu item");
  await click(view.byTestID("node-action-bar-angle"));
  await waitFor(
    () =>
      Boolean(view.queryTestID("image-angle-modal")) &&
      Boolean(view.queryTestID("image-angle-card")) &&
      Boolean(view.queryTestID("image-angle-model-select")?.textContent?.includes("MiniMax-H3-Image")),
    "angle modal ready",
  );
}

async function selectOption(
  view: Awaited<ReturnType<typeof mountWorkspace>>,
  triggerTestID: string,
  optionTestID: string,
): Promise<void> {
  await click(view.byTestID(triggerTestID));
  await waitFor(
    () => Boolean(document.querySelector(`[data-testid="${optionTestID}"]`)),
    optionTestID,
  );
  await click(document.querySelector<HTMLElement>(`[data-testid="${optionTestID}"]`)!);
  await flushMicrotasks(2);
}

describe("useCanvasDerivedImageEditor angle orchestration", () => {
  const hookSourceMedia = imagePreview("钩子源图", { width: 1280, height: 720 });
  const hookSourceNode = () =>
    makeCanvasNode({
      node: makeNode({
        id: "src-1",
        type: "image",
        name: "分镜一",
        media: hookSourceMedia,
        current_asset_id: "asset-src-1",
      }),
      x: 100,
      y: 100,
      width: 224,
      height: 126,
    });
  const hookAnglePayload = {
    providerID: "provider-minimax",
    modelID: "MiniMax-H3-Image",
    params: {
      azimuth: 45,
      elevation: 10,
      distance: "original" as const,
      extra_prompt: "",
    },
  };

  function installHookMygo(
    handler: (req: SubmitImageAngleTaskRequest) => Promise<SubmitImageEditTaskResult> | SubmitImageEditTaskResult,
  ) {
    const calls: SubmitImageAngleTaskRequest[] = [];
    const backend = createWorkspaceBackend({
      handle: async (method, args) => {
        if (method === "Nodes.SubmitImageAngleTask") {
          const req = args[0] as SubmitImageAngleTaskRequest;
          calls.push(req);
          return await handler(req);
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
    return calls;
  }

  function makeHookCreatedNode(positionX: number, positionY: number): CanvasNode {
    return makeCanvasNode({
      node: makeNode({
        id: "angle-hook-1",
        type: "image",
        name: "分镜一 换视角",
        name_is_auto: true,
        type_locked: true,
        current_asset_id: "",
        node_references: [
          {
            source_node_id: "src-1",
            source_type: "image",
            current_asset_id: "asset-src-1",
            media: hookSourceMedia,
          },
        ],
      }),
      x: positionX,
      y: positionY,
      width: 224,
      height: 126,
    });
  }

  test("flushes layouts before submitting via RPC, closes modal immediately on admission, reveals edge only when linked_edge is true, and hands off focus", async () => {
    const submitGate = deferred<SubmitImageEditTaskResult>();
    const reloadGate = deferred<void>();
    let createdNode: CanvasNode | null = null;
    const requests = installHookMygo(async () => {
      createdNode = makeHookCreatedNode(360, 100);
      return await submitGate.promise;
    });

    const events: string[] = [];
    const flushPendingCanvasLayouts = async () => {
      events.push("flush");
    };
    const run = async <Value,>(
      work: () => Promise<Value>,
      _reportError?: boolean,
    ): Promise<Value> => {
      events.push("run");
      return await work();
    };
    let apiRef: ReturnType<typeof useCanvasDerivedImageEditor> | null = null;
    let targetRef: DerivedImageEditTarget | null = null;
    const HookHarness = ({ projectID }: { projectID: string }) => {
      const [target, setTarget] = useState<DerivedImageEditTarget | null>(null);
      targetRef = target;
      apiRef = useCanvasDerivedImageEditor({
        projectID,
        target,
        setTarget,
        flow: { current: null },
        flushPendingCanvasLayouts,
        run,
        reloadCanvas: async () => {
          events.push("reload");
          await reloadGate.promise;
          const node = createdNode;
          if (node) {
            canvasStore.getState().applySnapshot({
              project: makeProject({ id: projectID }),
              nodes: [hookSourceNode(), node],
              groups: [],
            });
          }
        },
        setConfigurationNode: (updater) => {
          if (typeof updater === "function") updater(null);
          events.push("set-config");
        },
        setExpandedVersionNodeID: (updater) => {
          if (typeof updater === "function") updater(null);
          events.push("set-version");
        },
        closeEditing: () => {},
        closeViewer: () => {},
        revealCreatedEdges: (sourceIDs, targetID) => {
          events.push(`reveal:${Array.from(sourceIDs).join(",")}->${targetID}`);
        },
        showNotice: (text) => {
          events.push(`notice:${text}`);
        },
        handoffFocusToNodeCard: (nodeID) => {
          events.push(`focus:${nodeID}`);
        },
      });
      return null;
    };

    const view = await render(createElement(HookHarness, { projectID: "proj-hook" }));
    canvasStore.getState().applySnapshot({
      project: makeProject({ id: "proj-hook" }),
      nodes: [hookSourceNode()],
      groups: [],
    });
    await act(async () => {
      apiRef!.openFromNode("angle", "src-1");
    });
    expect(targetRef).toMatchObject({ mode: "angle", sourceNodeID: "src-1" });
    events.length = 0;

    let commitPromise!: Promise<void>;
    await act(async () => {
      commitPromise = apiRef!.commit({
        mode: "angle",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: hookSourceMedia,
        payload: hookAnglePayload,
      });
      await Promise.resolve();
    });
    await waitFor(() => requests.length === 1, "angle RPC started");
    expect(events).toEqual(["flush"]);
    expect(requests[0]).toEqual({
      project_id: "proj-hook",
      source_node_id: "src-1",
      source_asset_id: "asset-src-1",
      provider_id: "provider-minimax",
      model_id: "MiniMax-H3-Image",
      azimuth: 45,
      elevation: 10,
      distance: "original",
      extra_prompt: "",
      source_bounds: { x: 0, y: 0, width: 0, height: 0, valid: false },
    });

    submitGate.resolve({
      node: createdNode!,
      source_node_id: "src-1",
      task: makeTaskSummary({ id: "task-1", node_id: createdNode!.node.id }),
      linked_edge: true,
    });
    await waitFor(() => events.includes("reload"), "reload started");
    // Modal closes immediately upon admission, before reload settles
    expect(targetRef).toBeNull();
    reloadGate.resolve();
    await act(async () => {
      await commitPromise;
    });
    expect(events).toEqual([
      "flush",
      "run",
      "reload",
      "set-config",
      "set-version",
      "reveal:src-1->angle-hook-1",
      "notice:已创建视角节点「分镜一 换视角」",
      "focus:angle-hook-1",
    ]);
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["angle-hook-1"]);
    await view.unmount();
  });

  test("skips RPC when project switches during layout flush and drops stale callbacks when switching during reload", async () => {
    let holdFlush = true;
    let holdReload = false;
    const flushGate = deferred<void>();
    const reloadGate = deferred<void>();
    const requests = installHookMygo(async () => ({
      node: makeHookCreatedNode(360, 100),
      source_node_id: "src-1",
      task: makeTaskSummary({ id: "task-1", node_id: "angle-hook-1" }),
      linked_edge: false,
    }));

    const events: string[] = [];
    let apiRef: ReturnType<typeof useCanvasDerivedImageEditor> | null = null;
    let targetRef: DerivedImageEditTarget | null = null;
    const HookHarness = ({ projectID }: { projectID: string }) => {
      const [target, setTarget] = useState<DerivedImageEditTarget | null>(null);
      targetRef = target;
      apiRef = useCanvasDerivedImageEditor({
        projectID,
        target,
        setTarget,
        flow: { current: null },
        flushPendingCanvasLayouts: async () => {
          events.push("flush");
          if (holdFlush) await flushGate.promise;
        },
        run: async <Value,>(work: () => Promise<Value>) => {
          events.push("run");
          return await work();
        },
        reloadCanvas: async () => {
          events.push("reload");
          if (holdReload) await reloadGate.promise;
        },
        setConfigurationNode: () => {
          events.push("set-config");
        },
        setExpandedVersionNodeID: () => {
          events.push("set-version");
        },
        closeEditing: () => {},
        closeViewer: () => {},
        revealCreatedEdges: () => {
          events.push("reveal");
        },
        showNotice: () => {
          events.push("notice");
        },
        handoffFocusToNodeCard: () => {
          events.push("focus");
        },
      });
      return null;
    };

    const view = await render(createElement(HookHarness, { projectID: "proj-hook-a" }));
    canvasStore.getState().applySnapshot({
      project: makeProject({ id: "proj-hook-a" }),
      nodes: [hookSourceNode()],
      groups: [],
    });
    await act(async () => {
      apiRef!.openFromNode("angle", "src-1");
    });
    events.length = 0;

    // 1. 布局冲刷期间切项目 → 不发起提交
    const flushCommit = apiRef!.commit({
      mode: "angle",
      sourceNodeID: "src-1",
      sourceAssetID: "asset-src-1",
      media: hookSourceMedia,
      payload: hookAnglePayload,
    });
    await waitFor(() => events.includes("flush"), "flush started");
    await view.rerender(createElement(HookHarness, { projectID: "proj-hook-b" }));
    flushGate.resolve();
    await act(async () => {
      await flushCommit;
    });
    expect(events).toEqual(["flush"]);
    expect(requests).toHaveLength(0);
    expect(targetRef).toBeNull();

    // 2. 正常流程进入 reload 期间切项目 → 丢弃后置收口回调
    holdFlush = false;
    holdReload = true;
    await act(async () => {
      apiRef!.openFromNode("angle", "src-1");
    });
    events.length = 0;
    const staleSuccess = apiRef!.commit({
      mode: "angle",
      sourceNodeID: "src-1",
      sourceAssetID: "asset-src-1",
      media: hookSourceMedia,
      payload: hookAnglePayload,
    });
    await waitFor(() => events.includes("reload"), "reload started");
    expect(requests).toHaveLength(1);
    await view.rerender(createElement(HookHarness, { projectID: "proj-hook-c" }));
    reloadGate.resolve();
    await act(async () => {
      await staleSuccess;
    });
    expect(events).toEqual(["flush", "run", "reload"]);
    await view.unmount();
  });
});

describe("Canvas image angle entry and orchestration", () => {
  test("opens the angle modal from the node context menu, submits via RPC, echoes hidden edges when linked, and hands back focus and notice", async () => {
    const clock = installFakeClock(150);
    const harness = mountAngleWorkspace();
    const view = await mountWorkspace({ mygo: harness.backend.mygo, project: harness.project });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"] .node-main-card')),
      "canvas ready",
    );

    await click(view.byTestID("canvas-connection-visibility-trigger"));
    await waitFor(
      () => Boolean(view.queryTestID("canvas-connection-visibility-hidden")),
      "visibility menu",
    );
    await click(view.byTestID("canvas-connection-visibility-hidden"));
    await waitFor(
      () => !view.queryTestID("canvas-connection-visibility-menu"),
      "visibility menu closed",
    );

    await act(async () => {
      canvasStore.getState().selectOnlyNode("src-1");
    });
    await waitFor(
      () => view.queryTestID("node-action-bar")?.dataset.nodeId === "src-1",
      "image action bar visible",
    );
    await click(view.byTestID("node-action-bar-edit"));
    await waitFor(() => Boolean(view.queryTestID("node-action-bar-angle")), "angle menu item");
    const editMenuIDs = Array.from(
      view.byTestID("node-action-bar-edit-menu").querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).map((item) => item.dataset.testid ?? "");
    expect(editMenuIDs).toEqual([
      "node-action-bar-crop",
      "node-action-bar-annotate",
      "node-action-bar-inpaint",
      "node-action-bar-angle",
    ]);
    await click(view.byTestID("node-action-bar-angle"));
    await waitFor(
      () =>
        Boolean(view.queryTestID("image-angle-modal")) &&
        Boolean(view.queryTestID("image-angle-card")) &&
        Boolean(view.queryTestID("image-angle-model-select")?.textContent?.includes("MiniMax-H3-Image")),
      "angle modal ready",
    );

    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-front_right");
    await setInput(view.byTestID<HTMLInputElement>("image-angle-extra-input"), "保留红色外套");
    await click(view.byTestID("image-angle-submit"));

    await waitFor(
      () =>
        view.queryTestID("image-angle-modal") === null &&
        harness.submissions.length === 1 &&
        canvasStore.getState().records.some((record) => record.node.id === "angle-1"),
      "angle task submitted and canvas reloaded",
    );

    expect(harness.submissions[0]).toEqual({
      project_id: "proj-angle-1",
      source_node_id: "src-1",
      source_asset_id: "asset-src-1",
      provider_id: "provider-minimax",
      model_id: "MiniMax-H3-Image",
      azimuth: 45,
      elevation: 10,
      distance: "original",
      extra_prompt: "保留红色外套",
      source_bounds: { x: 0, y: 0, width: 0, height: 0, valid: false },
    });
    expect(harness.eventOrder).toEqual(["submit", "reload"]);

    const created = canvasStore.getState().records.find((record) => record.node.id === "angle-1")!;
    expect(created.node.name).toBe("分镜一 换视角");
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["angle-1"]);

    const notice = view.byTestID("canvas-notice");
    expect(notice.textContent).toBe("已创建视角节点「分镜一 换视角」");
    await flushMicrotasks(4);
    await flushResizeObservers();
    const renderedEdgeClass = () =>
      document
        .querySelector<SVGElement>('.react-flow__edge[data-id="src-1->angle-1"]')
        ?.getAttribute("class") ?? "";
    expect(renderedEdgeClass()).toContain("is-connection-feedback");
    expect(renderedEdgeClass()).toContain("is-recently-created");
    await clock.advance(RECENTLY_CREATED_EDGE_HOLD_MS);
    expect(renderedEdgeClass()).toContain("is-recently-created-fading");
    await clock.advance(RECENTLY_CREATED_EDGE_FADE_MS + 10);
    expect(renderedEdgeClass()).not.toContain("is-recently-created");
    expect(document.querySelector('.react-flow__edge[data-id="src-1->angle-1"]')).toBeNull();
    await click(notice);
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    await waitFor(
      () => document.activeElement?.getAttribute("data-canvas-main-card") === "angle-1" || false,
      "focus handed to created node card",
    );
  });

  test("shows a reload-failed notice after RPC succeeds but canvas reload fails", async () => {
    const harness = mountAngleWorkspace({
      onReload: async () => {
        throw new Error("reload boom");
      },
    });
    const view = await mountWorkspace({ mygo: harness.backend.mygo, project: harness.project });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"] .node-main-card')),
      "canvas ready",
    );

    await openAngleModalFromCanvasMenu(view);
    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-side");
    await click(view.byTestID("image-angle-submit"));

    const expected = activeMessages().canvasAngleReloadFailed(
      "分镜一 换视角",
      activeMessages().canvasMediaOperationFailed(),
    );
    await waitFor(
      () =>
        Boolean(view.queryTestID("canvas-notice")) &&
        view.queryTestID("image-angle-modal") === null,
      "reload failed notice",
    );
    expect(view.byTestID("canvas-notice").textContent).toBe(expected);
    expect(harness.eventOrder).toEqual(["submit", "reload"]);
  });
});

describe("MediaViewer angle entries", () => {
  test("closes the viewer and opens the angle modal from a historical version quick preview without revealing an edge when linked_edge is false", async () => {
    const v1Media = imagePreview("历史版本", {
      media_url: "/media/history-v1.png",
      width: 1024,
      height: 768,
      has_metadata: true,
    });
    const v2Media = imagePreview("当前版本", {
      media_url: "/media/current-v2.png",
      width: 1280,
      height: 720,
      has_metadata: true,
    });
    const versions: NodeVersion[] = [
      makeVersion({
        id: "v1",
        version_number: 1,
        output_asset_id: "asset-src-history",
        created_at: 1,
        media: v1Media,
      }),
      makeVersion({
        id: "v2",
        version_number: 2,
        output_asset_id: "asset-src-current",
        created_at: 2,
        media: v2Media,
      }),
    ];
    const harness = mountAngleWorkspace({
      versionPreview: { versions, selectedVersionID: "v2" },
    });
    const view = await mountWorkspace({ mygo: harness.backend.mygo, project: harness.project });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"] .node-main-card')),
      "canvas ready",
    );

    await click(view.byTestID("canvas-connection-visibility-trigger"));
    await waitFor(
      () => Boolean(view.queryTestID("canvas-connection-visibility-hidden")),
      "visibility menu",
    );
    await click(view.byTestID("canvas-connection-visibility-hidden"));

    await click(view.byTestID("version-trigger-src-1"));
    await waitFor(
      () => Boolean(document.querySelector('[data-version-id="v1"]')),
      "version strip expanded",
    );
    await act(async () => {
      document
        .querySelector('[data-version-id="v1"] .version-thumbnail-select')!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(view.queryTestID("media-viewer")), "viewer opened from history");
    expect(view.byTestID("viewer-version-status").textContent).toContain("V1");
    expect(view.queryTestID("viewer-edit-button")).not.toBeNull();

    await click(view.byTestID("viewer-edit-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-angle")), "edit menu open");
    await click(view.byTestID("viewer-edit-angle"));
    await waitFor(
      () =>
        view.queryTestID("media-viewer") === null && Boolean(view.queryTestID("image-angle-modal")),
      "viewer closed before angle modal",
    );
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    await waitFor(
      () => harness.fetchedPaths.includes("/media/history-v1.png"),
      "angle modal loaded historical preview media",
    );
    expect(harness.fetchedPaths).not.toContain("/media/current-v2.png");

    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-front_right");
    await click(view.byTestID("image-angle-submit"));
    await waitFor(
      () => harness.submissions.length === 1 && view.queryTestID("image-angle-modal") === null,
      "angle committed from history preview",
    );
    expect(harness.submissions[0]).toMatchObject({
      source_node_id: "src-1",
      source_asset_id: "asset-src-history",
      azimuth: 45,
      elevation: 10,
    });
    await flushMicrotasks(4);
    await flushResizeObservers();
    expect(document.querySelector('.react-flow__edge[data-id="src-1->angle-1"]')).toBeNull();
  });
});
