import { act } from "react";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ReactFlowProvider } from "@xyflow/react";
import { createStore } from "zustand/vanilla";
import type { Canvas, NodeVersion, NodeVersionPreview } from "@/api/client";
import { VersionVisual } from "@/components/shared/MediaAssetVisual";
import { canvasStore, createCanvasStore } from "@/features/canvas/canvasStore";
import { createCanvasVersionOperations } from "@/features/canvas/configOverwritePreview";
import { VersionSelectorContext, type ExpandedVersionStoreState } from "@/features/canvas/contexts";
import { buildInlineStackSnapshot } from "@/features/canvas/nodes/InlineVersionTransition";
import { ImageNode } from "@/features/canvas/nodes/ImageNode";
import { VersionSelector } from "@/features/canvas/nodes/VersionSelector";
import { VideoNode } from "@/features/canvas/nodes/VideoNode";
import { Nodes } from "@/mygo";
import { click, flushMicrotasks, render } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject, makeVersion } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const originalIntersectionObserver = globalThis.IntersectionObserver;
let listSpy: ReturnType<typeof spyOn<typeof Nodes, "listNodeVersions">> | undefined;

afterEach(() => {
  listSpy?.mockRestore();
  listSpy = undefined;
  globalThis.IntersectionObserver = originalIntersectionObserver;
  canvasStore.getState().reset();
});

interface ControlledObserverEntry {
  readonly options?: IntersectionObserverInit;
  readonly target: Element;
  readonly trigger: (isIntersecting: boolean) => void;
  readonly disconnected: () => boolean;
}

