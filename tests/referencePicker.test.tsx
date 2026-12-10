import { describe, expect, mock, test } from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import {
  bridgeResourceChangesToQueries,
  createAppQueryClient,
  queryKeys,
} from "@/api/queries";
import { ReferencePickerPanel } from "@/features/configuration/ReferencePickerPanel";
import type { ReferenceRoleSlot } from "@/features/configuration/draftFormHelpers";
import type { AssetItem, CanvasNode, DraftReferenceAdmission } from "@/mygo";
import { click, render, setInput, waitFor } from "./helpers/dom";
import { makeAsset, makeCanvasNode, makeMediaPreview } from "./helpers/factories";
import { registerCleanup } from "./setup";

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
  overrides: Partial<Record<"image" | "video" | "audio", object>> = {},
): DraftReferenceAdmission => ({
  ready: true,
  kinds: {
    image: kindAdm(overrides.image),
    video: kindAdm(overrides.video),
    audio: kindAdm(overrides.audio),
  },
});
const roleSlot = (
  role: string,
  label: string,
  filled: number,
  remaining: number,
): ReferenceRoleSlot => ({
  role,
  label,
  minimum: 1,
  maximum: 1,
  filled,
  pending: 0,
  remaining,
});

function installMygo(
  call: (method: string) => Promise<unknown>,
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
  roleSlots = [],
  callOverride,
}: {
  nodes?: CanvasNode[];
  projectAssets?: AssetItem[];
  libraryItems?: AssetItem[];
  admission?: DraftReferenceAdmission;
  roleSlots?: ReferenceRoleSlot[];
  callOverride?: (method: string) => Promise<unknown>;
} = {}) {
  let canvasNodes = [...nodes];
  let resourceListener: ((change: { resource: string }) => void) | undefined;
  const defaultCall = async (method: string) => {
    if (method === "Projects.GetCanvas") return { nodes: canvasNodes };
    if (method === "Assets.ListProjectAssets") return projectAssets;
    if (method === "Library.ListMediaItems") return libraryItems;
    if (method === "MediaFiles.ChooseMedia") return "";
    throw new Error(`unexpected call ${method}`);
  };
  installMygo(callOverride ?? defaultCall, (listener) => (resourceListener = listener));
  const onChoose = mock(async () => {});
  const noop = async () => {};
  const view = await render(
    <ReferencePickerPanel
      open
      projectID="project"
      targetNodeName="镜头 A"
      modeLabel="首尾帧图生视频"
      referenceAdmission={admission}
      reservedKinds={{}}
      referenceRoleSlots={roleSlots}
      onOpenChange={mock(() => {})}
      onChoose={onChoose}
      onChooseLibraryItem={noop}
      onChoosePath={noop}
      title={<h2>添加参考素材</h2>}
      description={<p>选择用于当前输入模式的媒体参考</p>}
    />,
  );
  return {
    ...view,
    onChoose,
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
  test("shows target, mode, remaining quota and role slots while keeping shared assets distinct", async () => {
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
      roleSlots: [roleSlot("first_frame", "首帧", 1, 0), roleSlot("last_frame", "尾帧", 0, 1)],
    });
    await picker.waitID("reference-asset-shared", "canvas choices");

    const ctx = picker.byTestID("reference-picker-context").textContent;
    expect(ctx).toContain("镜头 A");
    expect(ctx).toContain("首尾帧图生视频");
    expect(picker.byTestID("reference-quota-image").textContent).toContain("剩余 1");
    expect(picker.byTestID("reference-role-summary").textContent).toBe("待补尾帧");
    expect(document.querySelectorAll("[data-node-id]")).toHaveLength(3);
    expect(document.querySelectorAll('[data-node-id][data-asset-id="shared"]')).toHaveLength(2);

    const incompatible = picker.byTestID("reference-asset-video-asset");
    expect(incompatible.getAttribute("aria-disabled")).toBe("true");
    expect(incompatible.textContent).toContain("当前输入模式不接受该媒体类型");

    await click(document.querySelector<HTMLElement>('[data-node-id="node-b"]')!);
    expect(picker.onChoose).toHaveBeenCalledWith({ id: "shared", kind: "image" });
  });

  test("keeps a full candidate focusable and intercepts activation with a readable reason", async () => {
    const picker = await mountPicker({
      nodes: [pn("node-a", "image", "shared", "画布一", "底图.png")],
      admission: fullAdm({ image: { used: 2, has_limit: true, limit: 2, role_available: false } }),
      roleSlots: [roleSlot("first_frame", "首帧", 1, 0), roleSlot("last_frame", "尾帧", 1, 0)],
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
      roleSlots: [roleSlot("first_frame", "首帧", 1, 0)],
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
          targetNodeName="镜头 A"
          modeLabel="参考图"
          referenceAdmission={fullAdm()}
          reservedKinds={{}}
          referenceRoleSlots={[]}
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

  test("picks ChooseImage for image-only admission and ChooseMedia for multi-kind admission", async () => {
    const dialogCalls: string[] = [];
    let resolveDialog!: (path: string) => void;
    const importedPaths: string[] = [];

    installMygo(async (method) => {
      if (method === "Projects.GetCanvas") return { nodes: [] };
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
        targetNodeName="镜头 A"
        modeLabel="首帧图生视频"
        referenceAdmission={fullAdm({
          image: { accepted: true, role_available: true },
          video: { accepted: false, role_available: false },
          audio: { accepted: false, role_available: false },
        })}
        reservedKinds={{}}
        referenceRoleSlots={[]}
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
        targetNodeName="镜头 B"
        modeLabel="全能参考"
        referenceAdmission={fullAdm()}
        reservedKinds={{}}
        referenceRoleSlots={[]}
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
});
