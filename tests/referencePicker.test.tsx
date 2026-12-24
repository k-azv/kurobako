import { describe, expect, mock, test } from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import {
  bridgeResourceChangesToQueries,
  createAppQueryClient,
  queryKeys,
} from "@/api/queries";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { ReferencePicker, ReferencePickerPanel } from "@/features/configuration/ReferencePickerPanel";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import type { AssetItem, CanvasNode, ConfigReferenceAdmission } from "@/mygo";
import { click, render, setInput, waitFor } from "./helpers/dom";
import {
  makeAsset,
  makeCanvasNode,
  makeConfig,
  makeEvaluatedConfig,
  makeInputMode,
  makeMediaPreview,
  makeModelSummary,
  makeNode,
} from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const pv = (name: string) =>
  makeMediaPreview({ name, media_url: `/assets/${name}`, has_metadata: false });
const pn = (id: string, type: string, current_asset_id: string, name: string, mediaName = "") =>
  makeCanvasNode({
    node: { id, type, name, current_asset_id, ...(mediaName ? { media: pv(mediaName) } : {}) },
  });
const pa = (id: string, name: string): AssetItem => ({
  id,
  scope: "project",
  project_id: "project",
  folder_id: "",
  kind: "image",
  name,
  media: pv(name),
  created_at: 0,
  updated_at: 0,
});
const kindAdm = (overrides: object = {}) => ({
  accepted: true,
  used: 0,
  has_limit: false,
  limit: 0,
  role_available: true,
  default_role: "reference",
  ...overrides,
});
const fullAdm = (
  overrides: Partial<Record<"image" | "video" | "audio" | "text", object>> = {},
  extra: Partial<Pick<ConfigReferenceAdmission, "media_used" | "has_media_limit" | "media_limit">> = {},
): ConfigReferenceAdmission => ({
  ready: true,
  ...extra,
  kinds: {
    image: kindAdm(overrides.image),
    video: kindAdm(overrides.video),
    audio: kindAdm(overrides.audio),
    text: kindAdm(overrides.text),
  },
});

function installMygo(
  call: (method: string, ...args: unknown[]) => Promise<unknown>,
  onResource?: (listener: (change: { resource: string }) => void) => void,
) {
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.mygo;
  globals.mygo = {
    call,
    on: (name: string, listener: (change: { resource: string }) => void) => (
      name === "resourceChanged" && onResource?.(listener),
      () => {}
    ),
  };
  registerCleanup(() => {
    if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previous;
  });
}

