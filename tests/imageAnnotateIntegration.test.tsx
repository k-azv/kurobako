import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, useContext, type ComponentProps } from "react";
import type {
  CanvasOverlaySlotProps,
  DerivedImageCommit,
  DerivedImageEditTarget,
} from "@/components/shared/workspaceContracts";
import { Canvas } from "@/features/canvas/Canvas";
import {
  RECENTLY_CREATED_EDGE_FADE_MS,
  RECENTLY_CREATED_EDGE_HOLD_MS,
} from "@/features/canvas/canvasConnectionFeedback";
import {
  CanvasConnectionVisibilityContext,
  PlaybackSuspensionContext,
} from "@/features/canvas/contexts";
import { canvasStore } from "@/features/canvas/canvasStore";
import { ImageAnnotateModal } from "@/features/image-editor/ImageAnnotateModal";
import { ImageCropModal } from "@/features/image-editor/ImageCropModal";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resolveDerivationParameterRows } from "@/features/media/mediaViewerDerivation";
import { activeMessages, resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { ImageAnnotateCommitPayload } from "@/lib/imageAnnotate";
import { deriveProjectTaskView } from "@/lib/taskState";
import { Assets, type AssetDerivation, type CanvasNode, type NodeVersion } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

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

const makeImageVersion = (id: string, num: number): NodeVersion =>
  makeVersion({
    id,
    version_number: num,
    output_asset_id: `asset-${id}`,
    created_at: num,
    media: imagePreview(`版本${num}`),
  });

const sampleAnnotatePayload = (): ImageAnnotateCommitPayload => ({
  blob: new Blob([new Uint8Array([9, 8, 7, 6])], { type: "image/png" }),
  fileName: "shot-annotate.png",
  mimeType: "image/png",
  params: {
    source_width: 1280,
    source_height: 720,
    annotation_count: 3,
    tools_used: ["brush", "arrow", "text"],
  },
});

async function openViewer(
  val: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-src",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: imagePreview("原图"),
        ...val,
      }}
      close={() => {}}
      exportMedia={() => {}}
      exportState={{ status: "idle" }}
      {...props}
    />,
  );
  await flushMicrotasks(2);
  return view;
}

