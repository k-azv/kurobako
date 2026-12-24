import { act, createElement, useState } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import {
  RECENTLY_CREATED_EDGE_FADE_MS,
  RECENTLY_CREATED_EDGE_HOLD_MS,
} from "@/features/canvas/canvasConnectionFeedback";
import { canvasStore } from "@/features/canvas/canvasStore";
import { useCanvasDerivedImageEditor } from "@/features/canvas/useCanvasDerivedImageEditor";
import type { DerivedImageEditTarget } from "@/components/shared/workspaceContracts";
import { Workspace } from "@/features/workspace/Workspace";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
import { type CanvasNode, type NodeVersion, type Project } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, render, setInput, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeModelSummary,
  makeNode,
  makeProject,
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

interface UploadRecord {
  url: URL;
  method: string;
  contentType: string | null;
  body: Record<string, unknown>;
  signal: AbortSignal | null;
}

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
  existingBlocker?: boolean;
  resultAspect?: { width: number; height: number };
  sourceMediaSize?: { width: number; height: number };
  naturalWidth?: number;
  naturalHeight?: number;
  versionPreview?: {
    versions: NodeVersion[];
    selectedVersionID: string;
  };
  onUpload?: (
    body: Record<string, unknown>,
    signal: AbortSignal | null,
  ) => Promise<Response> | Response;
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
  if (options.existingBlocker) {
    nodes.push(
      makeCanvasNode({
        node: makeNode({
          id: "blocker-1",
          type: "image",
          name: "占位节点",
          media: imagePreview("占位", { width: 1280, height: 720 }),
          current_asset_id: "asset-blocker",
        }),
        // 恰好占据 src-1 右侧首个候选位 (100 + 224 + 36 = 360, 100)
        x: 360,
        y: 100,
        width: 224,
        height: 126,
      }),
    );
  }

  const uploads: UploadRecord[] = [];
  const fetchedPaths: string[] = [];
  const eventOrder: string[] = [];
  let createdSeq = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    let raw: string;
    if (typeof input === "string") raw = input;
    else if (input instanceof URL) raw = input.toString();
    else raw = input.url;
    const url = new URL(raw, "http://127.0.0.1:41234");
    fetchedPaths.push(url.pathname);
    if (url.pathname === "/upload/image-angle-node") {
      eventOrder.push("upload");
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      uploads.push({
        url,
        method: init?.method ?? "GET",
        contentType: headers.get("Content-Type"),
        body,
        signal: init?.signal ?? null,
      });
      if (options.onUpload) {
        return await options.onUpload(body, init?.signal ?? null);
      }
      createdSeq += 1;
      const resultWidth = options.resultAspect?.width ?? 1280;
      const resultHeight = options.resultAspect?.height ?? 720;
      const createdNode = makeCanvasNode({
        node: makeNode({
          id: `angle-${createdSeq}`,
          type: "image",
          name: `分镜一 换视角${createdSeq > 1 ? ` ${createdSeq}` : ""}`,
          name_is_auto: true,
          type_locked: true,
          current_asset_id: `asset-angle-${createdSeq}`,
          node_references: [
            {
              source_node_id: String(body.source_node_id),
              source_type: "image",
              current_asset_id: String(body.source_asset_id),
              media: sourceMedia,
            },
          ],
          media: imagePreview(`视角${createdSeq}`, {
            width: resultWidth,
            height: resultHeight,
            has_metadata: false,
            has_derivation: true,
          }),
        }),
        x: Number(body.x),
        y: Number(body.y),
        width: 224,
        height: (224 * resultHeight) / resultWidth,
      });
      nodes.push(structuredClone(createdNode));
      return new Response(
        JSON.stringify({ node: createdNode, source_node_id: body.source_node_id }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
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
    handle: async (method) => {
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
      if (method === "Nodes.ListNodeVersions") {
        return structuredClone(options.versionPreview?.versions ?? []);
      }
      if (method === "Projects.GetCanvas") {
        if (uploads.length > 0) eventOrder.push("reload");
        const defaultReload = async () => ({
          project: structuredClone(project),
          nodes: structuredClone(nodes),
          groups: [],
        });
        if (uploads.length > 0 && options.onReload) {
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

  return { project, sourceMedia, nodes, uploads, fetchedPaths, eventOrder, backend };
}

async function clickSourceNodeMenu(): Promise<void> {
  const card = document.querySelector<HTMLElement>('[data-id="src-1"] .node-main-card');
  if (!card) throw new Error("source node card not rendered");
  await act(async () => {
    card.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: 200,
        clientY: 160,
      }),
    );
  });
}

async function openAngleModalFromCanvasMenu(
  view: Awaited<ReturnType<typeof mountWorkspace>>,
): Promise<void> {
  await clickSourceNodeMenu();
  await waitFor(() => Boolean(view.queryTestID("node-context-angle")), "angle menu item");
  await click(view.byTestID("node-context-angle"));
  await waitFor(
    () =>
      Boolean(view.queryTestID("image-angle-modal")) &&
      Boolean(view.queryTestID("image-angle-card")) &&
      Boolean(view.queryTestID("image-angle-model-display")),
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

  function installHookFetch(
    handler: (
      body: Record<string, unknown>,
      signal: AbortSignal | null,
    ) => Promise<Response> | Response,
  ) {
    const calls: Array<{ url: URL; body: Record<string, unknown>; signal: AbortSignal | null }> =
      [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      let raw = "";
      if (typeof input === "string") raw = input;
      else if (input instanceof URL) raw = input.toString();
      else raw = input.url;
      const url = new URL(raw, "http://127.0.0.1:41234");
      if (url.pathname === "/upload/image-angle-node") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url, body, signal: init?.signal ?? null });
        return await handler(body, init?.signal ?? null);
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as typeof fetch;
    registerCleanup(() => {
      globalThis.fetch = originalFetch;
    });
    return calls;
  }

  function installHookMygo() {
    const backend = createWorkspaceBackend({
      handle: async (method) => {
        if (method === "Assets.ImageUploadURL") return "http://127.0.0.1:41234/upload";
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
  }

  function makeHookCreatedNode(positionX: number, positionY: number): CanvasNode {
    return makeCanvasNode({
      node: makeNode({
        id: "angle-hook-1",
        type: "image",
        name: "分镜一 换视角",
        name_is_auto: true,
        type_locked: true,
        current_asset_id: "asset-angle-hook-1",
        node_references: [
          {
            source_node_id: "src-1",
            source_type: "image",
            current_asset_id: "asset-src-1",
            media: hookSourceMedia,
          },
        ],
        media: imagePreview("视角成果", { width: 1280, height: 720 }),
      }),
      x: positionX,
      y: positionY,
      width: 224,
      height: 126,
    });
  }

  test("flushes layouts before posting outside the canvas serial queue, then closes panels, selects the new node, reveals edges, shows the notice, and hands off focus", async () => {
    installHookMygo();
    const uploadGate = deferred<Response>();
    let createdNode: CanvasNode | null = null;
    const requests = installHookFetch(async (body) => {
      const targetX = Number(body.x);
      const targetY = Number(body.y);
      createdNode = makeHookCreatedNode(targetX, targetY);
      return await uploadGate.promise;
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

    const controller = new AbortController();
    let commitPromise!: Promise<void>;
    await act(async () => {
      commitPromise = apiRef!.commit({
        mode: "angle",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: hookSourceMedia,
        payload: hookAnglePayload,
        signal: controller.signal,
      });
      await Promise.resolve();
    });
    await waitFor(() => requests.length === 1, "angle remote request started");
    expect(events).toEqual(["flush"]);
    expect(requests[0]!.signal).toBe(controller.signal);
    expect(requests[0]!.body).toMatchObject({
      project_id: "proj-hook",
      source_node_id: "src-1",
      source_asset_id: "asset-src-1",
      provider_id: "provider-minimax",
      model_id: "MiniMax-H3-Image",
      azimuth: 45,
      elevation: 10,
      distance: "original",
      extra_prompt: "",
      x: 360,
      y: 100,
    });

    uploadGate.resolve(
      new Response(
        JSON.stringify({
          node: createdNode!,
          source_node_id: "src-1",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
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
    expect(targetRef).toBeNull();
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["angle-hook-1"]);
    await view.unmount();
  });

  test("skips the upload when the project switches during layout flush and drops stale success callbacks when switching during reload", async () => {
    installHookMygo();
    let holdFlush = true;
    let holdReload = false;
    const flushGate = deferred<void>();
    const reloadGate = deferred<void>();
    const requests = installHookFetch(async (body) => {
      const node = makeHookCreatedNode(Number(body.x), Number(body.y));
      return new Response(JSON.stringify({ node, source_node_id: "src-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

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

    // 1. 布局冲刷期间切项目 → 不发起远端请求
    const abortedController = new AbortController();
    const flushCommit = apiRef!.commit({
      mode: "angle",
      sourceNodeID: "src-1",
      sourceAssetID: "asset-src-1",
      media: hookSourceMedia,
      payload: hookAnglePayload,
      signal: abortedController.signal,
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
      signal: abortedController.signal,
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

describe("Canvas image angle entry, orchestration, and placement", () => {
  test("opens the angle modal from the node context menu, posts outside the canvas queue, anchors at the predicted right-side slot for a different output aspect, echoes hidden edges, and hands back focus and notice", async () => {
    const clock = installFakeClock(150);
    const harness = mountAngleWorkspace({
      existingBlocker: true,
      resultAspect: { width: 640, height: 960 },
    });
    const view = await mountWorkspace({ mygo: harness.backend.mygo, project: harness.project });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"] .node-main-card')),
      "canvas ready",
    );

    // 切换连线显示为「全部隐藏」，验证成线回显只读呈现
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

    await clickSourceNodeMenu();
    await waitFor(() => Boolean(view.queryTestID("node-context-angle")), "angle menu item");
    const leadingMenuIDs = Array.from(
      view.byTestID("node-context-menu").querySelectorAll<HTMLElement>('[role="menuitem"]'),
    )
      .map((item) => item.dataset.testid ?? "")
      .slice(0, 6);
    expect(leadingMenuIDs).toEqual([
      "node-context-preview",
      "node-context-crop",
      "node-context-annotate",
      "node-context-inpaint",
      "node-context-angle",
      "node-context-metadata",
    ]);
    await click(view.byTestID("node-context-angle"));
    await waitFor(
      () =>
        Boolean(view.queryTestID("image-angle-modal")) &&
        Boolean(view.queryTestID("image-angle-card")) &&
        Boolean(view.queryTestID("image-angle-model-display")),
      "angle modal ready",
    );

    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-front_right");
    await setInput(view.byTestID<HTMLInputElement>("image-angle-extra-input"), "保留红色外套");
    await click(view.byTestID("image-angle-submit"));

    await waitFor(
      () =>
        view.queryTestID("image-angle-modal") === null &&
        harness.uploads.length === 1 &&
        canvasStore.getState().records.some((record) => record.node.id === "angle-1"),
      "angle upload committed and canvas reloaded",
    );

    const upload = harness.uploads[0]!;
    expect(upload.method).toBe("POST");
    expect(upload.url.pathname).toBe("/upload/image-angle-node");
    expect(upload.contentType).toBe("application/json");
    expect(upload.signal).toBeInstanceOf(AbortSignal);
    expect(upload.body).toEqual({
      project_id: "proj-angle-1",
      source_node_id: "src-1",
      source_asset_id: "asset-src-1",
      provider_id: "provider-minimax",
      model_id: "MiniMax-H3-Image",
      azimuth: 45,
      elevation: 10,
      distance: "original",
      extra_prompt: "保留红色外套",
      x: 360,
      y: 250,
    });
    expect(harness.eventOrder).toEqual(["upload", "reload"]);

    // 成果实际画幅与源图不同仍锚定于预测坐标，并按真实比例保存布局
    const created = canvasStore.getState().records.find((record) => record.node.id === "angle-1")!;
    expect(created.x).toBe(360);
    expect(created.y).toBe(250);
    expect(created.node.media?.width).toBe(640);
    expect(created.node.media?.height).toBe(960);
    expect(created.width).toBe(224);
    expect(created.height).toBe(336);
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

  test("stagger rejects sequential same-aspect angle nodes into the next non-overlapping right-side slots", async () => {
    const harness = mountAngleWorkspace({ existingBlocker: true });
    const view = await mountWorkspace({ mygo: harness.backend.mygo, project: harness.project });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"] .node-main-card')),
      "canvas ready",
    );

    await openAngleModalFromCanvasMenu(view);
    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-front_right");
    await click(view.byTestID("image-angle-submit"));
    await waitFor(
      () =>
        harness.uploads.length === 1 &&
        view.queryTestID("image-angle-modal") === null &&
        canvasStore.getState().records.some((record) => record.node.id === "angle-1"),
      "first angle node ready",
    );
    expect([harness.uploads[0]!.body.x, harness.uploads[0]!.body.y]).toEqual([360, 250]);

    await openAngleModalFromCanvasMenu(view);
    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-front_left");
    await click(view.byTestID("image-angle-submit"));
    await waitFor(
      () =>
        harness.uploads.length === 2 &&
        view.queryTestID("image-angle-modal") === null &&
        canvasStore.getState().records.some((record) => record.node.id === "angle-2"),
      "second angle node ready",
    );
    expect([harness.uploads[1]!.body.x, harness.uploads[1]!.body.y]).toEqual([360, 400]);
    const second = canvasStore.getState().records.find((record) => record.node.id === "angle-2")!;
    expect(second.node.name).toBe("分镜一 换视角 2");
  });

  test("predicts a non-overlapping right-side slot from decoded natural dimensions for portrait EXIF images", async () => {
    const harness = mountAngleWorkspace({
      existingBlocker: true,
      sourceMediaSize: { width: 800, height: 400 },
      naturalWidth: 400,
      naturalHeight: 800,
      resultAspect: { width: 400, height: 800 },
    });
    const view = await mountWorkspace({ mygo: harness.backend.mygo, project: harness.project });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"] .node-main-card')),
      "canvas ready",
    );

    await openAngleModalFromCanvasMenu(view);
    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-front_right");
    await click(view.byTestID("image-angle-submit"));
    await waitFor(
      () =>
        harness.uploads.length === 1 &&
        view.queryTestID("image-angle-modal") === null &&
        canvasStore.getState().records.some((record) => record.node.id === "angle-1"),
      "portrait angle node ready",
    );
    expect([harness.uploads[0]!.body.x, harness.uploads[0]!.body.y]).toEqual([360, 572]);
    const created = canvasStore.getState().records.find((record) => record.node.id === "angle-1")!;
    expect(created.x).toBe(360);
    expect(created.y).toBe(572);
    expect(created.y).toBeGreaterThan(100 + 126);
  });

  test("shows a reload-failed notice after upload succeeds but canvas reload fails", async () => {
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
    expect(harness.eventOrder).toEqual(["upload", "reload"]);
  });

  test("aborts the in-flight angle request and discards the stale result when the source node is removed", async () => {
    const uploadStarted = deferred<void>();
    let requestSignal: AbortSignal | null = null;
    const harness = mountAngleWorkspace({
      onUpload: (_body, signal) => {
        requestSignal = signal;
        uploadStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    });
    const view = await mountWorkspace({ mygo: harness.backend.mygo, project: harness.project });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"] .node-main-card')),
      "canvas ready",
    );

    await openAngleModalFromCanvasMenu(view);
    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-front_right");
    await click(view.byTestID("image-angle-submit"));
    await uploadStarted.promise;
    await waitFor(() => harness.uploads.length === 1, "upload started");
    expect(requestSignal).not.toBeNull();
    expect(requestSignal!.aborted).toBe(false);

    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "node",
        kind: "deleted",
        id: "src-1",
        project_id: "proj-angle-1",
        revision: 99,
      });
    });
    await waitFor(
      () => view.queryTestID("image-angle-modal") === null,
      "modal closed on source removal",
    );
    await waitFor(() => requestSignal!.aborted, "abort signal propagated");
    await flushMicrotasks(3);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(view.queryTestID("canvas-error")).toBeNull();
    expect(harness.uploads).toHaveLength(1);
    expect(canvasStore.getState().records.some((record) => record.node.id === "angle-1")).toBe(
      false,
    );
  });

  test("aborts the in-flight angle request and skips stale callbacks when the project switches", async () => {
    const uploadStarted = deferred<void>();
    let requestSignal: AbortSignal | null = null;
    const harness = mountAngleWorkspace({
      onUpload: (_body, signal) => {
        requestSignal = signal;
        uploadStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    });
    const view = await mountWorkspace({ mygo: harness.backend.mygo, project: harness.project });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"] .node-main-card')),
      "canvas ready",
    );

    await openAngleModalFromCanvasMenu(view);
    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-high");
    await click(view.byTestID("image-angle-submit"));
    await uploadStarted.promise;
    await waitFor(() => harness.uploads.length === 1, "upload started");

    const nextProject = makeProject({ id: "proj-angle-2", name: "另一个项目" });
    await view.rerender(
      createElement(
        SettingsModalProvider,
        null,
        createElement(Workspace, { project: nextProject, onBack: () => {} }),
      ),
    );
    await waitFor(
      () => view.queryTestID("image-angle-modal") === null,
      "modal closed on project switch",
    );
    await waitFor(() => requestSignal!.aborted, "abort signal propagated on project switch");
    await flushMicrotasks(3);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(view.queryTestID("canvas-error")).toBeNull();
    expect(harness.uploads).toHaveLength(1);
    expect(canvasStore.getState().records.some((record) => record.node.id === "angle-1")).toBe(
      false,
    );
  });
});

describe("MediaViewer angle entries and image_angle source info", () => {
  test("closes the viewer and opens the angle modal from a historical version quick preview with the preview asset and media", async () => {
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
    expect(view.queryTestID("viewer-angle-button")).not.toBeNull();

    await click(view.byTestID("viewer-angle-button"));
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
      () => harness.uploads.length === 1 && view.queryTestID("image-angle-modal") === null,
      "angle committed from history preview",
    );
    expect(harness.uploads[0]!.body).toMatchObject({
      source_node_id: "src-1",
      source_asset_id: "asset-src-history",
      azimuth: 45,
      elevation: 10,
    });
  });
});
