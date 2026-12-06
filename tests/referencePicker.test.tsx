import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type {
  AssetItem,
  CanvasNode,
  DraftReferenceAdmission,
  MediaPreview,
} from "@/mygo";
import type { ReferenceRoleSlot } from "@/features/configuration/referenceAdmission";

let ReferencePickerPanel: typeof import("@/features/configuration/ReferencePickerPanel").ReferencePickerPanel;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ ReferencePickerPanel } = await import(
    "@/features/configuration/ReferencePickerPanel"
  ));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.body.innerHTML = "";
});

function preview(name: string): MediaPreview {
  return {
    duration_ms: 0,
    fps: 0,
    name,
    mime_type: "image/png",
    media_url: `/assets/${name}`,
    size_bytes: 1,
    width: 1,
    height: 1,
    has_metadata: false,
  };
}

function canvasNode(
  nodeID: string,
  type: string,
  assetID: string,
  name: string,
  mediaName = "",
): CanvasNode {
  return {
    node: {
      id: nodeID,
      type,
      name,
      current_asset_id: assetID,
      media: mediaName ? preview(mediaName) : undefined,
    } as CanvasNode["node"],
    x: 0,
    y: 0,
    width: 224,
    height: 126,
    z_index: 0,
  };
}

function asset(id: string, name: string, kind = "image"): AssetItem {
  return {
    id,
    scope: "project",
    project_id: "project",
    folder_id: "",
    kind,
    name,
    media: preview(name),
    created_at: 0,
    updated_at: 0,
  };
}

function admission(
  overrides: Partial<Record<"image" | "video" | "audio", object>> = {},
): DraftReferenceAdmission {
  return {
    ready: true,
    kinds: {
      image: {
        accepted: true,
        used: 0,
        has_limit: false,
        limit: 0,
        role_available: true,
        default_role: "reference",
        ...overrides.image,
      },
      video: {
        accepted: true,
        used: 0,
        has_limit: false,
        limit: 0,
        role_available: true,
        default_role: "reference",
        ...overrides.video,
      },
      audio: {
        accepted: true,
        used: 0,
        has_limit: false,
        limit: 0,
        role_available: true,
        default_role: "reference",
        ...overrides.audio,
      },
    },
  };
}

function slot(
  role: string,
  label: string,
  filled: number,
  pending: number,
  remaining: number,
): ReferenceRoleSlot {
  return {
    role,
    label,
    minimum: 1,
    maximum: 1,
    filled,
    pending,
    remaining,
  };
}

interface MountOptions {
  nodes?: CanvasNode[];
  projectAssets?: AssetItem[];
  libraryItems?: AssetItem[];
  admission?: DraftReferenceAdmission;
  reservedKinds?: Record<string, number>;
  roleSlots?: ReferenceRoleSlot[];
  targetNodeName?: string;
  modeLabel?: string;
}

