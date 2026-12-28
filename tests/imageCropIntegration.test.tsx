import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, useContext, type ComponentProps } from "react";
import type {
  CanvasOverlaySlotProps,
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
import { ImageCropModal } from "@/features/image-editor/ImageCropModal";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import { Assets, type AssetDerivation, type CanvasNode, type NodeVersion } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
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

describe("MediaViewer crop entries and derivation source info", () => {
  test("shows crop orb and stage menu item for canvas image nodes including historical versions even when task-locked, and hides them for standalone or non-image items", async () => {
    setLocaleForTest("zh-Hans");
    const cropTargets: DerivedImageEditTarget[] = [];
    const onEditImage = mock((target: DerivedImageEditTarget) => {
      cropTargets.push(target);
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

    const editBtn = view.byTestID<HTMLButtonElement>("viewer-edit-button");
    expect(editBtn.disabled).toBe(false);
    await click(editBtn);
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-crop")), "edit menu open");
    await click(view.byTestID("viewer-edit-crop"));
    expect(cropTargets).toHaveLength(1);
    expect(cropTargets[0]).toMatchObject({
      mode: "crop",
      sourceNodeID: "node-src",
      sourceAssetID: "asset-v1",
      media: v1.media!,
    });

    // 舞台右键菜单的「编辑」子菜单提供「裁剪」且不受 taskLocked 禁用
    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 40,
        }),
      );
    });
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-edit")), "stage menu open");
    const editSubTrigger = view.byTestID("viewer-stage-edit");
    await act(async () => {
      editSubTrigger.focus();
    });
    await pressKey(editSubTrigger, "ArrowRight");
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-crop")), "stage submenu open");
    const stageCrop = view.byTestID("viewer-stage-crop");
    expect(stageCrop.textContent).toContain("裁剪");
    expect(stageCrop.hasAttribute("data-disabled")).toBe(false);
    await click(stageCrop);
    expect(cropTargets).toHaveLength(2);
    await view.unmount();

    // 资源库独立条目（无 nodeID）、视频与音频均不显示图片「编辑」入口
    for (const ineligible of [
      { nodeID: undefined, source: "library-item" as const, blobID: "blob-1", assetID: undefined },
      { nodeID: undefined, source: "project-asset" as const, assetID: "asset-only" },
      { kind: "video" as const, media: imagePreview("vid", { mime_type: "video/mp4" }) },
      { kind: "audio" as const, media: imagePreview("aud", { mime_type: "audio/mpeg" }) },
    ]) {
      const otherView = await openViewer(ineligible, { onEditImage });
      expect(otherView.queryTestID("viewer-edit-button")).toBeNull();
      const otherStage = otherView.byTestID("media-viewer-stage");
      await act(async () => {
        otherStage.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 40,
            clientY: 40,
          }),
        );
      });
      await flushMicrotasks(2);
      expect(otherView.queryTestID("viewer-stage-edit")).toBeNull();
      await otherView.unmount();
    }
  });

  test("renders source info drawer for derivation-only image without AI fields or apply config, including removed source placeholder", async () => {
    setLocaleForTest("zh-Hans");
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const activeDerivation: AssetDerivation = {
      asset_id: "asset-crop",
      project_id: "proj-1",
      operation: "image_crop",
      params_json: JSON.stringify({
        x: 120,
        y: 80,
        width: 640,
        height: 360,
        source_width: 1280,
        source_height: 720,
        aspect_ratio: "16:9",
      }),
      created_at: 10,
      inputs: [
        {
          slot_index: 0,
          role: "source",
          kind: "image",
          name: "原图素材.png",
          input_asset_id: "asset-origin",
          input_blob_id: "blob-origin",
          removed: false,
        },
      ],
    };
    let currentDerivation: AssetDerivation = activeDerivation;
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockImplementation(
      async () => currentDerivation,
    );
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-origin": imagePreview("原图素材", { media_url: "/media/origin.png" }),
    });

    try {
      const view = await openViewer(
        {
          assetID: "asset-crop",
          metadataOpen: false,
          media: imagePreview("裁剪结果", {
            width: 640,
            height: 360,
            has_metadata: false,
            has_derivation: true,
          }),
        },
        {
          onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
        },
      );
      await waitFor(() => Boolean(view.queryTestID("viewer-metadata-toggle")), "info toggle ready");
      const infoOrb = view.byTestID("viewer-metadata-toggle");
      expect(infoOrb.getAttribute("aria-label")).toBe("来源信息");

      // 舞台右键菜单文案显示「显示来源信息」
      await act(async () => {
        view
          .byTestID("media-viewer-stage")
          .dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: 40,
              clientY: 40,
            }),
          );
      });
      await flushMicrotasks(2);
      expect(view.byTestID("viewer-stage-metadata").textContent).toContain("显示来源信息");
      await click(view.byTestID("viewer-stage-metadata"));
      await waitFor(() => Boolean(view.queryTestID("viewer-metadata-panel")), "source info opened");

      const panel = view.byTestID("viewer-metadata-panel");
      expect(panel.getAttribute("aria-label")).toBe("来源信息");
      expect(panel.textContent).toContain("来源信息");
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("图片裁剪");
      expect(view.byTestID("viewer-derivation-operation").querySelector("span")?.textContent).toBe(
        "处理方式",
      );
      expect(view.byTestID("viewer-parameter-region").textContent).toContain("120");
      expect(view.byTestID("viewer-parameter-region").textContent).toContain("80");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toContain("640×360");
      expect(panel.querySelector("table caption")?.textContent).toBe("裁剪参数");
      expect(panel.textContent).not.toContain("生成参数");
      expect(view.byTestID("viewer-parameter-source_size").textContent).toContain("1280×720");
      expect(view.byTestID("viewer-parameter-aspect_ratio").textContent).toContain("16:9");
      expect(view.byTestID("metadata-input-0").textContent).toContain("原图素材.png");
      expect(view.byTestID("metadata-input-0").querySelector("img")?.getAttribute("src")).toBe(
        "/media/origin.png",
      );

      // 绝不渲染 AI 生成字段或「应用配置」
      expect(view.queryTestID("viewer-metadata-model")).toBeNull();
      expect(view.queryTestID("viewer-metadata-provider")).toBeNull();
      expect(view.queryTestID("viewer-metadata-mode")).toBeNull();
      expect(view.queryTestID("viewer-metadata-prompt")).toBeNull();
      expect(view.queryTestID("viewer-raw-info")).toBeNull();
      expect(view.queryTestID("viewer-apply-config")).toBeNull();

      // 标题区仅避让右侧双常驻控制钮（窄视口折叠由 .viewer-inspector-header 的 @media (max-width: 760px) 统一控制）
      const header = panel.querySelector("header");
      expect(header?.classList.contains("viewer-inspector-header")).toBe(true);
      expect(header?.className ?? "").not.toContain("max-[760px]:");
      await view.unmount();

      // Tier 2 删除原图后显示已移除占位
      currentDerivation = {
        ...activeDerivation,
        params_json: JSON.stringify({
          x: 0,
          y: 0,
          width: 640,
          height: 360,
          source_width: 1280,
          source_height: 720,
          aspect_ratio: "free",
        }),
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
      };
      const removedView = await openViewer({
        assetID: "asset-crop",
        metadataOpen: true,
        media: imagePreview("裁剪结果", {
          width: 640,
          height: 360,
          has_metadata: false,
          has_derivation: true,
        }),
      });
      await waitFor(
        () => Boolean(removedView.queryTestID("metadata-input-removed-0")),
        "removed source rendered",
      );
      expect(removedView.byTestID("metadata-input-removed-0").textContent).toContain(
        "已删除原图.png",
      );
      expect(removedView.byTestID("metadata-input-removed-0").textContent).toContain("已移除");
      expect(removedView.byTestID("viewer-parameter-aspect_ratio").textContent).toContain("自由");
      await removedView.unmount();

      // getAssetDerivation 查询失败时按钮、舞台右键与错误抽屉标题仍保持「来源信息」，绝不误标「生成信息」
      derivSpy.mockRejectedValueOnce(new Error("derivation unavailable"));
      const errorView = await openViewer({
        assetID: "asset-crop-err",
        metadataOpen: false,
        media: imagePreview("裁剪失败样本", {
          width: 640,
          height: 360,
          has_metadata: false,
          has_derivation: true,
        }),
      });
      await waitFor(
        () => Boolean(errorView.queryTestID("viewer-metadata-toggle")),
        "source info error toggle ready",
      );
      expect(errorView.byTestID("viewer-metadata-toggle").getAttribute("aria-label")).toBe(
        "来源信息",
      );
      await act(async () => {
        errorView.byTestID("media-viewer-stage").dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 40,
            clientY: 40,
          }),
        );
      });
      await flushMicrotasks(2);
      expect(errorView.byTestID("viewer-stage-metadata").textContent).toContain("显示来源信息");
      await click(errorView.byTestID("viewer-stage-metadata"));
      await waitFor(
        () => Boolean(errorView.queryTestID("viewer-metadata-panel")),
        "source info error drawer opened",
      );
      const errPanel = errorView.byTestID("viewer-metadata-panel");
      expect(errPanel.getAttribute("aria-label")).toBe("来源信息");
      expect(errPanel.querySelector("header span")?.textContent).toBe("来源信息");
      expect(errPanel.textContent).not.toContain("生成信息");
      expect(errPanel.querySelector('[role="alert"]')).not.toBeNull();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });
});