function installControlledIntersectionObserver(): ControlledObserverEntry[] {
  const entries: ControlledObserverEntry[] = [];
  globalThis.IntersectionObserver = class {
    private isDisconnected = false;
    constructor(
      private readonly callback: IntersectionObserverCallback,
      private readonly options?: IntersectionObserverInit,
    ) {}
    observe(target: Element): void {
      entries.push({
        options: this.options,
        target,
        disconnected: () => this.isDisconnected,
        trigger: (isIntersecting) => {
          if (this.isDisconnected) return;
          this.callback(
            [{ isIntersecting, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        },
      });
    }
    disconnect(): void {
      this.isDisconnected = true;
    }
    unobserve(): void {}
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
  return entries;
}

function makePreview(
  id: string,
  versionNumber: number,
  mediaOverrides?: Partial<NonNullable<NodeVersionPreview["media"]>> | null,
): NodeVersionPreview {
  const media =
    mediaOverrides === null
      ? undefined
      : makeMediaPreview({
          name: `v${versionNumber}.png`,
          media_url: `/media/${id}.png`,
          thumbnail_url: `/thumb/${id}.jpg`,
          width: 640,
          height: 360,
          ...mediaOverrides,
        });
  return {
    id,
    version_number: versionNumber,
    ...(media ? { media } : {}),
  };
}

function makeVersionContext(
  expandedStore = createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID: null })),
  onDeleteVersion?: (nodeID: string, versionID: string) => Promise<{ remaining: NodeVersion[]; collapsed: boolean }>,
) {
  const noopAsync = async () => ({ status: "applied" as const, message: "" });
  return {
    expandedStore,
    setExpandedNodeID: (next: string | null) => {
      if (expandedStore.getState().expandedNodeID !== next) {
        expandedStore.setState({ expandedNodeID: next });
      }
    },
    onRequestSwitchVersion: async () => ({ apply: null }),
    onPreviewVersionConfig: async () => ({ basis: { revision: 0, wire_signature: "[]" }, preview: null }),
    onApplyVersionConfig: noopAsync,
    onBranchVersion: async () => ({ status: "failed" as const, message: "" }),
    onStartVersionDrag: () => {},
    onDeleteVersion:
      onDeleteVersion ?? (async () => ({ remaining: [], collapsed: true })),
    onRetryVersionConfig: noopAsync,
    onRetryVersionCanvasReload: noopAsync,
    onOpenVersionViewer: () => {},
    onVersionListChange: () => {},
    onAudioDrawerResize: () => {},
  };
}

const VALID_GIF = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
const VALID_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("version stack preview visual and sync", () => {
  test("VersionVisual enables lazy img loading, guards video fallback with rootMargin 0px, and falls back to icon without media_url", async () => {
    const observers = installControlledIntersectionObserver();

    const imageView = await render(<VersionVisual kind="image" version={makePreview("img-1", 1)} />);
    const imageEl = imageView.container.querySelector("img");
    expect(imageEl?.getAttribute("loading")).toBe("lazy");
    expect(imageEl?.getAttribute("src")).toBe("/thumb/img-1.jpg");
    await imageView.unmount();

    const missingMediaView = await render(
      <VersionVisual
        kind="video"
        version={makePreview("vid-empty", 1, { media_url: "", thumbnail_url: "" })}
      />,
    );
    expect(missingMediaView.container.querySelector("video")).toBeNull();
    expect(missingMediaView.container.querySelector("img")).toBeNull();
    expect(missingMediaView.container.querySelector(".media-asset-icon")).not.toBeNull();
    await missingMediaView.unmount();

    const noPosterVideo = makePreview("vid-no-poster", 2, {
      mime_type: "video/mp4",
      media_url: "/media/vid-no-poster.mp4",
      thumbnail_url: "",
    });
    const noPosterView = await render(<VersionVisual kind="video" version={noPosterVideo} />);
    expect(noPosterView.container.querySelector("video")).toBeNull();
    expect(observers).toHaveLength(1);
    expect(observers[0]?.options?.rootMargin).toBe("0px");

    await act(async () => observers[0]!.trigger(false));
    expect(noPosterView.container.querySelector("video")).toBeNull();

    await act(async () => observers[0]!.trigger(true));
    const mountedNoPosterVideo = noPosterView.container.querySelector("video");
    expect(mountedNoPosterVideo?.getAttribute("src")).toBe("/media/vid-no-poster.mp4");
    expect(mountedNoPosterVideo?.getAttribute("preload")).toBe("metadata");
    expect(mountedNoPosterVideo?.muted).toBe(true);
    expect(observers[0]?.disconnected()).toBe(true);
    await noPosterView.unmount();

    observers.length = 0;
    const validPosterDataURL = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const posterVideo = makePreview("vid-poster", 3, {
      mime_type: "video/mp4",
      media_url: "/media/vid-poster.mp4",
      thumbnail_url: validPosterDataURL,
    });
    const posterView = await render(<VersionVisual kind="video" version={posterVideo} />);
    const posterImg = posterView.container.querySelector("img");
    expect(posterImg?.getAttribute("loading")).toBe("lazy");
    expect(posterImg?.getAttribute("src")).toBe(validPosterDataURL);
    expect(posterView.container.querySelector("video")).toBeNull();
    expect(observers).toHaveLength(0);

    await act(async () => {
      posterImg!.dispatchEvent(new Event("error"));
    });
    expect(posterView.container.querySelector("video")).toBeNull();
    expect(observers).toHaveLength(1);
    expect(observers[0]?.options?.rootMargin).toBe("0px");

    await act(async () => observers[0]!.trigger(true));
    const fallbackVideo = posterView.container.querySelector("video");
    expect(fallbackVideo?.getAttribute("src")).toBe("/media/vid-poster.mp4");
    expect(fallbackVideo?.muted).toBe(true);
    await posterView.unmount();

    // 当环境不存在 IntersectionObserver 时默认可见，直接渲染静音元数据视频预览
    globalThis.IntersectionObserver = undefined as unknown as typeof IntersectionObserver;
    const noIOView = await render(<VersionVisual kind="video" version={noPosterVideo} />);
    expect(noIOView.container.querySelector("video")?.getAttribute("src")).toBe(
      "/media/vid-no-poster.mp4",
    );
  });

  test("canvasStore projects and deeply compares version_previews and atomically syncs version summaries", () => {
    const store = createCanvasStore();
    const snap = (nodes: Canvas["nodes"]): Canvas => ({
      project: makeProject({ id: "proj-preview" }),
      nodes,
      groups: [],
    });
    const nodeAPreviews = [makePreview("a-1", 1), makePreview("a-2", 2)];
    const nodeBPreviews = [makePreview("b-1", 1), makePreview("b-2", 2)];

    store.getState().applySnapshot(
      snap([
        makeCanvasNode({
          node: {
            id: "node-a",
            version_count: 2,
            selected_version_id: "a-2",
            version_previews: nodeAPreviews,
          },
        }),
        makeCanvasNode({
          node: {
            id: "node-b",
            version_count: 2,
            selected_version_id: "b-2",
            version_previews: nodeBPreviews,
          },
        }),
      ]),
      1,
    );

    const firstA = store.getState().nodes[0]!;
    const firstB = store.getState().nodes[1]!;
    expect(firstA.data.versionPreviews).toEqual(nodeAPreviews);
    expect(firstB.data.versionPreviews).toEqual(nodeBPreviews);

    // 内容等价的新数组引用不应触发无关节点重建
    store.getState().applySnapshot(
      snap([
        makeCanvasNode({
          node: {
            id: "node-a",
            version_count: 2,
            selected_version_id: "a-2",
            version_previews: [makePreview("a-1", 1), makePreview("a-2", 2)],
          },
        }),
        makeCanvasNode({
          node: {
            id: "node-b",
            version_count: 2,
            selected_version_id: "b-2",
            version_previews: [makePreview("b-1", 1), makePreview("b-2", 2)],
          },
        }),
      ]),
      2,
    );
    expect(store.getState().nodes[0]).toBe(firstA);
    expect(store.getState().nodes[1]).toBe(firstB);

    // 删旧增新导致版本总数不变但 ID 变化时，仅更新目标节点
    const replacedA = [makePreview("a-2", 2), makePreview("a-3", 3)];
    store.getState().applySnapshot(
      snap([
        makeCanvasNode({
          node: {
            id: "node-a",
            version_count: 2,
            selected_version_id: "a-3",
            version_previews: replacedA,
          },
        }),
        makeCanvasNode({
          node: {
            id: "node-b",
            version_count: 2,
            selected_version_id: "b-2",
            version_previews: [makePreview("b-1", 1), makePreview("b-2", 2)],
          },
        }),
      ]),
      3,
    );
    const updatedA = store.getState().nodes[0]!;
    expect(updatedA).not.toBe(firstA);
    expect(updatedA.data.versionPreviews).toEqual(replacedA);
    expect(store.getState().nodes[1]).toBe(firstB);

    // 缩略图 URL 变化同样会触发节点更新
    const reThumbA = [
      makePreview("a-2", 2),
      makePreview("a-3", 3, { thumbnail_url: "/thumb/a-3-fresh.jpg" }),
    ];
    store.getState().applySnapshot(
      snap([
        makeCanvasNode({
          node: {
            id: "node-a",
            version_count: 2,
            selected_version_id: "a-3",
            version_previews: reThumbA,
          },
        }),
        makeCanvasNode({
          node: {
            id: "node-b",
            version_count: 2,
            selected_version_id: "b-2",
            version_previews: [makePreview("b-1", 1), makePreview("b-2", 2)],
          },
        }),
      ]),
      4,
    );
    const thumbUpdatedA = store.getState().nodes[0]!;
    expect(thumbUpdatedA).not.toBe(updatedA);
    expect(thumbUpdatedA.data.versionPreviews).toEqual(reThumbA);
    expect(store.getState().nodes[1]).toBe(firstB);

    // syncNodeVersionSummary 原子更新 records 与 nodes，等价入参保持零通知与引用稳定
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    store.getState().syncNodeVersionSummary("node-a", 2, [
      makePreview("a-2", 2),
      makePreview("a-3", 3, { thumbnail_url: "/thumb/a-3-fresh.jpg" }),
    ]);
    expect(notifications).toBe(0);
    expect(store.getState().nodes[0]).toBe(thumbUpdatedA);

    const syncedA = [makePreview("a-2", 2), makePreview("a-4", 4)];
    store.getState().syncNodeVersionSummary("node-a", 2, syncedA);
    expect(notifications).toBe(1);
    expect(store.getState().records[0]?.node.version_previews).toEqual(syncedA);
    expect(store.getState().nodes[0]?.data.versionPreviews).toEqual(syncedA);
    expect(store.getState().nodes[1]).toBe(firstB);

    // 剩 1 版时清空 version_previews 并同步 version_count
    store.getState().syncNodeVersionSummary("node-a", 1, undefined);
    unsubscribe();
    expect(notifications).toBe(2);
    expect(store.getState().records[0]?.node.version_count).toBe(1);
    expect(store.getState().records[0]?.node.version_previews).toBeUndefined();
    expect(store.getState().nodes[0]?.data.versionCount).toBe(1);
    expect(store.getState().nodes[0]?.data.versionPreviews).toBeUndefined();
  });

  test("deleteGenerationVersion commits version summary once before reloadCanvas and converges canvasStore on reload failure", async () => {
    const verWithMedia = (id: string, num: number, createdAt = num): NodeVersion =>
      makeVersion({
        id,
        node_id: "node-1",
        version_number: num,
        created_at: createdAt,
        media: makeMediaPreview({
          name: `v${num}.png`,
          media_url: `/media/${id}.png`,
          thumbnail_url: `/thumb/${id}.jpg`,
          width: 640,
          height: 360,
        }),
      });

    const events: string[] = [];
    const syncedPayloads: Array<{
      nodeID: string;
      count: number;
      previews: NodeVersionPreview[] | undefined;
    }> = [];
    const unsortedRemaining = [
      verWithMedia("v4", 4, 40),
      verWithMedia("v1", 1, 10),
      verWithMedia("v3-late", 3, 35),
      verWithMedia("v3-early", 3, 30),
    ];
    const opsOrdered = createCanvasVersionOperations({
      projectID: "proj-1",
      getFlow: () => null,
      enqueue: (work) => work(),
      isTaskLocked: () => false,
      getNode: async () =>
        makeNode({ id: "node-1", type: "image", selected_version_id: "v4", version_count: 5 }),
      listNodeVersions: async () => [...unsortedRemaining, verWithMedia("v2", 2, 20)],
      deleteGenerationVersion: async () => unsortedRemaining,
      reloadCanvas: async () => {
        events.push("reload");
      },
      onCollapseVersionUI: () => events.push("collapse"),
      onNotice: () => {},
      onError: (msg) => events.push(`error:${msg}`),
      confirmConfigOverwrite: async () => true,
      onConfigApplied: () => {},
      onSyncNodeVersions: (nodeID, count, previews) => {
        events.push("sync");
        syncedPayloads.push({ nodeID, count, previews });
      },
    });
    await opsOrdered.deleteGenerationVersion("node-1", "v2");
    expect(events).toEqual(["sync", "reload"]);
    expect(syncedPayloads).toHaveLength(1);
    expect(syncedPayloads[0]?.count).toBe(4);
    expect(syncedPayloads[0]?.previews?.map((item) => item.id)).toEqual([
      "v3-early",
      "v3-late",
      "v4",
    ]);
    expect(Object.keys(syncedPayloads[0]!.previews![0]!).sort()).toEqual([
      "id",
      "media",
      "version_number",
    ]);

    // 音频节点即便剩余 >= 2 版也不下发 version_previews
    const audioPayloads: Array<NodeVersionPreview[] | undefined> = [];
    const audioOps = createCanvasVersionOperations({
      projectID: "proj-1",
      getFlow: () => null,
      enqueue: (work) => work(),
      isTaskLocked: () => false,
      getNode: async () =>
        makeNode({ id: "aud-1", type: "audio", selected_version_id: "a3", version_count: 3 }),
      listNodeVersions: async () => [
        makeVersion({ id: "a1", node_id: "aud-1", version_number: 1 }),
        makeVersion({ id: "a2", node_id: "aud-1", version_number: 2 }),
        makeVersion({ id: "a3", node_id: "aud-1", version_number: 3 }),
      ],
      deleteGenerationVersion: async () => [
        makeVersion({ id: "a1", node_id: "aud-1", version_number: 1 }),
        makeVersion({ id: "a3", node_id: "aud-1", version_number: 3 }),
      ],
      reloadCanvas: async () => {},
      onCollapseVersionUI: () => {},
      onNotice: () => {},
      onError: () => {},
      confirmConfigOverwrite: async () => true,
      onConfigApplied: () => {},
      onSyncNodeVersions: (_id, _count, previews) => audioPayloads.push(previews),
    });
    await audioOps.deleteGenerationVersion("aud-1", "a2");
    expect(audioPayloads).toEqual([undefined]);

    // 默认路径写入真实 canvasStore：reloadCanvas 失败时剩 2 版与剩 1 版均已即时收敛
    const v1 = verWithMedia("v1", 1);
    const v2 = verWithMedia("v2", 2);
    const v3 = verWithMedia("v3", 3);
    canvasStore.getState().applySnapshot(
      {
        project: makeProject({ id: "proj-1" }),
        groups: [],
        nodes: [
          makeCanvasNode({
            node: {
              id: "node-1",
              type: "image",
              selected_version_id: "v3",
              version_count: 3,
              version_previews: [v1, v2, v3].map(({ id, version_number, media }) => ({
                id,
                version_number,
                media,
              })),
            },
          }),
        ],
      },
      1,
    );
    const collapsed: string[] = [];
    const errors: string[] = [];
    let currentRemaining: NodeVersion[] = [v1, v3];
    const storeOps = createCanvasVersionOperations({
      projectID: "proj-1",
      getFlow: () => null,
      enqueue: (work) => work(),
      isTaskLocked: () => false,
      getNode: async () =>
        makeNode({ id: "node-1", type: "image", selected_version_id: "v3", version_count: 3 }),
      listNodeVersions: async () => [v1, v2, v3],
      deleteGenerationVersion: async () => currentRemaining,
      reloadCanvas: async () => {
        throw new Error("画布离线");
      },
      onCollapseVersionUI: (id) => collapsed.push(id),
      onNotice: () => {},
      onError: (msg) => errors.push(msg),
      formatError: (cause) => (cause instanceof Error ? cause.message : "未知错误"),
      confirmConfigOverwrite: async () => true,
      onConfigApplied: () => {},
    });

    await storeOps.deleteGenerationVersion("node-1", "v2");
    expect(collapsed).toEqual([]);
    expect(errors).toEqual(["画布离线"]);
    expect(canvasStore.getState().nodes[0]?.data.versionCount).toBe(2);
    expect(canvasStore.getState().nodes[0]?.data.versionPreviews?.map((item) => item.id)).toEqual([
      "v1",
      "v3",
    ]);

    currentRemaining = [v3];
    await storeOps.deleteGenerationVersion("node-1", "v1");
    expect(collapsed).toEqual(["node-1"]);
    expect(errors).toEqual(["画布离线", "画布离线"]);
    expect(canvasStore.getState().nodes[0]?.data.versionCount).toBe(1);
    expect(canvasStore.getState().nodes[0]?.data.versionPreviews).toBeUndefined();
  });

  test("ImageNode and VideoNode render first-paint collapsed thumbnails with zero version-list requests and lazy video fallback", async () => {
    const observers = installControlledIntersectionObserver();
    listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([]);
    const imgPreviews = [
      makePreview("img-v2", 2, { thumbnail_url: VALID_GIF, media_url: VALID_PNG }),
      makePreview("img-v3", 3, { thumbnail_url: VALID_PNG, media_url: VALID_GIF }),
      makePreview("img-v4", 4, { media_url: "", thumbnail_url: "" }),
    ];
    const vidPosterPreviews = [
      makePreview("vid-v1", 1, {
        mime_type: "video/mp4",
        media_url: "/media/vid-v1.mp4",
        thumbnail_url: VALID_GIF,
      }),
      makePreview("vid-v2", 2, {
        mime_type: "video/mp4",
        media_url: "/media/vid-v2.mp4",
        thumbnail_url: "",
      }),
    ];
    const ctx = makeVersionContext();
    const view = await render(
      <ReactFlowProvider>
        <VersionSelectorContext value={ctx}>
          <ImageNode
            id="img-multi"
            data={{
              name: "图片多版",
              media: makeMediaPreview({ media_url: VALID_PNG, thumbnail_url: VALID_PNG, width: 640, height: 360 }),
              versionCount: 4,
              selectedVersionID: "img-v4",
              versionPreviews: imgPreviews,
            }}
          />
          <ImageNode
            id="img-single"
            data={{
              name: "图片单版",
              media: makeMediaPreview({ media_url: VALID_PNG, thumbnail_url: VALID_PNG, width: 640, height: 360 }),
              versionCount: 1,
              selectedVersionID: "only",
            }}
          />
          <ImageNode
            id="img-empty-preview"
            data={{
              name: "图片无预览",
              media: makeMediaPreview({ media_url: VALID_PNG, thumbnail_url: VALID_PNG, width: 640, height: 360 }),
              versionCount: 2,
              selectedVersionID: "e-2",
              versionPreviews: [],
            }}
          />
          <VideoNode
            id="vid-multi"
            data={{
              name: "视频多版",
              media: makeMediaPreview({
                mime_type: "video/mp4",
                media_url: "/media/vid-v2.mp4",
                thumbnail_url: VALID_GIF,
                width: 640,
                height: 360,
              }),
              versionCount: 2,
              selectedVersionID: "vid-v2",
              versionPreviews: vidPosterPreviews,
            }}
          />
        </VersionSelectorContext>
      </ReactFlowProvider>,
    );

    expect(listSpy).toHaveBeenCalledTimes(0);
    expect(view.queryTestID("version-trigger-img-single")).toBeNull();

    const imgCards = Array.from(
      view.byTestID("version-trigger-img-multi").querySelectorAll<HTMLElement>(":scope > span.version-stack-card"),
    );
    expect(imgCards).toHaveLength(3);
    expect(imgCards[0]!.querySelector("img")?.getAttribute("src")).toBe(VALID_GIF);
    expect(imgCards[0]!.querySelector("img")?.getAttribute("loading")).toBe("lazy");
    expect(imgCards[1]!.querySelector("img")?.getAttribute("src")).toBe(VALID_PNG);
    expect(imgCards[2]!.querySelector(".media-asset-icon")).not.toBeNull();

    const emptyCards = Array.from(
      view.byTestID("version-trigger-img-empty-preview").querySelectorAll<HTMLElement>(":scope > span.version-stack-card"),
    );
    expect(emptyCards).toHaveLength(2);
    for (const card of emptyCards) {
      expect(card.classList.contains("border-canvas")).toBe(false);
      expect(card.classList.contains("shadow-card-sm")).toBe(true);
    }

    const vidTrigger = view.byTestID("version-trigger-vid-multi");
    const vidCards = Array.from(
      vidTrigger.querySelectorAll<HTMLElement>(":scope > span.version-stack-card"),
    );
    expect(vidCards).toHaveLength(2);
    expect(vidCards[0]!.querySelector("img")?.getAttribute("src")).toBe(VALID_GIF);
    expect(vidCards[0]!.querySelector("img")?.getAttribute("loading")).toBe("lazy");
    // 视口外无封面视频不得提前挂载 <video>
    expect(vidCards[1]!.querySelector("video")).toBeNull();

    const fallbackObserver = observers.find((entry) => vidCards[1]!.contains(entry.target));
    expect(fallbackObserver?.options?.rootMargin).toBe("0px");
    await act(async () => fallbackObserver!.trigger(true));
    expect(vidCards[1]!.querySelector("video")?.getAttribute("src")).toBe("/media/vid-v2.mp4");
    expect(vidCards[1]!.querySelector("video")?.muted).toBe(true);
    expect(listSpy).toHaveBeenCalledTimes(0);
  });

  test("syncs collapsed previews across add/switch/delete/replace, lazily invalidates prefetch cache without refetch, and shows placeholder on unprefetched expand", async () => {
    const makeFull = (prefix: string, numbers: number[]): NodeVersion[] =>
      numbers.map((num) =>
        makeVersion({
          id: `${prefix}-v${num}`,
          node_id: prefix,
          version_number: num,
          media: makeMediaPreview({
            media_url: VALID_PNG,
            thumbnail_url: num % 2 === 0 ? VALID_PNG : VALID_GIF,
            width: 640,
            height: 360,
          }),
        }),
      );
    const deferredA = Promise.withResolvers<NodeVersion[]>();
    let nodeACalls = 0;
    listSpy = spyOn(Nodes, "listNodeVersions").mockImplementation(async (nodeID) => {
      if (nodeID === "node-a") {
        nodeACalls += 1;
        return nodeACalls === 1 ? makeFull("node-a", [1, 2, 3]) : deferredA.promise;
      }
      return makeFull("node-b", [1, 2, 3]);
    });

    const ctx = makeVersionContext();
    const renderPair = (props: {
      countA: number;
      selA: string;
      previewsA: NodeVersionPreview[];
      countB: number;
      selB: string;
      previewsB: NodeVersionPreview[];
    }) => (
      <VersionSelectorContext value={ctx}>
        <VersionSelector
          nodeID="node-a"
          kind="image"
          versionCount={props.countA}
          selectedVersionID={props.selA}
          taskLocked={false}
          versionPreviews={props.previewsA}
        />
        <VersionSelector
          nodeID="node-b"
          kind="image"
          versionCount={props.countB}
          selectedVersionID={props.selB}
          taskLocked={false}
          versionPreviews={props.previewsB}
        />
      </VersionSelectorContext>
    );

    const initialA = [
      makePreview("node-a-v1", 1, { thumbnail_url: VALID_GIF }),
      makePreview("node-a-v2", 2, { thumbnail_url: VALID_PNG }),
      makePreview("node-a-v3", 3, { thumbnail_url: VALID_GIF }),
    ];
    const initialB = [
      makePreview("node-b-v1", 1, { thumbnail_url: VALID_GIF }),
      makePreview("node-b-v2", 2, { thumbnail_url: VALID_PNG }),
      makePreview("node-b-v3", 3, { thumbnail_url: VALID_GIF }),
    ];

    const view = await render(
      renderPair({
        countA: 3,
        selA: "node-a-v3",
        previewsA: initialA,
        countB: 3,
        selB: "node-b-v3",
        previewsB: initialB,
      }),
    );
    expect(listSpy).toHaveBeenCalledTimes(0);

    // 悬停预取两个节点
    await act(async () => {
      view.byTestID("version-trigger-node-a").focus();
      view.byTestID("version-trigger-node-b").focus();
    });
    await flushMicrotasks(2);
    expect(listSpy).toHaveBeenCalledTimes(2);

    // 折叠态发生新增（node-a）与删旧增新总数不变（node-b）：零后台重拉且叠片立即更新
    const nextA = [
      makePreview("node-a-v2", 2, { thumbnail_url: VALID_PNG }),
      makePreview("node-a-v3", 3, { thumbnail_url: VALID_GIF }),
      makePreview("node-a-v4", 4, { thumbnail_url: VALID_PNG }),
    ];
    const nextB = [
      makePreview("node-b-v2", 2, { thumbnail_url: VALID_PNG }),
      makePreview("node-b-v3", 3, { thumbnail_url: VALID_GIF }),
      makePreview("node-b-v4", 4, { thumbnail_url: VALID_PNG }),
    ];
    await view.rerender(
      renderPair({
        countA: 4,
        selA: "node-a-v4",
        previewsA: nextA,
        countB: 3,
        selB: "node-b-v4",
        previewsB: nextB,
      }),
    );
    await flushMicrotasks(2);
    expect(listSpy).toHaveBeenCalledTimes(2);
    const topImgA = view
      .byTestID("version-trigger-node-a")
      .querySelectorAll<HTMLImageElement>(":scope > span.version-stack-card img")[2];
    expect(topImgA?.getAttribute("src")).toBe(VALID_PNG);

    // 失效后直接点击展开 node-a：仅单点请求 node-a，返回前显示加载占位而不伪造 3 版摘要或旧缓存
    await click(view.byTestID("version-trigger-node-a"));
    await flushMicrotasks(1);
    expect(listSpy).toHaveBeenCalledTimes(3);
    expect(view.queryTestID("version-loading-node-a")).not.toBeNull();
    expect(view.container.querySelectorAll('[data-version-id]')).toHaveLength(0);

    await act(async () => deferredA.resolve(makeFull("node-a", [1, 2, 3, 4])));
    await flushMicrotasks(2);
    expect(view.queryTestID("version-loading-node-a")).toBeNull();
    expect(view.container.querySelectorAll("[data-version-id]")).toHaveLength(4);

    // 剩 1 版时立即卸载入口
    await view.rerender(
      renderPair({
        countA: 1,
        selA: "node-a-v4",
        previewsA: [],
        countB: 3,
        selB: "node-b-v4",
        previewsB: nextB,
      }),
    );
    expect(view.queryTestID("version-trigger-node-a")).toBeNull();
    expect(view.queryTestID("version-strip-node-a")).toBeNull();
  });

  test("preserves collapse transition during expanded refresh and rejects stale cache on subsequent unprefetched expand", async () => {
    const v123 = [
      makeVersion({ id: "v1", version_number: 1, media: makeMediaPreview({ media_url: VALID_GIF, thumbnail_url: VALID_GIF }) }),
      makeVersion({ id: "v2", version_number: 2, media: makeMediaPreview({ media_url: VALID_PNG, thumbnail_url: VALID_PNG }) }),
      makeVersion({ id: "v3", version_number: 3, media: makeMediaPreview({ media_url: VALID_GIF, thumbnail_url: VALID_GIF }) }),
    ];
    const v1234 = [
      ...v123,
      makeVersion({ id: "v4", version_number: 4, media: makeMediaPreview({ media_url: VALID_PNG, thumbnail_url: VALID_PNG }) }),
    ];
    const refreshDeferred = Promise.withResolvers<NodeVersion[]>();
    const afterReopenDeferred = Promise.withResolvers<NodeVersion[]>();
    let callCount = 0;
    listSpy = spyOn(Nodes, "listNodeVersions").mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) return v123;
      if (callCount === 2) return refreshDeferred.promise;
      return afterReopenDeferred.promise;
    });

    const ctx = makeVersionContext();
    const renderNode = (count: number, selectedID: string, previews: NodeVersionPreview[]) => (
      <VersionSelectorContext value={ctx}>
        <VersionSelector
          nodeID="node"
          kind="image"
          versionCount={count}
          selectedVersionID={selectedID}
          taskLocked={false}
          versionPreviews={previews}
        />
      </VersionSelectorContext>
    );

    const p123 = [
      makePreview("v1", 1, { thumbnail_url: VALID_GIF }),
      makePreview("v2", 2, { thumbnail_url: VALID_PNG }),
      makePreview("v3", 3, { thumbnail_url: VALID_GIF }),
    ];
    const p234 = [
      makePreview("v2", 2, { thumbnail_url: VALID_PNG }),
      makePreview("v3", 3, {
        media_url: "/media/v3-fresh.png",
        thumbnail_url: "/thumb/v3-fresh.jpg",
      }),
      makePreview("v4", 4, { thumbnail_url: "/thumb/v4-new.jpg" }),
    ];
    const view = await render(renderNode(3, "v3", p123));

    // 悬停预取后点击展开，播放无黑边共享卡片展开过渡
    await act(async () => view.byTestID("version-trigger-node").focus());
    await flushMicrotasks(2);
    expect(callCount).toBe(1);
    await click(view.byTestID("version-trigger-node"));
    await flushMicrotasks(1);
    const strip = view.byTestID("version-strip-node");
    const scroll = strip.querySelector<HTMLElement>(".version-strip-scroll")!;
    Object.defineProperty(strip, "offsetWidth", { configurable: true, value: 180 });
    Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 156 });
    expect(view.container.querySelectorAll("[data-version-id]")).toHaveLength(3);

    // 展开态下版本变更发起刷新，返回前保留旧列表避免闪烁
    await view.rerender(renderNode(4, "v4", p234));
    await flushMicrotasks(1);
    expect(callCount).toBe(2);
    expect(view.container.querySelectorAll("[data-version-id]")).toHaveLength(3);

    // 刷新尚未返回时点击收起：快照对齐折叠目标 V2/V3/V4（V1 淡出、V4 从不可见显形）并与底层叠片一致且无 border-canvas
    const snapshot = buildInlineStackSnapshot(
      v123,
      "v4",
      { stripWidth: 180, scrollLeft: 0, clientWidth: 156 },
      false,
      p234,
    )!;
    expect(
      snapshot.cards.map(({ version, inStack, stackX, stackY, stripOpacity }) => ({
        id: version.id,
        inStack,
        stackX,
        stackY,
        stripOpacity,
        thumbnailURL: version.media?.thumbnail_url,
        mediaURL: version.media?.media_url,
      })),
    ).toEqual([
      {
        id: "v1",
        inStack: false,
        stackX: -6,
        stackY: -4,
        stripOpacity: 1,
        thumbnailURL: VALID_GIF,
        mediaURL: VALID_GIF,
      },
      {
        id: "v2",
        inStack: true,
        stackX: -6,
        stackY: -4,
        stripOpacity: 1,
        thumbnailURL: VALID_PNG,
        mediaURL: "/media/v2.png",
      },
      {
        id: "v3",
        inStack: true,
        stackX: -3,
        stackY: -2,
        stripOpacity: 1,
        thumbnailURL: "/thumb/v3-fresh.jpg",
        mediaURL: "/media/v3-fresh.png",
      },
      {
        id: "v4",
        inStack: true,
        stackX: 0,
        stackY: 0,
        stripOpacity: 0,
        thumbnailURL: "/thumb/v4-new.jpg",
        mediaURL: "/media/v4.png",
      },
    ]);

    await click(view.byTestID("version-collapse-node"));
    await flushMicrotasks(1);
    const stage = view.container.querySelector<HTMLElement>(".version-transition-stage");
    expect(stage?.dataset.transitionDirection).toBe("collapse");
    expect(stage?.querySelectorAll(".border-canvas")).toHaveLength(0);
    const stageCards = Array.from(stage?.querySelectorAll<HTMLElement>(".origin-bottom-right") ?? []);
    expect(stageCards).toHaveLength(4);
    expect(stageCards.map((card) => card.querySelector(".font-mono")?.textContent)).toEqual([
      "V1",
      "V2",
      "V3",
      "V4",
    ]);
    expect(stageCards.map((card) => card.style.zIndex)).toEqual(["1", "2", "3", "4"]);
    const triggerSrcs = Array.from(
      view.byTestID("version-trigger-node").querySelectorAll<HTMLImageElement>(":scope > span.version-stack-card img"),
    ).map((img) => img.getAttribute("src"));
    expect(triggerSrcs).toEqual([VALID_PNG, "/thumb/v3-fresh.jpg", "/thumb/v4-new.jpg"]);
    expect(
      stageCards.slice(1).map((card) => card.querySelector("img")?.getAttribute("src")),
    ).toEqual(triggerSrcs);

    // 旧刷新返回后不应写入过期状态或触发额外请求
    await act(async () => refreshDeferred.resolve(v1234));
    await flushMicrotasks(2);
    expect(callCount).toBe(2);

    // 再次直接点击展开（未悬停）：过期缓存已清理，清除残留收起过渡并可见展示加载占位而非 3 版摘要或旧列表
    await click(view.byTestID("version-trigger-node"));
    await flushMicrotasks(1);
    expect(callCount).toBe(3);
    expect(view.container.querySelector(".version-transition-stage")).toBeNull();
    const reopenedStrip = view.byTestID("version-strip-node");
    expect(reopenedStrip.classList.contains("opacity-0")).toBe(false);
    expect(reopenedStrip.dataset.transitioning).toBeUndefined();
    const loadingPlaceholder = view.byTestID("version-loading-node");
    expect(reopenedStrip.contains(loadingPlaceholder)).toBe(true);
    expect(loadingPlaceholder.classList.contains("opacity-0")).toBe(false);
    expect(view.container.querySelectorAll("[data-version-id]")).toHaveLength(0);
    await act(async () => afterReopenDeferred.resolve(v1234));
    await flushMicrotasks(2);
    expect(view.container.querySelectorAll("[data-version-id]")).toHaveLength(4);
  });

  test("confirmDelete drops late pre-delete list response and preserves newer post-delete request", async () => {
    const v1 = makeVersion({ id: "v1", version_number: 1, media: makeMediaPreview({ media_url: VALID_GIF, thumbnail_url: VALID_GIF }) });
    const v2 = makeVersion({ id: "v2", version_number: 2, media: makeMediaPreview({ media_url: VALID_PNG, thumbnail_url: VALID_PNG }) });
    const v3 = makeVersion({ id: "v3", version_number: 3, media: makeMediaPreview({ media_url: VALID_GIF, thumbnail_url: VALID_GIF }) });
    const v4 = makeVersion({ id: "v4", version_number: 4, media: makeMediaPreview({ media_url: VALID_PNG, thumbnail_url: VALID_PNG }) });

    // 场景 A：删除前发起的慢 listNodeVersions 在删除完成后才返回，不应覆写存活列表 [v1, v3]
    const staleList = Promise.withResolvers<NodeVersion[]>();
    let callA = 0;
    listSpy = spyOn(Nodes, "listNodeVersions").mockImplementation(async () => {
      callA += 1;
      return callA === 1 ? [v1, v2, v3] : staleList.promise;
    });
    const ctxA = makeVersionContext(undefined, async () => ({ remaining: [v1, v3], collapsed: false }));
    const renderA = (count: number, previews: NodeVersionPreview[]) => (
      <VersionSelectorContext value={ctxA}>
        <VersionSelector
          nodeID="node"
          kind="image"
          versionCount={count}
          selectedVersionID="v3"
          taskLocked={false}
          versionPreviews={previews}
        />
      </VersionSelectorContext>
    );
    const viewA = await render(renderA(3, [makePreview("v1", 1), makePreview("v2", 2), makePreview("v3", 3)]));
    await click(viewA.byTestID("version-trigger-node"));
    await flushMicrotasks(2);
    // 触发一次删除前的在途刷新
    await viewA.rerender(renderA(3, [makePreview("v1", 1), makePreview("v2", 2), makePreview("v3", 3, { thumbnail_url: "/thumb/fresh.jpg" })]));
    await flushMicrotasks(1);
    expect(callA).toBe(2);

    await click(viewA.byTestID("version-delete-v2"));
    await flushMicrotasks(1);
    await click(viewA.byTestID("version-delete-confirm"));
    await flushMicrotasks(1);
    expect(
      Array.from(viewA.container.querySelectorAll<HTMLElement>("[data-version-id]")).map((el) => el.dataset.versionId),
    ).toEqual(["v1", "v3"]);

    await act(async () => staleList.resolve([v1, v2, v3]));
    await flushMicrotasks(2);
    expect(
      Array.from(viewA.container.querySelectorAll<HTMLElement>("[data-version-id]")).map((el) => el.dataset.versionId),
    ).toEqual(["v1", "v3"]);
    await viewA.unmount();

    // 场景 B：删除等待期间已有更新的 listNodeVersions 启动并完成，confirmDelete 不得用旧 remaining 覆写
    const deleteDeferred = Promise.withResolvers<{ remaining: NodeVersion[]; collapsed: boolean }>();
    const newerList = Promise.withResolvers<NodeVersion[]>();
    let callB = 0;
    listSpy.mockRestore();
    listSpy = spyOn(Nodes, "listNodeVersions").mockImplementation(async () => {
      callB += 1;
      return callB === 1 ? [v1, v2, v3] : newerList.promise;
    });
    const ctxB = makeVersionContext(undefined, () => deleteDeferred.promise);
    const renderB = (count: number, previews: NodeVersionPreview[]) => (
      <VersionSelectorContext value={ctxB}>
        <VersionSelector
          nodeID="node"
          kind="image"
          versionCount={count}
          selectedVersionID="v3"
          taskLocked={false}
          versionPreviews={previews}
        />
      </VersionSelectorContext>
    );
    const viewB = await render(renderB(3, [makePreview("v1", 1), makePreview("v2", 2), makePreview("v3", 3)]));
    await click(viewB.byTestID("version-trigger-node"));
    await flushMicrotasks(2);
    await click(viewB.byTestID("version-delete-v2"));
    await flushMicrotasks(1);
    await click(viewB.byTestID("version-delete-confirm"));
    await flushMicrotasks(1);

    await viewB.rerender(renderB(3, [makePreview("v1", 1), makePreview("v3", 3), makePreview("v4", 4)]));
    await flushMicrotasks(1);
    expect(callB).toBe(2);
    await act(async () => deleteDeferred.resolve({ remaining: [v1, v3], collapsed: false }));
    await flushMicrotasks(1);
    await act(async () => newerList.resolve([v1, v3, v4]));
    await flushMicrotasks(2);
    expect(
      Array.from(viewB.container.querySelectorAll<HTMLElement>("[data-version-id]")).map((el) => el.dataset.versionId),
    ).toEqual(["v1", "v3", "v4"]);
  });
});
