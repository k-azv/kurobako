import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { LibraryModal } from "@/features/library/LibraryModal";
import {
  compareFoldersByName,
  excerpt,
  folderBreadcrumbPath,
  formatAssetItemMetric,
} from "@/features/library/libraryTypes";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type {
  Asset,
  AssetItem,
  Folder,
  LibrarySnapshot,
  SavedPrompt,
} from "@/mygo";
import {
  click,
  flushMicrotasks,
  pressKey,
  render,
  setInput,
  type RenderedView,
} from "./helpers/dom";
import { makeAsset, makeMediaPreview } from "./helpers/factories";
import { registerCleanup } from "./setup";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const meta = { scope: "project", created_at: 0, updated_at: 0 } as const;

const folders: Folder[] = [
  { ...meta, id: "folder-1", name: "Characters" },
  { ...meta, id: "folder-2", name: "Scenes", parent_id: "folder-1" },
];

const assetItems: AssetItem[] = [
  { ...meta, id: "asset-text", folder_id: "", kind: "text", name: "Opening", text_body: "" },
  {
    ...meta,
    id: "asset-video",
    folder_id: "folder-1",
    kind: "video",
    name: "Shot 01",
    media: makeMediaPreview({
      width: 1920,
      height: 1080,
      duration_ms: 65000,
      size_bytes: 1024 * 1024 * 1.5,
    }),
  },
];

const savedPrompts: SavedPrompt[] = [
  {
    ...meta,
    id: "prompt-image",
    folder_id: "",
    name: "Cinematic",
    node_kind: "image",
    provider_id: "",
    model_id: "",
    input_mode: "",
    prompt: [],
    params_json: "{}",
    attachments: [],
  },
  {
    ...meta,
    id: "prompt-video",
    folder_id: "",
    name: "Motion",
    node_kind: "video",
    provider_id: "",
    model_id: "",
    input_mode: "",
    prompt: [],
    params_json: "{}",
    attachments: [],
  },
];

const projectAssets: Asset[] = [
  makeAsset({ id: "asset-pending", name: "Pending Clip", kind: "video", status: "pending" }),
  makeAsset({ id: "asset-failed", name: "Broken Frame", kind: "image", status: "failed" }),
  makeAsset({
    id: "asset-ready",
    name: "Voice Take",
    kind: "audio",
    status: "ready",
    duration_ms: 12000,
    size_bytes: 2048,
  }),
];

function installLibraryBackend(snapshot: LibrarySnapshot, assets: Asset[] = projectAssets) {
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  Object.assign(globalThis, {
    mygo: {
      call: async (method: string) => {
        if (method === "Library.ListLibrary") return snapshot;
        if (method === "Assets.ListProjectAssets") return assets;
        throw new Error(`unexpected call ${method}`);
      },
      on: () => () => {},
    },
  });
}

async function renderModal(
  snapshot: LibrarySnapshot = {
    folders,
    asset_items: assetItems,
    prompts: savedPrompts,
  },
  assets: Asset[] = projectAssets,
): Promise<RenderedView> {
  installLibraryBackend(snapshot, assets);
  const view = await render(
    <LibraryModal
      open
      projectID="project"
      selectedNode={{ nodeID: "node-1", type: "image" }}
      nodeProjection={new Map()}
      onFocusNode={() => {}}
      onOpenChange={() => {}}
      onDropAsset={async () => {}}
      onDropLibraryItem={async () => {}}
      onDropPrompt={async () => "applied"}
      onAddLibraryItem={async () => {}}
      onAddProjectAsset={async () => {}}
      onApplyPrompt={async () => "applied"}
      onPreview={() => {}}
      onPreviewLibraryItem={() => {}}
      onSaveAsset={() => {}}
    />,
  );
  await flushMicrotasks(3);
  return view;
}

function menuItemTexts(menu: HTMLElement): string[] {
  return Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(
    (item) => item.textContent?.trim() ?? "",
  );
}

async function closeMenu(view: RenderedView, menuTestID: string): Promise<void> {
  await pressKey(document.activeElement ?? document.body, "Escape");
  await flushMicrotasks();
  expect(view.queryTestID(menuTestID)).toBeNull();
}

