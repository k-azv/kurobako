import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { LibraryModal } from "@/features/library/LibraryModal";
import { compareFoldersByName, excerpt, folderBreadcrumbPath, formatAssetItemMetric } from "@/features/library/libraryTypes";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { Asset, AssetItem, Folder, LibrarySnapshot, SavedPrompt } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, setInput, type RenderedView } from "./helpers/dom";
import { makeAsset, makeMediaPreview } from "./helpers/factories";
import { registerCleanup } from "./setup";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const CJK = /[一-鿿]/;
const noop = () => {};

async function switchLocale(locale: "en" | "zh-Hans"): Promise<void> {
  await act(async () => {
    setLocaleForTest(locale);
  });
}

function expectText(node: Element | null, ...fragments: string[]): void {
  const text = node?.textContent ?? "";
  for (const fragment of fragments) expect(text).toContain(fragment);
}

function expectAttr(node: Element | null, name: string, value: string): void {
  expect(node?.getAttribute(name)).toBe(value);
}

const meta = { scope: "project", created_at: 0, updated_at: 0 } as const;

const folders: Folder[] = [
  { ...meta, id: "folder-1", name: "Characters" },
  { ...meta, id: "folder-2", name: "Scenes", parent_id: "folder-1" },
];

const assetItems: AssetItem[] = [
  { ...meta, id: "asset-text", folder_id: "", kind: "text", name: "Opening", text_body: "" },
  { ...meta, id: "asset-video", folder_id: "folder-1", kind: "video", name: "Shot 01", media: makeMediaPreview({ width: 1920, height: 1080, duration_ms: 65000, size_bytes: 1024 * 1024 * 1.5 }) },
];

const promptItem = (id: string, name: string, node_kind: "image" | "video"): SavedPrompt => ({
  ...meta, id, folder_id: "", name, node_kind, provider_id: "", model_id: "", input_mode: "", prompt: [], params_json: "{}", attachments: [],
});
const savedPrompts: SavedPrompt[] = [promptItem("prompt-image", "Cinematic", "image"), promptItem("prompt-video", "Motion", "video")];

const projectAssets: Asset[] = [
  makeAsset({ id: "asset-pending", name: "Pending Clip", kind: "video", status: "pending" }),
  makeAsset({ id: "asset-failed", name: "Broken Frame", kind: "image", status: "failed" }),
  makeAsset({ id: "asset-ready", name: "Voice Take", kind: "audio", status: "ready", duration_ms: 12000, size_bytes: 2048 }),
];

const modalProps: Parameters<typeof LibraryModal>[0] = {
  open: true, projectID: "project", selectedNode: { nodeID: "node-1", type: "image" as const }, nodeProjection: new Map(),
  onFocusNode: noop, onOpenChange: noop, onDropAsset: async () => {}, onDropLibraryItem: async () => {},
  onDropPrompt: async () => "applied", onAddLibraryItem: async () => {}, onAddProjectAsset: async () => {},
  onApplyPrompt: async () => "applied", onPreview: noop, onPreviewLibraryItem: noop, onSaveAsset: noop,
};

function installBackend(handler: (method: string) => unknown): void {
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  Object.assign(globalThis, { mygo: { call: async (method: string) => handler(method), on: () => () => {} } });
}

async function renderLibrary(): Promise<RenderedView> {
  const view = await render(<LibraryModal {...modalProps} />);
  await flushMicrotasks(3);
  return view;
}

async function renderModal(
  snapshot: LibrarySnapshot = {
    folders,
    asset_items: assetItems,
    prompts: savedPrompts,
    design_sheets: [],
  },
  assets: Asset[] = projectAssets,
): Promise<RenderedView> {
  installBackend((method) => {
    if (method === "Library.ListLibrary") return snapshot;
    if (method === "Assets.ListProjectAssets") return assets;
    throw new Error(`unexpected call ${method}`);
  });
  return renderLibrary();
}

function menuItemTexts(menu: HTMLElement): string[] {
  return Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).map((item) => item.textContent?.trim() ?? "");
}

async function closeMenu(view: RenderedView, menuTestID: string): Promise<void> {
  await pressKey(document.activeElement ?? document.body, "Escape");
  await flushMicrotasks();
  expect(view.queryTestID(menuTestID)).toBeNull();
}