describe("MediaViewer annotate entries, dual-zone anchoring, and source info", () => {
  test("shows annotate orb beside crop and stage menu item below crop even when task-locked, and hides them for non-image or standalone items", async () => {
    setLocaleForTest("zh-Hans");
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(null);
    try {
      const targets: DerivedImageEditTarget[] = [];
      const onEditImage = mock((target: DerivedImageEditTarget) => {
        targets.push(target);
      });
      const v1 = makeImageVersion("v1", 1);
      const v2 = makeImageVersion("v2", 2);
      const view = await openViewer(
        {
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [v1, v2],
          media: v1.media!,
          taskLocked: true,
        },
        { onEditImage },
      );

      const stageTools = view.byTestID("viewer-stage-tools");
      const toolIDs = Array.from(stageTools.querySelectorAll("button")).map(
        (button) => button.getAttribute("data-testid") ?? button.getAttribute("aria-label"),
      );
      expect(toolIDs).toEqual([
        "viewer-grid-toggle",
        "viewer-crop-button",
        "viewer-annotate-button",
        "viewer-inpaint-button",
        "viewer-angle-button",
        "另存为",
      ]);

      const annotateOrb = view.byTestID<HTMLButtonElement>("viewer-annotate-button");
      expect(annotateOrb.disabled).toBe(false);
      expect(annotateOrb.className).toContain("viewer-stage-orb");
      expect(annotateOrb.getAttribute("aria-label")).toBe("批注");
      await click(annotateOrb);
      expect(targets).toEqual([
        {
          mode: "annotate",
          sourceNodeID: "node-src",
          sourceAssetID: "asset-v1",
          media: v1.media!,
        },
      ]);

      await act(async () => {
        view.byTestID("media-viewer-stage").dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 40,
            clientY: 40,
          }),
        );
      });
      await flushMicrotasks(2);
      const menuIDs = Array.from(
        view.byTestID("viewer-stage-menu").querySelectorAll('[role="menuitem"]'),
      ).map((item) => item.getAttribute("data-testid"));
      expect(menuIDs).toEqual([
        "viewer-stage-export",
        "viewer-stage-crop",
        "viewer-stage-annotate",
        "viewer-stage-inpaint",
        "viewer-stage-angle",
      ]);
      await click(view.byTestID("viewer-stage-annotate"));
      expect(targets).toHaveLength(2);
      expect(targets[1]?.mode).toBe("annotate");
      await act(async () => {
        view.byTestID("media-viewer-stage").dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 40,
            clientY: 40,
          }),
        );
      });
      await flushMicrotasks(2);
      await click(view.byTestID("viewer-stage-inpaint"));
      expect(targets).toHaveLength(3);
      expect(targets[2]?.mode).toBe("inpaint");
      await view.unmount();

      for (const ineligible of [
        {
          nodeID: undefined,
          source: "library-item" as const,
          blobID: "blob-1",
          assetID: undefined,
        },
        { nodeID: undefined, source: "project-asset" as const, assetID: "asset-only" },
        { kind: "video" as const, media: imagePreview("vid", { mime_type: "video/mp4" }) },
        { kind: "audio" as const, media: imagePreview("aud", { mime_type: "audio/mpeg" }) },
      ]) {
        const otherView = await openViewer(ineligible, { onEditImage });
        expect(otherView.queryTestID("viewer-annotate-button")).toBeNull();
        expect(otherView.queryTestID("viewer-inpaint-button")).toBeNull();
        expect(otherView.queryTestID("viewer-crop-button")).toBeNull();
        expect(otherView.queryTestID("viewer-angle-button")).toBeNull();
        await act(async () => {
          otherView.byTestID("media-viewer-stage").dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: 40,
              clientY: 40,
            }),
          );
        });
        await flushMicrotasks(2);
        expect(otherView.queryTestID("viewer-stage-annotate")).toBeNull();
        expect(otherView.queryTestID("viewer-stage-inpaint")).toBeNull();
        expect(otherView.queryTestID("viewer-stage-angle")).toBeNull();
        await otherView.unmount();
      }
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
    }
  });

  test("anchors stage tools inside the shared stage/grid pane with data-driven offset for 1 or 2 persistent controls across desktop and 760px/761px breakpoints", async () => {
    setLocaleForTest("zh-Hans");
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue({
      asset_id: "asset-v1",
      project_id: "proj-1",
      operation: "image_annotate",
      params_json: JSON.stringify({
        source_width: 1280,
        source_height: 720,
        annotation_count: 2,
        tools_used: ["brush", "text"],
      }),
      created_at: 10,
      inputs: [],
    });

    try {
      const v1 = makeVersion({
        id: "v1",
        version_number: 1,
        output_asset_id: "asset-v1",
        created_at: 1,
        media: imagePreview("带信息图", { has_derivation: true }),
      });
      const v2 = makeImageVersion("v2", 2);
      const view = await openViewer(
        {
          assetID: "asset-v1",
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [v1, v2],
          media: v1.media!,
        },
        { onEditImage: () => {} },
      );

      await waitFor(() => Boolean(view.queryTestID("viewer-metadata-toggle")), "metadata toggle");
      const viewer = view.byTestID("media-viewer");
      const stageTools = view.byTestID("viewer-stage-tools");
      const chrome = viewer.querySelector(".viewer-stage-chrome")!;
      const stage = view.byTestID("media-viewer-stage");
      expect(stageTools.parentElement?.contains(stage)).toBe(true);
      expect(stageTools.parentElement?.className).toContain("relative");
      expect(chrome.parentElement).toBe(viewer);
      expect(chrome.contains(stageTools)).toBe(false);
      expect(chrome.querySelector("[data-testid=viewer-metadata-toggle]")).not.toBeNull();
      expect(viewer.getAttribute("data-persistent-controls")).toBe("2");
      expect(viewer.getAttribute("data-metadata-open")).toBe("false");

      // 切换网格视图后动作组仍留在同一主内容容器内，保留网格切换与另存为并隐藏裁剪与批注
      await click(view.byTestID("viewer-grid-toggle"));
      await flushMicrotasks(2);
      const grid = view.byTestID("media-viewer-grid");
      expect(stageTools.parentElement?.contains(grid)).toBe(true);
      expect(view.queryTestID("viewer-grid-toggle")?.getAttribute("aria-pressed")).toBe("true");
      expect(view.queryTestID("viewer-crop-button")).toBeNull();
      expect(view.queryTestID("viewer-annotate-button")).toBeNull();
      expect(view.queryTestID("viewer-inpaint-button")).toBeNull();
      expect(view.queryTestID("viewer-angle-button")).toBeNull();

      // 展开抽屉同步 data-metadata-open，且标题与 760px 布局统一由 CSS 语义类驱动而非 max-[760px] 错位工具类
      await click(view.byTestID("viewer-metadata-toggle"));
      await waitFor(() => Boolean(view.queryTestID("viewer-metadata-panel")), "drawer opened");
      expect(viewer.getAttribute("data-metadata-open")).toBe("true");
      const body = viewer.querySelector(".viewer-body");
      const panel = view.byTestID("viewer-metadata-panel");
      const header = panel.querySelector("header");
      expect(body).not.toBeNull();
      expect(header?.classList.contains("viewer-inspector-header")).toBe(true);
      for (const el of [viewer, body, panel, header]) {
        expect(el?.className ?? "").not.toContain("max-[760px]:");
      }
      await view.unmount();

      // 音频单图且无信息钮：data-persistent-controls 为 1，仅保留另存为
      derivSpy.mockResolvedValueOnce(null);
      const audioView = await openViewer({
        assetID: "asset-audio",
        kind: "audio",
        media: makeMediaPreview({
          name: "音轨",
          media_url: "/media/audio.mp3",
          mime_type: "audio/mpeg",
          duration_ms: 4000,
        }),
      });
      const audioViewer = audioView.byTestID("media-viewer");
      const audioTools = audioView.byTestID("viewer-stage-tools");
      expect(audioViewer.getAttribute("data-persistent-controls")).toBe("1");
      expect(audioTools.parentElement?.contains(audioView.byTestID("media-viewer-stage"))).toBe(
        true,
      );
      expect(audioTools.querySelectorAll("button")).toHaveLength(1);
      await audioView.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
    }
  });

  test("renders image_annotate source info drawer with localized tools, caption, removed placeholder, and zero AI controls", async () => {
    setLocaleForTest("zh-Hans");
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const activeDerivation: AssetDerivation = {
      asset_id: "asset-ann",
      project_id: "proj-1",
      operation: "image_annotate",
      params_json: JSON.stringify({
        source_width: 1280,
        source_height: 720,
        annotation_count: 3,
        tools_used: ["brush", "arrow", "rect", "ellipse", "text"],
      }),
      created_at: 12,
      inputs: [
        {
          slot_index: 0,
          role: "source",
          kind: "image",
          name: "被批注原图.png",
          input_asset_id: "asset-origin",
          input_blob_id: "blob-origin",
          removed: false,
        },
      ],
    };
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(activeDerivation);
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-origin": imagePreview("被批注原图", { media_url: "/media/origin.png" }),
    });

    try {
      const view = await openViewer(
        {
          assetID: "asset-ann",
          metadataOpen: true,
          media: imagePreview("批注图", { has_metadata: false, has_derivation: true }),
        },
        { onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
      );
      await waitFor(() => Boolean(view.queryTestID("viewer-metadata-panel")), "drawer opened");
      const panel = view.byTestID("viewer-metadata-panel");
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("图片批注");
      expect(panel.querySelector("table caption")?.textContent).toBe("批注参数");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toContain("1280×720");
      expect(view.byTestID("viewer-parameter-annotation_count").textContent).toContain("3");
      expect(view.byTestID("viewer-parameter-tools_used").textContent).toContain(
        "画笔、箭头、矩形、椭圆、文字",
      );
      expect(view.queryTestID("viewer-parameter-raw-tools_used")).toBeNull();
      expect(view.queryTestID("viewer-metadata-model")).toBeNull();
      expect(view.queryTestID("viewer-metadata-prompt")).toBeNull();
      expect(view.queryTestID("viewer-apply-config")).toBeNull();
      expect(view.byTestID("metadata-input-0").textContent).toContain("被批注原图.png");
      await view.unmount();

      // 英文环境使用英文工具名与逗号拼接
      setLocaleForTest("en");
      const enView = await openViewer({
        assetID: "asset-ann",
        metadataOpen: true,
        media: imagePreview("Annotated", { has_metadata: false, has_derivation: true }),
      });
      await waitFor(() => Boolean(enView.queryTestID("viewer-metadata-panel")), "en drawer");
      expect(enView.byTestID("viewer-derivation-operation").textContent).toContain(
        "Image Annotate",
      );
      expect(
        enView.byTestID("viewer-metadata-panel").querySelector("table caption")?.textContent,
      ).toBe("Annotation Parameters");
      expect(enView.byTestID("viewer-parameter-tools_used").textContent).toContain(
        "Brush, Arrow, Rectangle, Ellipse, Text",
      );
      await enView.unmount();

      // 未知操作回退通用「处理参数」标题，非法参数/空工具数组/非法工具名均复用 viewerMetaParamsParseError
      setLocaleForTest("zh-Hans");
      const messages = activeMessages();
      for (const badParams of [
        "{bad json",
        JSON.stringify({
          source_width: 0,
          source_height: 720,
          annotation_count: 1,
          tools_used: ["brush"],
        }),
        JSON.stringify({
          source_width: 1280,
          source_height: 720,
          annotation_count: 0,
          tools_used: ["brush"],
        }),
        JSON.stringify({
          source_width: 1280,
          source_height: 720,
          annotation_count: 1,
          tools_used: [],
        }),
        JSON.stringify({
          source_width: 1280,
          source_height: 720,
          annotation_count: 1,
          tools_used: ["laser"],
        }),
      ]) {
        const res = resolveDerivationParameterRows(
          { ...activeDerivation, params_json: badParams },
          messages,
        );
        expect(res).toEqual({ ok: false, message: messages.viewerMetaParamsParseError() });
      }

      derivSpy.mockResolvedValueOnce({
        ...activeDerivation,
        operation: "custom_local_op",
        params_json: "{}",
        inputs: [
          {
            slot_index: 0,
            role: "source",
            kind: "image",
            name: "已删除原图.png",
            input_asset_id: "",
            input_blob_id: "",
            removed: true,
          },
        ],
      });
      const fallbackView = await openViewer({
        assetID: "asset-ann",
        metadataOpen: true,
        media: imagePreview("未知衍生", { has_metadata: false, has_derivation: true }),
      });
      await waitFor(
        () => Boolean(fallbackView.queryTestID("metadata-input-removed-0")),
        "fallback removed source",
      );
      expect(fallbackView.byTestID("viewer-metadata-panel").textContent).toContain("处理参数");
      expect(fallbackView.byTestID("metadata-input-removed-0").textContent).toContain("已移除");
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });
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