describe("library modal, browser, cards, and tree bilingual rendering", () => {
  test("renders English library views, menus, plurals, and switches live to zh-Hans", async () => {
    setLocaleForTest("en");
    const view = await renderModal();
    const modal = view.byTestID("library-modal");

    expect(view.byRole("heading", "Library")).not.toBeNull();
    expect(view.byRole("tablist", "Library scope").textContent).toContain("Project Library");
    expect(view.byTestID("library-tab-project").textContent).toBe("Project Library");
    expect(view.byTestID("library-tab-global").textContent).toBe("Global Library");
    expect(view.byTestID("library-tab-assets").textContent).toBe("Project Assets");
    expect(view.byRole("button", "Close library").getAttribute("title")).toBe("Close library");
    expect(view.byTestID("library-nav-up").getAttribute("aria-label")).toBe("Parent folder");
    expect(modal.querySelector('nav[aria-label="Current path"]')).not.toBeNull();
    expect(modal.querySelector('aside[aria-label="Project library folder tree"]')).not.toBeNull();
    expect(view.byTestID("library-folder-all").textContent).toContain("All Items");
    expect(view.byTestID("library-folder-root").textContent).toContain("Root");
    expect(view.byTestID("library-create-folder").textContent).toBe("New Folder");
    expect(view.byTestID("library-import-media").textContent).toBe("Import Media");
    expect(view.byRole("group", "Library item types").textContent).toContain("All");
    expect(view.byTestID("library-item-filter-all").textContent).toBe("All");
    expect(view.byTestID("library-item-filter-assets").textContent).toBe("Assets");
    expect(view.byTestID("library-item-filter-prompts").textContent).toBe("Prompts");
    expect(view.byTestID("library-subbar").textContent).toContain("3 items");

    const folderCard = view.byTestID("library-folder-card-folder-1");
    expect(folderCard.getAttribute("aria-label")).toBe("Folder Characters");
    expect(folderCard.textContent).toContain("1 item");

    const textCard = view.byTestID("library-item-asset-text");
    expect(textCard.getAttribute("aria-label")).toBe("Library item Opening");
    expect(textCard.textContent).toContain("No content");
    expect(textCard.textContent).toContain("Script snippet");
    expect(view.byTestID("library-item-add-asset-text").getAttribute("aria-label")).toBe(
      "Add Opening to canvas",
    );
    expect(view.byTestID("library-item-add-asset-text").getAttribute("title")).toBe(
      "Add to Canvas",
    );

    const promptCard = view.byTestID("library-prompt-prompt-image");
    expect(promptCard.getAttribute("aria-label")).toBe("Saved prompt Cinematic");
    expect(view.byTestID("library-prompt-apply-prompt-image").textContent).toBe(
      "Apply to Selected",
    );
    expect(view.byTestID("library-prompt-apply-prompt-video").textContent).toBe("New Video Node");

    await click(view.byTestID("library-folder-menu-folder-1"));
    await flushMicrotasks();
    const folderMenu = view.byTestID("library-folder-tree-context-menu-folder-1");
    expect(view.byTestID("library-folder-menu-folder-1").getAttribute("aria-label")).toBe(
      "Folder actions for Characters",
    );
    expect(menuItemTexts(folderMenu)).toEqual([
      "New Subfolder",
      "Rename",
      "Move to...",
      "Delete Empty Folder",
    ]);
    await closeMenu(view, "library-folder-tree-context-menu-folder-1");

    await click(view.byTestID("library-item-menu-asset-text"));
    await flushMicrotasks();
    const itemMenu = view.byTestID("library-item-context-menu-asset-text");
    expect(menuItemTexts(itemMenu)).toEqual([
      "View Text",
      "Add to Canvas",
      "Rename",
      "Cut",
      "Move to...",
      "Delete",
    ]);

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(menuItemTexts(itemMenu)).toEqual([
      "查看文本",
      "添加到画布",
      "重命名",
      "剪切",
      "移动到…",
      "删除",
    ]);
    expect(view.byRole("heading", "资源库")).not.toBeNull();
    expect(view.byTestID("library-tab-project").textContent).toBe("项目资源库");
    expect(view.byTestID("library-tab-global").textContent).toBe("全局资源库");
    expect(view.byTestID("library-tab-assets").textContent).toBe("本项目素材");
    expect(view.byRole("button", "关闭资源库").getAttribute("title")).toBe("关闭资源库");
    expect(view.byTestID("library-nav-up").getAttribute("aria-label")).toBe("返回上级目录");
    expect(modal.querySelector('nav[aria-label="当前路径"]')).not.toBeNull();
    expect(modal.querySelector('aside[aria-label="项目资源库文件树"]')).not.toBeNull();
    expect(view.byTestID("library-create-folder").textContent).toBe("新建文件夹");
    expect(view.byTestID("library-import-media").textContent).toBe("导入媒体");
    expect(view.byTestID("library-item-filter-assets").textContent).toBe("素材");
    expect(view.byTestID("library-subbar").textContent).toContain("3 项");
    expect(view.byTestID("library-folder-card-folder-1").textContent).toContain("1 项");
    expect(view.byTestID("library-prompt-apply-prompt-image").textContent).toBe("应用到选中节点");
    expect(view.byTestID("library-prompt-apply-prompt-video").textContent).toBe("新建视频节点");
    expect(modal.textContent).toContain("空内容");
    expect(modal.textContent).toContain("剧本片段");
    await closeMenu(view, "library-item-context-menu-asset-text");

    await click(view.byTestID("library-folder-folder-1"));
    await flushMicrotasks();
    const breadcrumbs = modal.querySelector('nav[aria-label="当前路径"]');
    expect(breadcrumbs?.textContent).toContain("根目录");
    expect(breadcrumbs?.textContent).toContain("Characters");
    expect(view.byTestID("library-subbar").textContent).toContain("1 项");
    const videoCard = view.byTestID("library-item-asset-video");
    expect(videoCard.textContent).toContain("视频 · 1920×1080 · 1:05 · 1.5 MB");
    expect(view.byTestID("library-folder-card-folder-2").textContent).toContain("0 项");

    await click(view.byTestID("library-tab-assets"));
    await flushMicrotasks(3);
    expect(view.byRole("group", "素材类型").textContent).toContain("全部");
    expect(view.byTestID("library-filter-video").textContent).toBe("视频");
    expect(view.byTestID("library-filter-image").textContent).toBe("图片");
    expect(view.byTestID("library-filter-audio").textContent).toBe("音频");
    expect(view.byTestID("library-kind-filters").parentElement?.textContent).toContain("3 项");
    expect(view.byTestID("library-asset-asset-pending").textContent).toContain(
      "上传中，暂不可添加到画布",
    );
    expect(view.byTestID("library-asset-asset-failed").textContent).toContain(
      "上传失败，暂不可添加到画布",
    );
    expect(view.byTestID("library-asset-asset-ready").textContent).toContain("音频");
    expect(view.byTestID("library-asset-asset-ready").textContent).toContain("0:12");

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byRole("group", "Asset types").textContent).toContain("All");
    expect(view.byTestID("library-filter-video").textContent).toBe("Video");
    expect(view.byTestID("library-filter-image").textContent).toBe("Image");
    expect(view.byTestID("library-filter-audio").textContent).toBe("Audio");
    expect(view.byTestID("library-asset-asset-pending").textContent).toContain(
      "Uploading; cannot add to canvas yet",
    );
    expect(view.byTestID("library-asset-asset-failed").textContent).toContain(
      "Upload failed; cannot add to canvas",
    );
    expect(view.byTestID("library-asset-asset-pending").getAttribute("aria-label")).toBe(
      "Asset Pending Clip",
    );
    expect(view.byTestID("library-asset-menu-asset-ready").getAttribute("aria-label")).toBe(
      "Asset actions for Voice Take",
    );
    expect(view.byTestID("library-asset-preview-asset-ready").getAttribute("aria-label")).toBe(
      "Preview asset Voice Take",
    );
    expect(view.byTestID("library-asset-save-asset-ready").getAttribute("aria-label")).toBe(
      "Save Voice Take to library",
    );
    expect(view.byTestID("library-asset-delete-asset-ready").getAttribute("aria-label")).toBe(
      "Delete asset Voice Take",
    );
    expect(view.byTestID("library-asset-add-asset-ready").getAttribute("title")).toBe(
      "Add to Canvas",
    );
    expect(view.byTestID("library-asset-save-asset-ready").getAttribute("title")).toBe(
      "Save to Library",
    );
    expect(view.byTestID("library-asset-delete-asset-ready").getAttribute("title")).toBe(
      "Delete Asset",
    );

    await click(view.byTestID("library-asset-menu-asset-ready"));
    await flushMicrotasks();
    const assetMenu = view.byTestID("library-asset-context-menu-asset-ready");
    expect(menuItemTexts(assetMenu)).toEqual([
      "Preview",
      "Add to Canvas",
      "Save to Library",
      "Delete Asset",
    ]);
    await closeMenu(view, "library-asset-context-menu-asset-ready");
  });

  test("renders loading and empty states in both locales", async () => {
    setLocaleForTest("en");
    const libraryPending = Promise.withResolvers<LibrarySnapshot>();
    const assetsPending = Promise.withResolvers<Asset[]>();
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Library.ListLibrary") return libraryPending.promise;
          if (method === "Assets.ListProjectAssets") return assetsPending.promise;
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });
    const view = await render(
      <LibraryModal
        open
        projectID="project"
        nodeProjection={new Map()}
        onFocusNode={() => {}}
        onOpenChange={() => {}}
        onDropAsset={async () => {}}
        onDropLibraryItem={async () => {}}
        onDropPrompt={async () => "applied"}
        onApplyPrompt={async () => "applied"}
        onPreview={() => {}}
        onPreviewLibraryItem={() => {}}
        onSaveAsset={() => {}}
      />,
    );
    expect(view.byTestID("library-browser-scroll").textContent).toContain("Loading library...");
    await click(view.byTestID("library-tab-assets"));
    expect(view.byTestID("library-modal").textContent).toContain("Loading project assets...");

    await act(async () => {
      assetsPending.resolve([]);
      libraryPending.resolve({ folders: [], asset_items: [], prompts: [] });
    });
    await flushMicrotasks(3);
    expect(view.byTestID("library-modal").textContent).toContain(
      "No project assets of this type",
    );
    expect(view.byTestID("library-modal").textContent).toContain(
      "Local media imported or dropped onto the canvas appears here",
    );

    await click(view.byTestID("library-tab-project"));
    await flushMicrotasks(2);
    expect(view.byTestID("library-browser-scroll").textContent).toContain("This folder is empty");
    expect(view.byTestID("library-browser-scroll").textContent).toContain(
      "Create a folder, import media, or save from the canvas",
    );
    await click(view.byTestID("library-item-filter-prompts"));
    expect(view.byTestID("library-browser-scroll").textContent).toContain(
      "No saved prompts in this folder",
    );
    await click(view.byTestID("library-item-filter-assets"));
    expect(view.byTestID("library-browser-scroll").textContent).toContain(
      "No asset items in this folder",
    );

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(view.byTestID("library-browser-scroll").textContent).toContain(
      "当前目录暂无素材条目",
    );
    expect(view.byTestID("library-browser-scroll").textContent).toContain(
      "可新建目录、导入媒体或从画布保存内容",
    );
    await click(view.byTestID("library-tab-assets"));
    await flushMicrotasks(2);
    expect(view.byTestID("library-modal").textContent).toContain("当前类型暂无本项目素材");
    expect(view.byTestID("library-modal").textContent).toContain(
      "从画布导入或拖入本地媒体后会显示在这里",
    );
  });

  test("decodes structured folder errors live across locale switches", async () => {
    setLocaleForTest("zh-Hans");
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Library.ListLibrary") {
            return { folders: [], asset_items: [], prompts: [] } satisfies LibrarySnapshot;
          }
          if (method === "Library.CreateFolder") {
            throw new Error('kurobako_err:{"code":"folder_not_empty"}');
          }
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });
    const view = await render(
      <LibraryModal
        open
        projectID="project"
        nodeProjection={new Map()}
        onFocusNode={() => {}}
        onOpenChange={() => {}}
        onDropAsset={async () => {}}
        onDropLibraryItem={async () => {}}
        onDropPrompt={async () => "applied"}
        onApplyPrompt={async () => "applied"}
        onPreview={() => {}}
        onPreviewLibraryItem={() => {}}
        onSaveAsset={() => {}}
      />,
    );
    await flushMicrotasks(3);
    await click(view.byTestID("library-create-folder"));
    await setInput(view.byTestID<HTMLInputElement>("library-create-folder-input"), "Archive");
    await pressKey(view.byTestID("library-create-folder-input"), "Enter");
    await flushMicrotasks(2);
    expect(view.byTestID("library-error").textContent).toBe(
      "该文件夹不为空，请先移出或删除其中的内容",
    );

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("library-error").textContent).toBe(
      "Folder is not empty. Move or delete its contents first",
    );
  });

  test("localizes library type helpers and formats media metrics in the active locale", async () => {
    setLocaleForTest("en");
    expect(excerpt("   ")).toBe("No content");
    expect(folderBreadcrumbPath([], "")).toBe("Root");
    expect(formatAssetItemMetric(assetItems[1]!)).toBe("1.5 MB");
    expect(formatAssetItemMetric(assetItems[0]!)).toBe("0 B");
    expect(
      compareFoldersByName(
        { ...meta, id: "folder-a", name: "Alpha" },
        { ...meta, id: "folder-b", name: "Beta" },
      ),
    ).toBeLessThan(0);

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(excerpt("")).toBe("空内容");
    expect(folderBreadcrumbPath([], "")).toBe("根目录");
  });
});