async function mountPicker({
  nodes = [],
  projectAssets = [],
  libraryItems = [],
  admission = fullAdm(),
  currentNodeID = "current-node",
  referencedNodeIDs = [],
  callOverride,
}: {
  nodes?: CanvasNode[];
  projectAssets?: AssetItem[];
  libraryItems?: AssetItem[];
  admission?: ConfigReferenceAdmission;
  currentNodeID?: string;
  referencedNodeIDs?: string[];
  callOverride?: (method: string, ...args: unknown[]) => Promise<unknown>;
} = {}) {
  let canvasNodes = [...nodes];
  let resourceListener: ((change: { resource: string }) => void) | undefined;
  const defaultCall = async (method: string, ...args: unknown[]) => {
    if (method === "Projects.GetCanvas") return { nodes: canvasNodes };
    if (method === "Nodes.GetNode") {
      const id = String(args[0] ?? "");
      return canvasNodes.find((entry) => entry.node.id === id)?.node ?? null;
    }
    if (method === "Assets.ListProjectAssets") return projectAssets;
    if (method === "Library.ListMediaItems") return libraryItems;
    if (method === "MediaFiles.ChooseMedia") return "";
    throw new Error(`unexpected call ${method}`);
  };
  installMygo(callOverride ?? defaultCall, (listener) => (resourceListener = listener));
  const onChoose = mock(async () => {});
  const onChooseCanvasNode = mock(async () => {});
  const noop = async () => {};
  const view = await render(
    <ReferencePickerPanel
      open
      projectID="project"
      currentNodeID={currentNodeID}
      referencedNodeIDs={referencedNodeIDs}
      referenceAdmission={admission}
      reservedKinds={{}}
      onOpenChange={mock(() => {})}
      onChoose={onChoose}
      onChooseCanvasNode={onChooseCanvasNode}
      onChooseLibraryItem={noop}
      onChoosePath={noop}
      title={<h2>添加参考素材</h2>}
      description={<p>从画布节点建立节点引用，或从素材集合添加独立素材</p>}
    />,
  );
  return {
    ...view,
    onChoose,
    onChooseCanvasNode,
    waitID: (id: string, msg: string) => waitFor(() => Boolean(view.queryTestID(id)), msg),
    expectPair: (presentID: string, absentID: string) => {
      expect(view.queryTestID(presentID)).not.toBeNull();
      expect(view.queryTestID(absentID)).toBeNull();
    },
    search: async (value: string) => {
      await setInput(view.byTestID<HTMLInputElement>("reference-search-input"), value);
      await waitFor(() => true, { intervalMs: 10 });
    },
    clickTab: (tab: string) => click(view.byTestID(`reference-tab-${tab}`)),
    updateNodes: (next: CanvasNode[]) => {
      canvasNodes = next;
    },
    emitChange: (resource: string) => resourceListener?.({ resource }),
  };
}