async function mountPicker({
  nodes = [],
  projectAssets = [],
  libraryItems = [],
  admission: draftAdmission = admission(),
  reservedKinds = {},
  roleSlots = [],
  targetNodeName = "镜头 A",
  modeLabel = "首尾帧图生视频",
}: MountOptions = {}) {
  let canvasNodes = [...nodes];
  let resourceListener: ((change: { resource: string }) => void) | undefined;
  const globals = Object.assign(globalThis, {
    mygo: {
      call: async (method: string) => {
        switch (method) {
          case "Projects.GetCanvas":
            return { nodes: canvasNodes };
          case "Assets.ListProjectAssets":
            return projectAssets;
          case "Library.ListMediaItems":
            return libraryItems;
          case "MediaFiles.ChooseMedia":
            return "";
          default:
            throw new Error(`unexpected call ${method}`);
        }
      },
      on: (name: string, listener: (change: { resource: string }) => void) => {
        if (name === "resourceChanged") resourceListener = listener;
        return () => {};
      },
    },
  });
  const onChoose = mock(async () => {});
  const onOpenChange = mock(() => {});
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  await act(async () =>
    root.render(
      <ReferencePickerPanel
        open
        projectID="project"
        targetNodeName={targetNodeName}
        modeLabel={modeLabel}
        referenceAdmission={draftAdmission}
        reservedKinds={reservedKinds}
        referenceRoleSlots={roleSlots}
        onOpenChange={onOpenChange}
        onChoose={onChoose}
        onChooseLibraryItem={async () => {}}
        onChoosePath={async () => {}}
        title={<h2>添加参考素材</h2>}
        description={<p>选择用于当前输入模式的媒体参考</p>}
      />,
    ),
  );
  await settle();
  return {
    onChoose,
    onOpenChange,
    updateNodes: (next: CanvasNode[]) => {
      canvasNodes = next;
    },
    emitChange: (resource: string) => resourceListener?.({ resource }),
    unmount: async () => {
      try {
        await act(async () => root.unmount());
      } finally {
        container.remove();
        Reflect.deleteProperty(globals, "mygo");
      }
    },
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await settle();
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function setSearch(value: string): Promise<void> {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>(
      '[data-testid="reference-search-input"]',
    );
    if (!input) throw new Error("missing reference search input");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

async function clickTab(value: string): Promise<void> {
  await act(async () => {
    document.querySelector<HTMLElement>(`[data-testid="reference-tab-${value}"]`)?.click();
  });
  await settle();
}

function card(testID: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

describe("reference picker context and admission", () => {
  test("shows the target, mode, remaining quota and role slots while keeping shared assets distinct", async () => {
    const mounted = await mountPicker({
      nodes: [
        canvasNode("node-a", "image", "shared", "画布一", "底图.png"),
        canvasNode("node-b", "image", "shared", "画布二", "底图.png"),
        canvasNode("node-video", "video", "video-asset", "视频节点", "片段.mp4"),
      ],
      admission: admission({
        image: {
          accepted: true,
          used: 1,
          has_limit: true,
          limit: 2,
          role_available: true,
          default_role: "last_frame",
        },
        video: {
          accepted: false,
          used: 0,
          has_limit: false,
          limit: 0,
          role_available: false,
        },
      }),
      roleSlots: [slot("first_frame", "首帧", 1, 0, 0), slot("last_frame", "尾帧", 0, 0, 1)],
    });
    try {
      await waitFor(() => Boolean(card("reference-asset-shared")), "canvas choices");

      const context = document.querySelector('[data-testid="reference-picker-context"]');
      expect(context?.textContent).toContain("镜头 A");
      expect(context?.textContent).toContain("首尾帧图生视频");
      expect(document.querySelector('[data-testid="reference-quota-image"]')?.textContent).toContain(
        "剩余 1",
      );
      expect(
        document.querySelector('[data-testid="reference-role-summary"]')?.textContent,
      ).toBe("待补尾帧");
      expect(document.querySelectorAll("[data-node-id]").length).toBe(3);
      expect(
        document.querySelectorAll('[data-node-id][data-asset-id="shared"]').length,
      ).toBe(2);

      const incompatible = card("reference-asset-video-asset")!;
      expect(incompatible.getAttribute("aria-disabled")).toBe("true");
      expect(incompatible.textContent).toContain("当前输入模式不接受该媒体类型");

      const second = document.querySelector<HTMLElement>('[data-node-id="node-b"]')!;
      await act(async () => second.click());
      expect(mounted.onChoose).toHaveBeenCalledWith({ id: "shared", kind: "image" });
    } finally {
      await mounted.unmount();
    }
  });

  test("keeps a full candidate focusable and intercepts activation with a readable reason", async () => {
    const mounted = await mountPicker({
      nodes: [canvasNode("node-a", "image", "shared", "画布一", "底图.png")],
      admission: admission({
        image: {
          accepted: true,
          used: 2,
          has_limit: true,
          limit: 2,
          role_available: false,
        },
      }),
      roleSlots: [slot("first_frame", "首帧", 1, 0, 0), slot("last_frame", "尾帧", 1, 0, 0)],
    });
    try {
      await waitFor(() => Boolean(card("reference-asset-shared")), "blocked canvas choice");
      const blocked = card("reference-asset-shared")!;
      expect(blocked.getAttribute("aria-disabled")).toBe("true");
      expect(blocked.textContent).toContain("该输入模式最多支持 2 个图片参考");
      const describedBy = blocked.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy!)?.textContent).toContain(
        "该输入模式最多支持 2 个图片参考",
      );

      blocked.focus();
      await act(async () => blocked.click());
      expect(document.activeElement).toBe(blocked);
      expect(mounted.onChoose).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });
});

describe("reference picker search and empty states", () => {
  test("keeps one search term across canvas, project and library tabs", async () => {
    const mounted = await mountPicker({
      nodes: [
        canvasNode("node-rain", "image", "rain", "雨夜街道", "rain.png"),
        canvasNode("node-platform", "image", "platform", "站台", "platform.png"),
      ],
      projectAssets: [asset("project-rain", "雨夜素材"), asset("project-platform", "站台素材")],
      libraryItems: [asset("library-rain", "雨夜资源库"), asset("library-platform", "站台资源库")],
    });
    try {
      await waitFor(() => Boolean(card("reference-asset-rain")), "canvas search choices");
      await setSearch("雨夜");
      expect(card("reference-asset-rain")).not.toBeNull();
      expect(card("reference-asset-platform")).toBeNull();

      await clickTab("project");
      await waitFor(() => Boolean(card("reference-asset-project-rain")), "project search choice");
      expect(
        document.querySelector<HTMLInputElement>('[data-testid="reference-search-input"]')?.value,
      ).toBe("雨夜");
      expect(card("reference-asset-project-platform")).toBeNull();

      await clickTab("library");
      await waitFor(
        () => Boolean(card("reference-library-item-library-rain")),
        "library search choice",
      );
      expect(
        document.querySelector<HTMLInputElement>('[data-testid="reference-search-input"]')?.value,
      ).toBe("雨夜");
      expect(card("reference-library-item-library-platform")).toBeNull();

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="reference-search-clear"]')?.click();
      });
      await settle();
      expect(card("reference-library-item-library-rain")).not.toBeNull();
      expect(card("reference-library-item-library-platform")).not.toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  test("separates no matches from no candidates and exposes clear and upload actions", async () => {
    const mounted = await mountPicker({
      nodes: [canvasNode("node-rain", "image", "rain", "雨夜街道", "rain.png")],
      admission: admission({
        image: {
          accepted: true,
          used: 0,
          has_limit: true,
          limit: 10,
          role_available: true,
          default_role: "reference",
        },
      }),
    });
    try {
      await waitFor(() => Boolean(card("reference-asset-rain")), "filterable canvas choice");
      await setSearch("不存在");
      const empty = document.querySelector('[data-testid="reference-filter-empty"]');
      expect(empty?.textContent).toContain("没有匹配的参考素材");
      expect(empty?.textContent).toContain("清空筛选");
      expect(empty?.textContent).toContain("切换本地上传");
      expect(
        document.querySelector<HTMLButtonElement>('[data-testid="reference-filter-local"]')
          ?.disabled,
      ).toBe(false);

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="reference-filter-clear"]')?.click();
      });
      await settle();
      expect(card("reference-asset-rain")).not.toBeNull();

      await setSearch("不存在");
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="reference-filter-local"]')?.click();
      });
      await settle();
      expect(
        document.querySelector('[data-testid="reference-tab-local"]')?.getAttribute("aria-selected"),
      ).toBe("true");
      expect(document.querySelector(".reference-local-upload")).not.toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

});