function mountDerivedCanvas(options?: {
  existingBlocker?: boolean;
  onFlushLayout?: () => Promise<void>;
  onUpload?: (url: URL) => Promise<Response> | Response;
  onReload?: (defaultReload: () => Promise<unknown>) => Promise<unknown>;
}) {
  const project = makeProject({ id: "proj-ann-1", viewport: { x: 0, y: 0, zoom: 1 } });
  const sourceMedia = imagePreview("原图", {
    width: 1280,
    height: 720,
    has_metadata: true,
    has_derivation: false,
  });
  const sourceNode = makeCanvasNode({
    node: makeNode({
      id: "src-1",
      type: "image",
      name: "分镜一",
      media: sourceMedia,
      current_asset_id: "asset-src-1",
      version_count: 1,
      selected_version_id: "v1",
      node_references: [],
    }),
    x: 100,
    y: 100,
    width: 224,
    height: 126,
  });
  const nodes: CanvasNode[] = [sourceNode];
  if (options?.existingBlocker) {
    nodes.push(
      makeCanvasNode({
        node: makeNode({
          id: "blocker-1",
          type: "image",
          name: "占位节点",
          media: imagePreview("占位", { width: 1280, height: 720 }),
          current_asset_id: "asset-blocker",
        }),
        x: 360,
        y: 100,
        width: 224,
        height: 126,
      }),
    );
  }

  let createdSeq = 0;
  const eventOrder: string[] = [];
  const uploads: URL[] = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    let raw: string;
    if (typeof input === "string") raw = input;
    else if (input instanceof URL) raw = input.toString();
    else raw = input.url;
    const url = new URL(raw);
    if (url.pathname === "/upload/derived-image-node") {
      eventOrder.push("upload");
      uploads.push(url);
      if (options?.onUpload) return await options.onUpload(url);
      createdSeq += 1;
      const params = JSON.parse(url.searchParams.get("params") ?? "{}");
      const posX = Number(url.searchParams.get("x"));
      const posY = Number(url.searchParams.get("y"));
      const createdNode = makeCanvasNode({
        node: makeNode({
          id: `ann-${createdSeq}`,
          type: "image",
          name: `分镜一 批注${createdSeq > 1 ? ` ${createdSeq}` : ""}`,
          name_is_auto: true,
          type_locked: true,
          current_asset_id: `asset-ann-${createdSeq}`,
          node_references: [
            {
              source_node_id: String(url.searchParams.get("source_node_id")),
              source_type: "image",
              current_asset_id: String(url.searchParams.get("source_asset_id")),
              media: sourceMedia,
            },
          ],
          media: imagePreview(`批注${createdSeq}`, {
            width: params.source_width ?? params.width,
            height: params.source_height ?? params.height,
            has_metadata: false,
            has_derivation: true,
          }),
        }),
        x: posX,
        y: posY,
        width: 224,
        height: 126,
      });
      nodes.push(structuredClone(createdNode));
      return new Response(
        JSON.stringify({
          node: createdNode,
          source_node_id: url.searchParams.get("source_node_id"),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return originalFetch(input);
  }) as typeof fetch;

  const backend = createWorkspaceBackend({
    project,
    nodes,
    handle: async (method) => {
      if (method === "Assets.ImageUploadURL") return "http://127.0.0.1:41234/upload";
      if (method === "Projects.GetCanvas") {
        const defaultReload = async () => ({
          project: structuredClone(project),
          nodes: structuredClone(nodes),
          groups: [],
        });
        return options?.onReload ? await options.onReload(defaultReload) : await defaultReload();
      }
      if (method === "Projects.SaveCanvasLayouts") {
        eventOrder.push("flush-layout");
        if (options?.onFlushLayout) await options.onFlushLayout();
        return undefined;
      }
      return undefined;
    },
  });

  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = backend.mygo;
  registerCleanup(() => {
    globalThis.fetch = originalFetch;
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });

  let slot: CanvasOverlaySlotProps | null = null;
  let visibilityApi: React.ContextType<typeof CanvasConnectionVisibilityContext> | null = null;
  let playbackSuspended = false;
  const CanvasProbe = () => {
    visibilityApi = useContext(CanvasConnectionVisibilityContext);
    playbackSuspended = useContext(PlaybackSuspensionContext).suspended;
    return null;
  };

  const renderCanvas = (projectID: string) => (
    <Canvas
      projectID={projectID}
      viewport={project.viewport}
      taskView={deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] })}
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
        const target = nextSlot.imageEditTarget;
        return (
          <>
            {nextSlot.viewer ? (
              <MediaViewer
                value={nextSlot.viewer}
                close={() => nextSlot.setViewer(null)}
                exportMedia={nextSlot.exportViewerMedia}
                exportState={nextSlot.exportState}
                onEditImage={nextSlot.openImageEditFromViewer}
              />
            ) : null}
            {target?.mode === "crop" ? (
              <ImageCropModal
                open
                sourceURL={target.media.media_url}
                sourceMimeType={target.media.mime_type}
                sourceName={target.media.name}
                onClose={nextSlot.closeImageEdit}
                onCommit={(payload) =>
                  nextSlot.commitImageEdit({ ...target, mode: "crop", payload })
                }
              />
            ) : null}
            {target?.mode === "annotate" ? (
              <ImageAnnotateModal
                open
                sourceURL={target.media.media_url}
                sourceMimeType={target.media.mime_type}
                sourceName={target.media.name}
                onClose={nextSlot.closeImageEdit}
                onCommit={(payload) =>
                  nextSlot.commitImageEdit({ ...target, mode: "annotate", payload })
                }
              />
            ) : null}
          </>
        );
      }}
    >
      <CanvasProbe />
    </Canvas>
  );

  return {
    sourceMedia,
    nodes,
    uploads,
    eventOrder,
    backend,
    getPlaybackSuspended: () => playbackSuspended,
    getSlot: () => slot!,
    getVisibility: () => visibilityApi!,
    renderCanvas,
  };
}