describe("reference picker", () => {
  test("keeps shared assets distinct and disables incompatible candidates", async () => {
    const picker = await mountPicker({
      nodes: [
        pn("node-a", "image", "shared", "画布一", "底图.png"),
        pn("node-b", "image", "shared", "画布二", "底图.png"),
        pn("node-video", "video", "video-asset", "视频节点", "片段.mp4"),
      ],
      admission: fullAdm({
        image: { used: 1, has_limit: true, limit: 2, default_role: "last_frame" },
        video: { accepted: false, role_available: false },
      }),
    });
    await picker.waitID("reference-asset-shared", "canvas choices");

    expect(document.querySelectorAll("[data-node-id]")).toHaveLength(3);
    expect(document.querySelectorAll('[data-node-id][data-asset-id="shared"]')).toHaveLength(2);

    const incompatible = picker.byTestID("reference-asset-video-asset");
    expect(incompatible.getAttribute("aria-disabled")).toBe("true");
    expect(incompatible.textContent).toContain("当前输入模式不接受该媒体类型");

    await click(document.querySelector<HTMLElement>('[data-node-id="node-b"]')!);
    expect(picker.onChooseCanvasNode).toHaveBeenCalledWith("node-b");
    expect(picker.onChoose).not.toHaveBeenCalled();
  });

  test("lists non-empty text nodes, marks referenced nodes, and keeps text clickable when media quota is full", async () => {
    const picker = await mountPicker({
      currentNodeID: "target-node",
      referencedNodeIDs: ["node-linked"],
      nodes: [
        pn("target-node", "image", "self-asset", "当前节点", "self.png"),
        pn("node-linked", "image", "linked-asset", "已连线图", "linked.png"),
        pn("node-media-full", "image", "full-asset", "待选图", "full.png"),
        makeCanvasNode({
          node: {
            id: "node-text-ok",
            type: "text",
            name: "剧情脚本",
            current_asset_id: "text-asset-1",
            text_body: "雨夜镜头分镜说明",
          },
        }),
        makeCanvasNode({
          node: {
            id: "node-text-empty",
            type: "text",
            name: "空脚本",
            current_asset_id: "",
            text_body: "   ",
          },
        }),
      ],
      admission: fullAdm(
        {
          image: { used: 2, has_limit: true, limit: 2, role_available: false },
          video: { accepted: false, role_available: false },
          audio: { accepted: false, role_available: false },
          text: { accepted: true, has_limit: false, limit: 0, role_available: true, default_role: "reference" },
        },
      ),
    });
    await picker.waitID("reference-asset-linked-asset", "canvas choices loaded");

    // Excludes currentNodeID and empty text node
    expect(document.querySelector('[data-node-id="target-node"]')).toBeNull();
    expect(document.querySelector('[data-node-id="node-text-empty"]')).toBeNull();

    // Already referenced node shows 已引用 and aria-disabled="true"
    const linkedCard = document.querySelector<HTMLElement>('[data-node-id="node-linked"]')!;
    expect(linkedCard.getAttribute("aria-disabled")).toBe("true");
    expect(linkedCard.textContent).toContain("已引用");
    await click(linkedCard);
    expect(picker.onChooseCanvasNode).not.toHaveBeenCalled();

    // Quota-full media card stays focusable with block reason
    const fullCard = document.querySelector<HTMLElement>('[data-node-id="node-media-full"]')!;
    expect(fullCard.getAttribute("aria-disabled")).toBe("true");
    expect(fullCard.textContent).toContain("该输入模式最多支持 2 个图片参考");
    fullCard.focus();
    expect(document.activeElement).toBe(fullCard);
    await click(fullCard);
    expect(picker.onChooseCanvasNode).not.toHaveBeenCalled();

    // Unreferenced non-empty text node stays clickable even when media quota is 2/2 full
    const textCard = document.querySelector<HTMLElement>('[data-node-id="node-text-ok"]')!;
    expect(textCard.getAttribute("aria-disabled")).toBeNull();
    await click(textCard);
    expect(picker.onChooseCanvasNode).toHaveBeenCalledWith("node-text-ok");
    expect(picker.onChoose).not.toHaveBeenCalled();
  });

  test("blocks audio card at H3 omni 12/12 total media limit while keeping text card clickable", async () => {
    const picker = await mountPicker({
      nodes: [
        pn("node-audio", "audio", "audio-asset-1", "背景音", "bgm.wav"),
        makeCanvasNode({
          node: {
            id: "node-text-omni",
            type: "text",
            name: "镜头词",
            current_asset_id: "text-asset-omni",
            text_body: "赛博朋克雨夜",
          },
        }),
      ],
      admission: fullAdm(
        {
          image: { used: 9, has_limit: true, limit: 9, role_available: true },
          video: { used: 3, has_limit: true, limit: 3, role_available: true },
          audio: { used: 0, has_limit: true, limit: 3, role_available: true },
          text: { used: 0, has_limit: false, limit: 0, role_available: true },
        },
        { media_used: 12, has_media_limit: true, media_limit: 12 },
      ),
    });
    await picker.waitID("reference-asset-audio-asset-1", "omni canvas choices");

    const audioCard = document.querySelector<HTMLElement>('[data-node-id="node-audio"]')!;
    expect(audioCard.getAttribute("aria-disabled")).toBe("true");
    expect(audioCard.textContent).toContain("该输入模式最多支持 12 个参考媒体");
    await click(audioCard);
    expect(picker.onChooseCanvasNode).not.toHaveBeenCalled();

    const textCard = document.querySelector<HTMLElement>('[data-node-id="node-text-omni"]')!;
    expect(textCard.getAttribute("aria-disabled")).toBeNull();
    await click(textCard);
    expect(picker.onChooseCanvasNode).toHaveBeenCalledWith("node-text-omni");
  });

  test("keeps a full candidate focusable and intercepts activation with a readable reason", async () => {
    const picker = await mountPicker({
      nodes: [pn("node-a", "image", "shared", "画布一", "底图.png")],
      admission: fullAdm({ image: { used: 2, has_limit: true, limit: 2, role_available: false } }),
    });
    await picker.waitID("reference-asset-shared", "blocked canvas choice");

    const blocked = picker.byTestID("reference-asset-shared");
    expect(blocked.getAttribute("aria-disabled")).toBe("true");
    expect(blocked.textContent).toContain("该输入模式最多支持 2 个图片参考");
    expect(
      document.getElementById(blocked.getAttribute("aria-describedby")!)?.textContent,
    ).toContain("该输入模式最多支持 2 个图片参考");

    blocked.focus();
    await click(blocked);
    expect(document.activeElement).toBe(blocked);
    expect(picker.onChoose).not.toHaveBeenCalled();
  });

  test("keeps one search term across canvas, project and library tabs", async () => {
    const picker = await mountPicker({
      nodes: [
        pn("node-rain", "image", "rain", "雨夜街道", "rain.png"),
        pn("node-platform", "image", "platform", "站台", "platform.png"),
      ],
      projectAssets: [pa("project-rain", "雨夜素材"), pa("project-platform", "站台素材")],
      libraryItems: [pa("library-rain", "雨夜资源库"), pa("library-platform", "站台资源库")],
    });
    await picker.waitID("reference-asset-rain", "canvas search choices");
    await picker.search("雨夜");
    picker.expectPair("reference-asset-rain", "reference-asset-platform");

    await picker.clickTab("project");
    await picker.waitID("reference-asset-project-rain", "project search choice");
    expect(picker.byTestID<HTMLInputElement>("reference-search-input").value).toBe("雨夜");
    expect(picker.queryTestID("reference-asset-project-platform")).toBeNull();

    await picker.clickTab("library");
    await picker.waitID("reference-library-item-library-rain", "library search choice");
    expect(picker.byTestID<HTMLInputElement>("reference-search-input").value).toBe("雨夜");
    expect(picker.queryTestID("reference-library-item-library-platform")).toBeNull();

    await click(picker.byTestID("reference-search-clear"));
    expect(picker.queryTestID("reference-library-item-library-rain")).not.toBeNull();
    expect(picker.queryTestID("reference-library-item-library-platform")).not.toBeNull();
  });

  test("separates no matches from no candidates and removes local upload when full", async () => {
    const picker = await mountPicker({
      nodes: [pn("node-rain", "image", "rain", "雨夜街道", "rain.png")],
      admission: fullAdm({ image: { has_limit: true, limit: 10 } }),
    });
    await picker.waitID("reference-asset-rain", "filterable canvas choice");
    await picker.search("不存在");

    const empty = picker.byTestID("reference-filter-empty");
    expect(empty.textContent).toContain("没有匹配的参考素材");
    expect(empty.textContent).toContain("清空筛选");
    expect(empty.textContent).toContain("切换本地上传");
    expect(picker.byTestID<HTMLButtonElement>("reference-filter-local").disabled).toBe(false);

    await click(picker.byTestID("reference-filter-clear"));
    expect(picker.queryTestID("reference-asset-rain")).not.toBeNull();

    await picker.search("不存在");
    await click(picker.byTestID("reference-filter-local"));
    expect(picker.byTestID("reference-tab-local").getAttribute("aria-selected")).toBe("true");
    expect(picker.queryTestID("reference-local-upload")).not.toBeNull();
    await picker.unmount();

    const fullPicker = await mountPicker({
      admission: fullAdm({
        image: { used: 1, has_limit: true, limit: 1, role_available: false },
        video: { accepted: false, role_available: false },
        audio: { accepted: false, role_available: false },
      }),
    });
    await fullPicker.clickTab("local");
    expect(fullPicker.queryTestID("reference-local-upload")).toBeNull();
    expect(document.body.textContent).toContain("当前输入模式的参考配额已满");
  });

  test("re-reads canvas choices after a node rename and rejects stale fetch after invalidation", async () => {
    const picker = await mountPicker({
      nodes: [
        pn("node-rain", "image", "rain", "雨夜街道", "rain.png"),
        pn("node-platform", "image", "platform", "站台", "platform.png"),
      ],
    });
    await picker.waitID("reference-asset-rain", "initial canvas choices");
    await picker.search("雨夜");
    picker.expectPair("reference-asset-rain", "reference-asset-platform");

    picker.updateNodes([
      pn("node-rain", "image", "rain", "黎明街道", "rain.png"),
      pn("node-platform", "image", "platform", "站台", "platform.png"),
    ]);
    await act(async () => picker.emitChange("node"));
    await picker.waitID("reference-filter-empty", "renamed node no longer matches");

    await picker.search("黎明");
    picker.expectPair("reference-asset-rain", "reference-asset-platform");
    await picker.unmount();

    let resolveFirst!: (value: { nodes: CanvasNode[] }) => void;
    let fetchCount = 0;
    const stale = await mountPicker({
      callOverride: async (method) => {
        if (method !== "Projects.GetCanvas") return [];
        fetchCount += 1;
        if (fetchCount === 1)
          return await new Promise<{ nodes: CanvasNode[] }>((resolve) => (resolveFirst = resolve));
        return { nodes: [pn("node-fresh", "image", "fresh-asset", "最新节点", "fresh.png")] };
      },
    });
    expect(fetchCount).toBe(1);
    // 在首次请求尚未返回时触发 node 失效，随后旧请求在防抖窗口内返回，不得污染缓存
    await act(async () => stale.emitChange("node"));
    await act(async () =>
      resolveFirst({ nodes: [pn("node-stale", "image", "stale-asset", "陈旧节点", "stale.png")] }),
    );
    await stale.waitID("reference-asset-fresh-asset", "fresh canvas choices");
    expect(fetchCount).toBe(2);
    expect(stale.queryTestID("reference-asset-stale-asset")).toBeNull();
  });

  test("shares TanStack Query cache for project assets and media items and invalidates on resource events", async () => {
    const queryClient = createAppQueryClient();
    const calls: string[] = [];
    let resourceListener: ((change: { resource: string; kind: string }) => void) | undefined;
    let projectAssets = [makeAsset({ id: "cached-proj", kind: "image", name: "缓存项目图.png" })];
    let libraryItems = [pa("cached-lib", "缓存资源库图.png")];

    installMygo(
      async (method) => {
        calls.push(method);
        if (method === "Projects.GetCanvas") return { nodes: [] };
        if (method === "Assets.ListProjectAssets") return projectAssets;
        if (method === "Library.ListMediaItems") return libraryItems;
        throw new Error(`unexpected call ${method}`);
      },
      (listener) => (resourceListener = listener),
    );
    const unsubscribeBridge = bridgeResourceChangesToQueries(queryClient);
    registerCleanup(() => {
      unsubscribeBridge();
      queryClient.clear();
    });

    queryClient.setQueryData(queryKeys.library.projectAssets("project"), projectAssets);
    queryClient.setQueryData(queryKeys.library.mediaItems("project"), libraryItems);

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <ReferencePickerPanel
          open
          projectID="project"
          referenceAdmission={fullAdm()}
          reservedKinds={{}}
          onOpenChange={() => {}}
          onChoose={async () => {}}
          onChooseLibraryItem={async () => {}}
          onChoosePath={async () => {}}
          title={<h2>添加参考素材</h2>}
          description={<p>选择参考</p>}
        />
      </QueryClientProvider>,
    );

    await click(view.byTestID("reference-tab-project"));
    await waitFor(() => Boolean(view.queryTestID("reference-asset-cached-proj")), "shared project cache");
    await click(view.byTestID("reference-tab-library"));
    await waitFor(
      () => Boolean(view.queryTestID("reference-library-item-cached-lib")),
      "shared library cache",
    );

    // 预置共享缓存后无需等待初始拉取即可直接命中；随后资源事件通过全局桥接自动失效刷新
    projectAssets = [makeAsset({ id: "fresh-proj", kind: "image", name: "新项目图.png" })];
    libraryItems = [pa("fresh-lib", "新资源库图.png")];
    await act(async () => resourceListener?.({ resource: "library", kind: "updated" }));
    await waitFor(
      () => Boolean(view.queryTestID("reference-library-item-fresh-lib")),
      "library invalidated",
    );

    await click(view.byTestID("reference-tab-project"));
    await act(async () => resourceListener?.({ resource: "asset", kind: "updated" }));
    await waitFor(
      () => Boolean(view.queryTestID("reference-asset-fresh-proj")),
      "project assets invalidated",
    );
    expect(calls).toContain("Assets.ListProjectAssets");
    expect(calls).toContain("Library.ListMediaItems");
  });

  test("prefetches every source on open so tab switches issue no IPC", async () => {
    const nodes = [pn("node-rain", "image", "rain", "雨夜街道", "rain.png")];
    const projectAssets = [pa("project-rain", "项目雨夜素材")];
    const libraryItems = [pa("library-rain", "资源库雨夜素材")];
    const calls: string[] = [];
    const picker = await mountPicker({
      nodes,
      projectAssets,
      libraryItems,
      callOverride: async (method) => {
        calls.push(method);
        if (method === "Projects.GetCanvas") return { nodes };
        if (method === "Assets.ListProjectAssets") return projectAssets;
        if (method === "Library.ListMediaItems") return libraryItems;
        throw new Error(`unexpected call ${method}`);
      },
    });
    await waitFor(
      () =>
        calls.includes("Projects.GetCanvas") &&
        calls.includes("Assets.ListProjectAssets") &&
        calls.includes("Library.ListMediaItems"),
      "all reference sources prefetched",
    );
    await picker.waitID("reference-asset-rain", "prefetched canvas choices");
    const callCount = calls.length;

    await picker.clickTab("project");
    expect(picker.queryTestID("reference-asset-project-rain")).not.toBeNull();
    await picker.clickTab("library");
    expect(picker.queryTestID("reference-library-item-library-rain")).not.toBeNull();
    await picker.clickTab("canvas");
    expect(picker.queryTestID("reference-asset-rain")).not.toBeNull();
    expect(calls.length).toBe(callCount);
  });

  test("restores focus to the dock when the add trigger is disabled", async () => {
    const fallback = document.body.appendChild(document.createElement("div"));
    fallback.tabIndex = -1;
    fallback.dataset.testid = "dock-focus-fallback";
    const trigger = document.body.appendChild(document.createElement("button"));
    trigger.dataset.testid = "reference-slot-add";
    trigger.disabled = true;
    registerCleanup(() => {
      fallback.remove();
      trigger.remove();
    });
    installMygo(async (method) => {
      if (method === "Projects.GetCanvas") return { nodes: [] };
      if (method === "Assets.ListProjectAssets") return [];
      if (method === "Library.ListMediaItems") return [];
      throw new Error(`unexpected call ${method}`);
    });
    const resolveCloseFocus = () => {
      const add = document.querySelector<HTMLButtonElement>('[data-testid="reference-slot-add"]');
      return !add || add.disabled ? fallback : true;
    };
    function Harness(): React.JSX.Element {
      const [open, setOpen] = useState(true);
      return (
        <ReferencePicker
          open={open}
          projectID="project"
          referenceAdmission={fullAdm()}
          reservedKinds={{}}
          resolveCloseFocus={resolveCloseFocus}
          onOpenChange={setOpen}
          onChoose={async () => {}}
          onChooseLibraryItem={async () => {}}
          onChoosePath={async () => {}}
        />
      );
    }

    const view = await render(<Harness />);
    await waitFor(
      () => Boolean(document.querySelector("[data-testid=reference-picker-dialog]")),
      "reference picker opened",
    );
    await click(document.querySelector<HTMLButtonElement>('[aria-label="关闭参考素材窗口"]')!);
    await waitFor(
      () => !document.querySelector("[data-testid=reference-picker-dialog]"),
      "reference picker closed",
    );
    await waitFor(() => document.activeElement === fallback, "focus returned to dock");
    await view.unmount();
  });

  test("falls back to a video placeholder when the poster thumbnail fails", async () => {
    const media = makeMediaPreview({
      name: "片段.mp4",
      media_url: "/media/clip.mp4",
      thumbnail_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z8xQAAAAASUVORK5CYII=",
    });
    const view = await render(<MediaAssetVisual kind="video" media={media} name="片段.mp4" />);
    const poster = view.container.querySelector("img");
    expect(poster?.getAttribute("src")).toBe(media.thumbnail_url);
    await act(async () => {
      poster!.dispatchEvent(new Event("error", { bubbles: true }));
    });
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector("video")).toBeNull();
    expect(view.container.querySelector(".media-asset-icon")).not.toBeNull();
    await view.unmount();
  });

  test("picks ChooseImage for image-only admission and ChooseMedia for multi-kind admission", async () => {
    const dialogCalls: string[] = [];
    let resolveDialog!: (path: string) => void;
    const importedPaths: string[] = [];

    installMygo(async (method) => {
      if (method === "Projects.GetCanvas") return { nodes: [] };
      if (method === "Assets.ListProjectAssets") return [];
      if (method === "Library.ListMediaItems") return [];
      if (method === "MediaFiles.ChooseImage" || method === "MediaFiles.ChooseMedia") {
        dialogCalls.push(method);
        return await new Promise<string>((resolve) => {
          resolveDialog = resolve;
        });
      }
      throw new Error(`unexpected call ${method}`);
    });

    const onOpenChange = mock(() => {});
    const view = await render(
      <ReferencePickerPanel
        open
        projectID="project"
        referenceAdmission={fullAdm({
          image: { accepted: true, role_available: true },
          video: { accepted: false, role_available: false },
          audio: { accepted: false, role_available: false },
        })}
        reservedKinds={{}}
        onOpenChange={onOpenChange}
        onChoose={async () => {}}
        onChooseLibraryItem={async () => {}}
        onChoosePath={async (path) => {
          importedPaths.push(path);
        }}
        title={<h2>添加参考素材</h2>}
        description={<p>选择用于当前输入模式的媒体参考</p>}
      />,
    );

    await click(view.byTestID("reference-tab-local"));
    const uploadButton = view.byTestID<HTMLButtonElement>("reference-local-upload");
    await click(uploadButton);

    expect(dialogCalls).toEqual(["MediaFiles.ChooseImage"]);
    expect(uploadButton.disabled).toBe(true);
    expect(uploadButton.querySelector(".spin")).not.toBeNull();

    await act(async () => resolveDialog("/tmp/ref.png"));
    await waitFor(() => onOpenChange.mock.calls.length === 1, "dialog closed after import");
    expect(importedPaths).toEqual(["/tmp/ref.png"]);
    await view.unmount();

    const multiView = await render(
      <ReferencePickerPanel
        open
        projectID="project"
        referenceAdmission={fullAdm()}
        reservedKinds={{}}
        onOpenChange={() => {}}
        onChoose={async () => {}}
        onChooseLibraryItem={async () => {}}
        onChoosePath={async () => {}}
        title={<h2>添加参考素材</h2>}
        description={<p>选择用于当前输入模式的媒体参考</p>}
      />,
    );
    await click(multiView.byTestID("reference-tab-local"));
    await click(multiView.byTestID("reference-local-upload"));
    expect(dialogCalls).toEqual(["MediaFiles.ChooseImage", "MediaFiles.ChooseMedia"]);
    await act(async () => resolveDialog(""));
  });

  test("keeps + enabled at 2/2 full media quota and links canvas text node via AddPickerNodeReference without extra GetNodeConfig", async () => {
    const pickerCalls: Array<[string, string]> = [];
    let getNodeConfigCallsAfterPicker = 0;
    const pickerModes = [
      makeInputMode({
        id: "first-last-frame",
        roles: { first_frame: ["image"], last_frame: ["image"], reference: ["text"] },
        limits: { image: 2 },
      }),
    ];
    const config = makeConfig({
      revision: 3,
      input_mode: "first-last-frame",
      evaluated: makeEvaluatedConfig({
        provider_name: "MiniMax",
        model_display_name: "MiniMax-H3",
        active_mode: "first-last-frame",
        modes: pickerModes,
      }),
      reference_admission: fullAdm({
        image: { used: 2, has_limit: true, limit: 2, role_available: false },
        video: { accepted: false, role_available: false },
        audio: { accepted: false, role_available: false },
        text: { accepted: true, has_limit: false, limit: 0, role_available: true, default_role: "reference" },
      }),
      references: [
        {
          id: "slot-img-1",
          kind: "independent_asset",
          source_node_id: "",
          asset_id: "img-1",
          role: "first_frame",
        },
        {
          id: "slot-img-2",
          kind: "independent_asset",
          source_node_id: "",
          asset_id: "img-2",
          role: "last_frame",
        },
      ],
    });
    const textSource = makeNode({
      id: "src-text-1",
      type: "text",
      name: "分镜脚本",
      current_asset_id: "text-asset-1",
      text_body: "雨夜航拍镜头",
    });
    const updatedConfig = {
      ...config,
      revision: 4,
      expected_revision: 4,
      references: [
        ...config.references,
        {
          id: "slot-text-1",
          kind: "node_reference" as const,
          source_node_id: "src-text-1",
          asset_id: "text-asset-1",
          role: "reference",
        },
      ],
    };
    const modelSummary = makeModelSummary({
      provider_id: "provider-1",
      provider_name: "MiniMax",
      model_id: "MiniMax-H3",
      display_name: "MiniMax-H3",
      node_kind: "video",
    });
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") {
          return String(args[0]) === "src-text-1"
            ? textSource
            : makeNode({ id: "node-full", type: "video", name: "视频节点" });
        }
        if (method === "Nodes.GetNodeConfig") {
          if (pickerCalls.length > 0) getNodeConfigCallsAfterPicker += 1;
          return pickerCalls.length > 0 ? updatedConfig : config;
        }
        if (method === "Generation.ListModels") return [modelSummary];
        if (method === "Projects.GetCanvas") {
          return {
            nodes: [
              makeCanvasNode({ node: { id: "node-full", type: "video", name: "视频节点" } }),
              makeCanvasNode({ node: textSource }),
            ],
          };
        }
        if (method === "Assets.ListProjectAssets") return [];
        if (method === "Library.ListMediaItems") return [];
        if (method === "Nodes.AddPickerNodeReference") {
          pickerCalls.push([String(args[0]), String(args[1])]);
          return { config: updatedConfig, slot_id: "slot-text-1" };
        }
        throw new Error(`unexpected call ${method}`);
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const view = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="node-full"
          projectID="project"
          anchor={{
            nodeID: "node-full",
            type: "video",
            x: 100,
            y: 100,
            width: 240,
            height: 160,
            right: 340,
            bottom: 260,
            centerX: 220,
            centerY: 180,
          }}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>,
    );

    const addBtn = view.byTestID<HTMLButtonElement>("reference-slot-add");
    await waitFor(() => Boolean(view.queryTestID("reference-slot-2")), "slots loaded");
    expect(addBtn.disabled).toBe(false);

    await click(addBtn);
    await waitFor(
      () => Boolean(document.querySelector('[data-node-id="src-text-1"]')),
      "canvas text node listed",
    );
    await click(document.querySelector<HTMLElement>('[data-node-id="src-text-1"]')!);
    await waitFor(() => pickerCalls.length === 1, "AddPickerNodeReference invoked");
    expect(pickerCalls).toEqual([["src-text-1", "node-full"]]);
    await waitFor(
      () => Boolean(document.querySelector('[data-slot-id="slot-text-1"]')),
      "returned config rendered text reference chip directly",
    );
    expect(getNodeConfigCallsAfterPicker).toBe(0);
  });
});