describe("library modal, browser, cards, and tree bilingual rendering", () => {
  test("renders library views, menus, plurals, and switches live to zh-Hans", async () => {
    setLocaleForTest("en");
    const view = await renderModal();
    const modal = view.byTestID("library-modal");
    expect(view.byRole("heading", "Library")).not.toBeNull();
    expect(view.byTestID("library-tab-project").textContent).toBe("Project Library");
    expectAttr(view.byRole("button", "Close library"), "title", "Close library");
    expectAttr(view.byTestID("library-nav-up"), "aria-label", "Parent folder");
    expect(modal.querySelector('nav[aria-label="Current path"]')).not.toBeNull();
    expect(modal.querySelector('aside[aria-label="Project library folder tree"]')).not.toBeNull();
    expectText(view.byTestID("library-folder-all"), "All Items");
    expect(view.byTestID("library-create-folder").textContent).toBe("New Folder");
    expect(view.byTestID("library-import-media").textContent).toBe("Import Media");
    expectText(view.byTestID("library-subbar"), "3 items");
    const folderCard = view.byTestID("library-folder-card-folder-1");
    expectAttr(folderCard, "aria-label", "Folder Characters");
    expectText(folderCard, "1 item");
    const textCard = view.byTestID("library-item-asset-text");
    expectAttr(textCard, "aria-label", "Library item Opening");
    expectText(textCard, "No content", "Script snippet");
    expectAttr(view.byTestID("library-item-add-asset-text"), "aria-label", "Add Opening to canvas");
    expect(view.byTestID("library-prompt-apply-prompt-image").textContent).toBe("Apply to Selected");
    expect(view.byTestID("library-prompt-apply-prompt-video").textContent).toBe("New Video Node");
    expect(modal.textContent).not.toMatch(CJK);
    await click(view.byTestID("library-folder-menu-folder-1"));
    await flushMicrotasks();
    expectAttr(view.byTestID("library-folder-menu-folder-1"), "aria-label", "Folder actions for Characters");
    expect(menuItemTexts(view.byTestID("library-folder-tree-context-menu-folder-1"))).toEqual(["New Subfolder", "Rename", "Move to...", "Delete Empty Folder"]);
    await closeMenu(view, "library-folder-tree-context-menu-folder-1");
    await click(view.byTestID("library-item-menu-asset-text"));
    await flushMicrotasks();
    const itemMenu = view.byTestID("library-item-context-menu-asset-text");
    expect(menuItemTexts(itemMenu)).toEqual(["View Text", "Add to Canvas", "Rename", "Cut", "Move to...", "Delete"]);
    await switchLocale("zh-Hans");
    expect(menuItemTexts(itemMenu)).toEqual(["查看文本", "添加到画布", "重命名", "剪切", "移动到…", "删除"]);
    expect(view.byRole("heading", "资源库")).not.toBeNull();
    expectAttr(view.byRole("button", "关闭资源库"), "title", "关闭资源库");
    expect(view.byTestID("library-create-folder").textContent).toBe("新建文件夹");
    expectText(view.byTestID("library-subbar"), "3 项");
    expectText(view.byTestID("library-folder-card-folder-1"), "1 项");
    expect(view.byTestID("library-prompt-apply-prompt-image").textContent).toBe("应用到选中节点");
    expect(view.byTestID("library-prompt-apply-prompt-video").textContent).toBe("新建视频节点");
    expectText(textCard, "空内容", "剧本片段");
    await closeMenu(view, "library-item-context-menu-asset-text");
    await click(view.byTestID("library-folder-folder-1"));
    await flushMicrotasks();
    const breadcrumbs = modal.querySelector('nav[aria-label="当前路径"]');
    expectText(breadcrumbs, "根目录", "Characters");
    expectText(view.byTestID("library-subbar"), "1 项");
    expectText(view.byTestID("library-item-asset-video"), "视频 · 1920×1080 · 1:05 · 1.5 MB");
    expectText(view.byTestID("library-folder-card-folder-2"), "0 项");
    await click(view.byTestID("library-tab-assets"));
    await flushMicrotasks(3);
    expectText(view.byRole("group", "素材类型"), "全部");
    expect(view.byTestID("library-filter-video").textContent).toBe("视频");
    expect(view.byTestID("library-filter-image").textContent).toBe("图片");
    expect(view.byTestID("library-filter-audio").textContent).toBe("音频");
    expectText(view.byTestID("library-asset-asset-pending"), "上传中，暂不可添加到画布");
    expectText(view.byTestID("library-asset-asset-failed"), "上传失败，暂不可添加到画布");
    expectText(view.byTestID("library-asset-asset-ready"), "音频", "0:12");
    await switchLocale("en");
    expectText(view.byRole("group", "Asset types"), "All");
    expect(view.byTestID("library-filter-video").textContent).toBe("Video");
    expectText(view.byTestID("library-asset-asset-pending"), "Uploading; cannot add to canvas yet");
    expectText(view.byTestID("library-asset-asset-failed"), "Upload failed; cannot add to canvas");
    expectAttr(view.byTestID("library-asset-asset-pending"), "aria-label", "Asset Pending Clip");
    expectAttr(view.byTestID("library-asset-menu-asset-ready"), "aria-label", "Asset actions for Voice Take");
    expect(view.queryTestID("library-asset-delete-asset-ready")).toBeNull();
    await click(view.byTestID("library-asset-menu-asset-ready"));
    await flushMicrotasks();
    expect(menuItemTexts(view.byTestID("library-asset-context-menu-asset-ready"))).toEqual(["Preview", "Add to Canvas", "Save to Library", "Delete Asset"]);
    await closeMenu(view, "library-asset-context-menu-asset-ready");
  });

  test("renders loading and empty states in both locales", async () => {
    setLocaleForTest("en");
    const libraryPending = Promise.withResolvers<LibrarySnapshot>();
    const assetsPending = Promise.withResolvers<Asset[]>();
    installBackend((method) => {
      if (method === "Library.ListLibrary") return libraryPending.promise;
      if (method === "Assets.ListProjectAssets") return assetsPending.promise;
      throw new Error(`unexpected call ${method}`);
    });
    const view = await renderLibrary();
    expectText(view.byTestID("library-browser-scroll"), "Loading library...");
    await click(view.byTestID("library-tab-assets"));
    expectText(view.byTestID("library-modal"), "Loading project assets...");
    await act(async () => {
      assetsPending.resolve([]);
      libraryPending.resolve({ folders: [], asset_items: [], prompts: [], design_sheets: [] });
    });
    await flushMicrotasks(3);
    expectText(view.byTestID("library-modal"), "No project assets of this type", "Local media imported or dropped onto the canvas appears here");
    await click(view.byTestID("library-tab-project"));
    await flushMicrotasks(2);
    expectText(view.byTestID("library-browser-scroll"), "This folder is empty", "Create a folder, import media, or save from the canvas");
    await click(view.byTestID("library-item-filter-prompts"));
    expectText(view.byTestID("library-browser-scroll"), "No saved prompts in this folder");
    await click(view.byTestID("library-item-filter-assets"));
    expectText(view.byTestID("library-browser-scroll"), "No asset items in this folder");
    expect(view.byTestID("library-browser-scroll").textContent).not.toMatch(CJK);
    await switchLocale("zh-Hans");
    expectText(view.byTestID("library-browser-scroll"), "当前目录暂无素材条目", "可新建目录、导入媒体或从画布保存内容");
    await click(view.byTestID("library-tab-assets"));
    await flushMicrotasks(2);
    expectText(view.byTestID("library-modal"), "当前类型暂无本项目素材", "从画布导入或拖入本地媒体后会显示在这里");
  });

  test("decodes structured folder errors live across locale switches", async () => {
    setLocaleForTest("zh-Hans");
    installBackend((method) => {
      if (method === "Library.ListLibrary")
        return {
          folders: [],
          asset_items: [],
          prompts: [],
          design_sheets: [],
        } satisfies LibrarySnapshot;
      if (method === "Library.CreateFolder") throw new Error('kurobako_err:{"code":"folder_not_empty"}');
      throw new Error(`unexpected call ${method}`);
    });
    const view = await renderLibrary();
    await click(view.byTestID("library-create-folder"));
    await setInput(view.byTestID<HTMLInputElement>("library-create-folder-input"), "Archive");
    await pressKey(view.byTestID("library-create-folder-input"), "Enter");
    await flushMicrotasks(2);
    expect(view.byTestID("library-error").textContent).toBe("该文件夹不为空，请先移出或删除其中的内容");
    await switchLocale("en");
    expect(view.byTestID("library-error").textContent).toBe("Folder is not empty. Move or delete its contents first");
  });

  test("localizes library type helpers and formats media metrics in the active locale", async () => {
    setLocaleForTest("en");
    expect(excerpt("   ")).toBe("No content");
    expect(folderBreadcrumbPath([], "")).toBe("Root");
    expect(formatAssetItemMetric(assetItems[1]!)).toBe("1.5 MB");
    expect(formatAssetItemMetric(assetItems[0]!)).toBe("0 B");
    expect(compareFoldersByName({ ...meta, id: "folder-a", name: "Alpha" }, { ...meta, id: "folder-b", name: "Beta" })).toBeLessThan(0);
    await switchLocale("zh-Hans");
    expect(excerpt("")).toBe("空内容");
    expect(folderBreadcrumbPath([], "")).toBe("根目录");
  });
});