describe("Shared derived image coordinator for annotate mode and stale session guards", () => {
  test("switches cleanly from MediaViewer to ImageAnnotateModal, flushes layout before upload, places right without overlap, echoes edges, and shows clickable notice", async () => {
    setLocaleForTest("zh-Hans");
    const clock = installFakeClock(150);
    const harness = mountDerivedCanvas({ existingBlocker: true });
    const view = await render(harness.renderCanvas("proj-ann-1"));
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"]')) && Boolean(harness.getSlot()),
      "canvas ready",
    );

    await act(async () => {
      harness.getSlot().setConfigurationNode("src-1");
      harness.getVisibility().setMode("hidden");
      harness.getSlot().setViewer({
        nodeID: "src-1",
        source: "project-asset",
        assetID: "asset-src-1",
        kind: "image",
        media: harness.sourceMedia,
      });
    });
    await waitFor(() => Boolean(view.queryTestID("viewer-annotate-button")), "viewer opened");
    await click(view.byTestID("viewer-annotate-button"));
    await waitFor(
      () =>
        view.queryTestID("media-viewer") === null &&
        Boolean(view.queryTestID("image-editor-stage")),
      "switched to annotate editor with no nesting",
    );
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(harness.getSlot().imageEditTarget?.mode).toBe("annotate");
    expect(harness.getPlaybackSuspended()).toBe(true);

    await act(async () => {
      await harness.getSlot().commitImageEdit({
        mode: "annotate",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: harness.sourceMedia,
        payload: sampleAnnotatePayload(),
      });
    });
    await flushMicrotasks(3);

    expect(harness.uploads).toHaveLength(1);
    const upload = harness.uploads[0]!;
    expect(upload.searchParams.get("operation")).toBe("image_annotate");
    expect(JSON.parse(upload.searchParams.get("params") ?? "{}")).toEqual({
      source_width: 1280,
      source_height: 720,
      annotation_count: 3,
      tools_used: ["brush", "arrow", "text"],
    });
    expect(Number(upload.searchParams.get("x"))).toBe(360);
    expect(Number(upload.searchParams.get("y"))).toBe(250);
    expect(harness.getSlot().imageEditTarget).toBeNull();
    expect(harness.getSlot().configurationNode).toBeNull();
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["ann-1"]);
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("src-1->ann-1"),
    ).toEqual({ stage: "holding" });
    await clock.advance(RECENTLY_CREATED_EDGE_HOLD_MS);
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("src-1->ann-1"),
    ).toEqual({ stage: "fading" });
    await clock.advance(RECENTLY_CREATED_EDGE_FADE_MS + 10);
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);

    const notice = view.byTestID("canvas-notice");
    expect(notice.textContent).toBe("已创建批注节点「分镜一 批注」");
    await click(notice);
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(harness.getSlot().configurationNode).toBeNull();
  });

  test("rejects stale commits on target mismatch, source deletion during upload, and project switch during reload failure", async () => {
    setLocaleForTest("zh-Hans");
    const uploadGate = deferred<Response>();
    const reloadGate = deferred<unknown>();
    let useUploadGate = true;
    let allowReloadFail = false;

    const harness = mountDerivedCanvas({
      onUpload: () => {
        if (useUploadGate) return uploadGate.promise;
        const readyNode = makeCanvasNode({
          node: makeNode({ id: "ann-reload-fail", name: "失败重载批注", type: "image" }),
        });
        return new Response(JSON.stringify({ node: readyNode, source_node_id: "src-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      onReload: async (defaultReload) => {
        if (allowReloadFail) return await reloadGate.promise;
        return await defaultReload();
      },
    });
    const view = await render(harness.renderCanvas("proj-ann-1"));
    await waitFor(
      () => Boolean(document.querySelector('[data-id="src-1"]')) && Boolean(harness.getSlot()),
      "canvas ready",
    );

    await act(async () => {
      harness.getSlot().openImageEditFromViewer({
        mode: "annotate",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: harness.sourceMedia,
      });
    });
    await waitFor(() => Boolean(harness.getSlot().imageEditTarget), "target ready");

    // 入口校验：mode 不匹配直接忽略，不发上传请求
    await act(async () => {
      await harness.getSlot().commitImageEdit({
        mode: "crop",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: harness.sourceMedia,
        payload: {
          blob: new Blob([new Uint8Array([1])], { type: "image/png" }),
          fileName: "stale.png",
          mimeType: "image/png",
          params: {
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            source_width: 1280,
            source_height: 720,
            aspect_ratio: "free",
          },
        },
      } as DerivedImageCommit);
    });
    expect(harness.uploads).toHaveLength(0);

    // 异步 upload 期间删除源节点 → clearMatching 递增 epoch，不弹通知且关闭模态
    let pendingUpload: Promise<void> | null = null;
    await act(async () => {
      pendingUpload = harness.getSlot().commitImageEdit({
        mode: "annotate",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: harness.sourceMedia,
        payload: sampleAnnotatePayload(),
      });
    });
    await waitFor(() => harness.uploads.length === 1, "upload started");
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "node",
        kind: "deleted",
        id: "src-1",
        project_id: "proj-ann-1",
        revision: 99,
      });
    });
    await waitFor(() => harness.getSlot().imageEditTarget === null, "modal cleared on delete");
    uploadGate.resolve(
      new Response(
        JSON.stringify({
          node: makeCanvasNode({
            node: makeNode({ id: "ann-stale", name: "过期批注", type: "image" }),
          }),
          source_node_id: "src-1",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await act(async () => {
      await pendingUpload;
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-notice")).toBeNull();

    // 重新切入失败 reload 分支：reload 失败前切项目 → 不弹过期 reload-failed 通知
    useUploadGate = false;
    allowReloadFail = true;
    await act(async () => {
      harness.getSlot().openImageEditFromViewer({
        mode: "annotate",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: harness.sourceMedia,
      });
    });
    await waitFor(() => Boolean(harness.getSlot().imageEditTarget), "target reopened");
    let reloadFailureCommit: Promise<void> | null = null;
    await act(async () => {
      reloadFailureCommit = harness.getSlot().commitImageEdit({
        mode: "annotate",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: harness.sourceMedia,
        payload: sampleAnnotatePayload(),
      });
    });
    await waitFor(() => harness.uploads.length === 2, "second upload finished");
    await view.rerender(harness.renderCanvas("proj-ann-2"));
    reloadGate.reject(new Error("reload boom"));
    await act(async () => {
      await reloadFailureCommit;
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-notice")).toBeNull();
  });

  test("flushes pending layout before upload and skips upload or stale success/failure notices when project switches mid-flight", async () => {
    setLocaleForTest("zh-Hans");
    const flushGate = deferred<void>();
    const reloadGate = deferred<unknown>();
    let allowReloadFail = false;
    let holdFlush = false;
    const notices: string[] = [];

    const harness = mountDerivedCanvas({
      onFlushLayout: async () => {
        if (holdFlush) await flushGate.promise;
      },
      onReload: async (defaultReload) => {
        if (allowReloadFail) return await reloadGate.promise;
        return await defaultReload();
      },
    });
    // 为真实队列先放入一条待冲刷布局，再在 flush 期间切换项目
    const { useCanvasDerivedImageEditor } =
      await import("@/features/canvas/useCanvasDerivedImageEditor");
    const { useState } = await import("react");
    let apiRef: ReturnType<typeof useCanvasDerivedImageEditor> | null = null;
    const HookHarness = ({ projectID }: { projectID: string }) => {
      const [target, setTarget] = useState<DerivedImageEditTarget | null>(null);
      apiRef = useCanvasDerivedImageEditor({
        projectID,
        target,
        setTarget,
        flow: { current: null },
        flushPendingCanvasLayouts: async () => {
          harness.eventOrder.push("flush-layout");
          if (holdFlush) await flushGate.promise;
        },
        run: async (work) => await work(),
        reloadCanvas: async () => {
          harness.eventOrder.push("reload");
          if (allowReloadFail) await reloadGate.promise;
        },
        setConfigurationNode: () => {},
        setExpandedVersionNodeID: () => {},
        closeEditing: () => {},
        closeViewer: () => {},
        revealCreatedEdges: () => {},
        showNotice: (text) => notices.push(text),
        handoffFocusToNodeCard: () => {},
      });
      return null;
    };

    const view = await render(<HookHarness projectID="proj-a" />);
    const srcNode = makeCanvasNode({
      node: makeNode({
        id: "src-1",
        type: "image",
        name: "分镜一",
        media: harness.sourceMedia,
        current_asset_id: "asset-src-1",
      }),
      x: 100,
      y: 100,
      width: 224,
      height: 126,
    });
    canvasStore.getState().applySnapshot({
      project: makeProject({ id: "proj-a" }),
      nodes: [srcNode],
      groups: [],
    });

    // 1. flush 期间切项目 → 绝不发起 upload
    holdFlush = true;
    await act(async () => {
      apiRef!.openFromNode("annotate", "src-1");
    });
    const abortedCommit = apiRef!.commit({
      mode: "annotate",
      sourceNodeID: "src-1",
      sourceAssetID: "asset-src-1",
      media: harness.sourceMedia,
      payload: sampleAnnotatePayload(),
    });
    await view.rerender(<HookHarness projectID="proj-b" />);
    flushGate.resolve();
    await act(async () => {
      await abortedCommit;
    });
    expect(harness.eventOrder).toEqual(["flush-layout"]);
    expect(harness.uploads).toHaveLength(0);
    expect(notices).toHaveLength(0);

    // 2. 正常顺序 flush-layout -> upload -> reload，且 reload 期间切项目不弹成功通知
    harness.eventOrder.length = 0;
    holdFlush = false;
    allowReloadFail = true;
    await act(async () => {
      apiRef!.openFromNode("annotate", "src-1");
    });
    const staleSuccess = apiRef!.commit({
      mode: "annotate",
      sourceNodeID: "src-1",
      sourceAssetID: "asset-src-1",
      media: harness.sourceMedia,
      payload: sampleAnnotatePayload(),
    });
    await waitFor(() => harness.eventOrder.includes("reload"), "reload started");
    expect(harness.eventOrder).toEqual(["flush-layout", "upload", "reload"]);
    await view.rerender(<HookHarness projectID="proj-c" />);
    reloadGate.resolve(undefined);
    await act(async () => {
      await staleSuccess;
    });
    expect(notices).toHaveLength(0);
  });
});