interface UploadRecord {
  url: URL;
  bodyBytes: number;
}

function mountCropCanvas(options?: { failUpload?: boolean; existingBlocker?: boolean }) {
  const project = makeProject({ id: "proj-crop", viewport: { x: 0, y: 0, zoom: 1 } });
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
          media: imagePreview("占位", { width: 224, height: 224 }),
          current_asset_id: "asset-blocker",
        }),
        // 恰好占据 src-1 右侧首个候选位 (100 + 224 + 36 = 360, 100)
        x: 360,
        y: 100,
        width: 224,
        height: 224,
      }),
    );
  }

  let createdSeq = 0;
  let flushCalls = 0;
  const eventOrder: string[] = [];
  const uploads: UploadRecord[] = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    let raw: string;
    if (typeof input === "string") raw = input;
    else if (input instanceof URL) raw = input.toString();
    else raw = input.url;
    const url = new URL(raw);
    if (url.pathname === "/upload/derived-image-node") {
      eventOrder.push("upload");
      const body = init?.body as Blob | undefined;
      uploads.push({ url, bodyBytes: body?.size ?? 0 });
      if (options?.failUpload) {
        return new Response('kurobako_err:{"code":"invalid_derivation_params"}', {
          status: 400,
          headers: { "Content-Type": "text/plain" },
        });
      }
      createdSeq += 1;
      const params = JSON.parse(url.searchParams.get("params") ?? "{}");
      const posX = Number(url.searchParams.get("x"));
      const posY = Number(url.searchParams.get("y"));
      const createdNode = makeCanvasNode({
        node: makeNode({
          id: `crop-${createdSeq}`,
          type: "image",
          name: `分镜一 裁剪${createdSeq > 1 ? ` ${createdSeq}` : ""}`,
          name_is_auto: true,
          type_locked: true,
          current_asset_id: `asset-crop-${createdSeq}`,
          node_references: [
            {
              source_node_id: String(url.searchParams.get("source_node_id")),
              source_type: "image",
              current_asset_id: String(url.searchParams.get("source_asset_id")),
              media: sourceMedia,
            },
          ],
          media: imagePreview(`裁剪${createdSeq}`, {
            width: params.width,
            height: params.height,
            has_metadata: false,
            has_derivation: true,
          }),
        }),
        x: posX,
        y: posY,
        width: 224,
        height: 224,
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
    return originalFetch(input, init);
  }) as typeof fetch;

  const backend = createWorkspaceBackend({
    project,
    nodes,
    handle: async (method) => {
      if (method === "Assets.ImageUploadURL") {
        return "http://127.0.0.1:41234/upload";
      }
      if (method === "Projects.GetCanvas") {
        return { project: structuredClone(project), nodes: structuredClone(nodes) };
      }
      if (method === "Projects.SaveCanvasLayouts") {
        flushCalls += 1;
        eventOrder.push("flush-layout");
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

  const ready = async () => {
    const view = await render(
      <Canvas
        projectID={project.id}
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
              {nextSlot.imageEditTarget?.mode === "crop" ? (
                <ImageCropModal
                  open
                  sourceURL={nextSlot.imageEditTarget.media.media_url}
                  sourceMimeType={nextSlot.imageEditTarget.media.mime_type}
                  sourceName={nextSlot.imageEditTarget.media.name}
                  onClose={nextSlot.closeImageEdit}
                  onCommit={(payload) =>
                    nextSlot.commitImageEdit({
                      ...nextSlot.imageEditTarget!,
                      mode: "crop",
                      payload,
                    })
                  }
                />
              ) : null}
            </>
          );
        }}
      >
        <CanvasProbe />
      </Canvas>,
    );
    await waitFor(
      () =>
        Boolean(slot) &&
        Boolean(visibilityApi) &&
        Boolean(document.querySelector('[data-id="src-1"]')),
      "canvas ready for crop integration",
    );
    return view;
  };

  return {
    sourceMedia,
    uploads,
    eventOrder,
    getFlushCalls: () => flushCalls,
    getPlaybackSuspended: () => playbackSuspended,
    getSlot: () => slot!,
    getVisibility: () => visibilityApi!,
    ready,
  };
}

const samplePayload = () => ({
  blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" }),
  fileName: "shot-crop.png",
  mimeType: "image/png" as const,
  params: {
    x: 100,
    y: 50,
    width: 640,
    height: 640,
    source_width: 1280,
    source_height: 720,
    aspect_ratio: "1:1" as const,
  },
});

describe("Canvas image crop handoff, placement, visibility echo, and notice", () => {
  test("closes MediaViewer before opening ImageCropModal with no nested dialogs and keeps error inside modal on failed commit", async () => {
    setLocaleForTest("zh-Hans");
    const harness = mountCropCanvas({ failUpload: true });
    const view = await harness.ready();

    await act(async () => {
      harness.getSlot().setViewer({
        nodeID: "src-1",
        source: "project-asset",
        assetID: "asset-src-1",
        kind: "image",
        media: harness.sourceMedia,
      });
    });
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-button")), "viewer opened");
    await click(view.byTestID("viewer-edit-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-crop")), "edit menu open");
    await click(view.byTestID("viewer-edit-crop"));
    await waitFor(
      () =>
        view.queryTestID("media-viewer") === null &&
        Boolean(view.queryTestID("image-editor-stage")),
      "switched from viewer to crop editor without nesting",
    );
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(harness.getSlot().imageEditTarget?.sourceNodeID).toBe("src-1");
    expect(harness.getPlaybackSuspended()).toBe(true);

    // 失败上传必须抛给调用方且不写 canvas-error，也不关闭编辑器
    let rejected = false;
    try {
      await act(async () => {
        await harness.getSlot().commitImageEdit({
          ...harness.getSlot().imageEditTarget!,
          mode: "crop",
          payload: samplePayload(),
        });
      });
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    expect(harness.getSlot().imageEditTarget).not.toBeNull();
    expect(harness.getPlaybackSuspended()).toBe(true);
    expect(view.queryTestID("canvas-error")).toBeNull();

    // 从大查看器进入裁剪后取消，自动恢复原大查看器；关闭大查看器后恢复画布播放
    await act(async () => {
      harness.getSlot().closeImageEdit();
    });
    await waitFor(
      () =>
        view.queryTestID("image-editor-stage") === null &&
        Boolean(view.queryTestID("media-viewer")),
      "crop modal closed and viewer restored",
    );
    expect(harness.getSlot().imageEditTarget).toBeNull();
    expect(harness.getPlaybackSuspended()).toBe(true);
    await act(async () => {
      harness.getSlot().setViewer(null);
    });
    await waitFor(() => view.queryTestID("media-viewer") === null, "viewer closed");
    expect(harness.getPlaybackSuspended()).toBe(false);
  });

  test("flushes layout outside queue, places cropped node at first non-overlapping right slot, collapses old panels, keeps selection exclusive, reveals edges by mode, and focuses node from notice", async () => {
    setLocaleForTest("zh-Hans");
    const clock = installFakeClock(150);
    const harness = mountCropCanvas({ existingBlocker: true });
    const view = await harness.ready();

    // 预先打开原生成面板，并在 focused 模式下提交第一次裁剪：避开 (360, 100) 落到下方 (360, 348)
    await act(async () => {
      harness.getSlot().setConfigurationNode("src-1");
      harness.getVisibility().setMode("focused");
      harness.getSlot().openImageEditFromViewer({
        mode: "crop",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: harness.sourceMedia,
      });
    });
    await waitFor(() => Boolean(harness.getSlot().imageEditTarget), "crop target set");

    await act(async () => {
      await harness.getSlot().commitImageEdit({
        ...harness.getSlot().imageEditTarget!,
        mode: "crop",
        payload: samplePayload(),
      });
    });
    await flushMicrotasks(3);

    expect(harness.uploads).toHaveLength(1);
    const firstUpload = harness.uploads[0]!.url;
    expect(firstUpload.searchParams.get("project_id")).toBe("proj-crop");
    expect(firstUpload.searchParams.get("source_node_id")).toBe("src-1");
    expect(firstUpload.searchParams.get("source_asset_id")).toBe("asset-src-1");
    expect(firstUpload.searchParams.get("operation")).toBe("image_crop");
    // 原节点 (100,100,224x126)，阻塞节点占 (360,100,224x224)，裁剪图 1:1 渲染 224x224 应落到 (360, 348)
    expect(Number(firstUpload.searchParams.get("x"))).toBe(360);
    expect(Number(firstUpload.searchParams.get("y"))).toBe(348);

    // 编辑器已关闭、旧生成面板收起、仅单选新建节点、focused 模式下无冗余回显
    expect(harness.getSlot().imageEditTarget).toBeNull();
    expect(harness.getSlot().configurationNode).toBeNull();
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["crop-1"]);
    expect(canvasStore.getState().edges.some((edge) => edge.id === "src-1->crop-1")).toBe(true);
    expect(canvasStore.getState().edges.every((edge) => !edge.selected)).toBe(true);
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);

    // 底部轻提示可点击定位且不自动打开生成面板
    const notice = view.byTestID("canvas-notice");
    expect(notice.tagName).toBe("BUTTON");
    expect(notice.textContent).toBe("已创建裁剪节点「分镜一 裁剪」");
    await click(notice);
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(harness.getSlot().configurationNode).toBeNull();

    // hidden 模式下提交第二次裁剪：触发 1200ms holding + 150ms fading 只读成线回显
    await act(async () => {
      harness.getVisibility().setMode("hidden");
      harness.getSlot().openImageEditFromViewer({
        mode: "crop",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: harness.sourceMedia,
      });
    });
    await act(async () => {
      await harness.getSlot().commitImageEdit({
        ...harness.getSlot().imageEditTarget!,
        mode: "crop",
        payload: samplePayload(),
      });
    });
    await flushMicrotasks(3);
    expect(canvasStore.getState().edges.some((edge) => edge.id === "src-1->crop-2")).toBe(true);
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("src-1->crop-2"),
    ).toEqual({ stage: "holding" });
    await clock.advance(RECENTLY_CREATED_EDGE_HOLD_MS);
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("src-1->crop-2"),
    ).toEqual({ stage: "fading" });
    await clock.advance(RECENTLY_CREATED_EDGE_FADE_MS + 10);
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("src-1->crop-2"),
    ).toBeUndefined();

    // all 模式下提交第三次裁剪：新边直接正常可见且不附加只读回显
    await act(async () => {
      harness.getVisibility().setMode("all");
      harness.getSlot().openImageEditFromViewer({
        mode: "crop",
        sourceNodeID: "src-1",
        sourceAssetID: "asset-src-1",
        media: harness.sourceMedia,
      });
    });
    await act(async () => {
      await harness.getSlot().commitImageEdit({
        ...harness.getSlot().imageEditTarget!,
        mode: "crop",
        payload: samplePayload(),
      });
    });
    await flushMicrotasks(3);
    expect(canvasStore.getState().edges.some((edge) => edge.id === "src-1->crop-3")).toBe(true);
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["crop-3"]);
  });
});