describe("reference picker local availability", () => {
  test("removes the local upload entry when no media can still be added", async () => {
    const mounted = await mountPicker({
      admission: admission({
        image: {
          accepted: true,
          used: 1,
          has_limit: true,
          limit: 1,
          role_available: false,
        },
        video: {
          accepted: false,
          used: 0,
          has_limit: false,
          limit: 0,
          role_available: false,
        },
        audio: {
          accepted: false,
          used: 0,
          has_limit: false,
          limit: 0,
          role_available: false,
        },
      }),
      roleSlots: [slot("first_frame", "首帧", 1, 0, 0)],
    });
    try {
      await clickTab("local");
      expect(document.querySelector(".reference-local-upload")).toBeNull();
      expect(document.body.textContent).toContain("当前输入模式的参考配额已满");
    } finally {
      await mounted.unmount();
    }
  });
});

describe("reference picker live rename", () => {
  test("re-reads canvas choices after a node rename and re-applies the search", async () => {
    const mounted = await mountPicker({
      nodes: [
        canvasNode("node-rain", "image", "rain", "雨夜街道", "rain.png"),
        canvasNode("node-platform", "image", "platform", "站台", "platform.png"),
      ],
    });
    try {
      await waitFor(() => Boolean(card("reference-asset-rain")), "initial canvas choices");
      await setSearch("雨夜");
      expect(card("reference-asset-rain")).not.toBeNull();
      expect(card("reference-asset-platform")).toBeNull();

      mounted.updateNodes([
        canvasNode("node-rain", "image", "rain", "黎明街道", "rain.png"),
        canvasNode("node-platform", "image", "platform", "站台", "platform.png"),
      ]);
      await act(async () => mounted.emitChange("node"));
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="reference-filter-empty"]')),
        "renamed node no longer matches",
      );

      await setSearch("黎明");
      expect(card("reference-asset-rain")).not.toBeNull();
      expect(card("reference-asset-platform")).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  test("does not pollute cache when an in-flight fetch resolves after a resourceChanged invalidation", async () => {
    let resolveFirstFetch!: (value: { nodes: CanvasNode[] }) => void;
    let fetchCount = 0;
    let resourceListener: ((change: { resource: string }) => void) | undefined;
    const globals = Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method !== "Projects.GetCanvas") return [];
          fetchCount += 1;
          if (fetchCount === 1) {
            return await new Promise<{ nodes: CanvasNode[] }>((resolve) => {
              resolveFirstFetch = resolve;
            });
          }
          return {
            nodes: [canvasNode("node-fresh", "image", "fresh-asset", "最新节点", "fresh.png")],
          };
        },
        on: (name: string, listener: (change: { resource: string }) => void) => {
          if (name === "resourceChanged") resourceListener = listener;
          return () => {};
        },
      },
    });
    const { createRoot } = await import("react-dom/client");
    const container = document.body.appendChild(document.createElement("div"));
    const root: Root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ReferencePickerPanel
            open
            projectID="project"
            targetNodeName="目标节点"
            modeLabel="图生视频"
            referenceAdmission={admission()}
            reservedKinds={{}}
            referenceRoleSlots={[]}
            onOpenChange={() => {}}
            onChoose={async () => {}}
            onChooseLibraryItem={async () => {}}
            onChoosePath={async () => {}}
            title={<h2>添加参考素材</h2>}
            description={<p>选择用于当前输入模式的媒体参考</p>}
          />,
        ),
      );
      expect(fetchCount).toBe(1);

      // 在首次请求尚未返回时触发 node 失效，随后旧请求在防抖窗口内返回，不得污染缓存
      await act(async () => resourceListener?.({ resource: "node" }));
      await act(async () => {
        resolveFirstFetch({
          nodes: [canvasNode("node-stale", "image", "stale-asset", "陈旧节点", "stale.png")],
        });
      });

      await waitFor(() => Boolean(card("reference-asset-fresh-asset")), "fresh canvas choices");
      expect(fetchCount).toBe(2);
      expect(card("reference-asset-stale-asset")).toBeNull();
    } finally {
      try {
        await act(async () => root.unmount());
      } finally {
        container.remove();
        Reflect.deleteProperty(globals, "mygo");
      }
    }
  });
});
