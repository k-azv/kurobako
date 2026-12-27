import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import {
  AssetUsageDialog,
  LibraryDeleteDialog,
  LibraryTextPreviewDialog,
  SavedPromptDetailDialog,
} from "@/features/library/AssetUsageDialog";
import { LibraryModal } from "@/features/library/LibraryModal";
import { formatSaveDestination } from "@/features/library/LibraryTreeSidebar";
import { SavePromptDialog } from "@/features/library/SavePromptDialog";
import { SaveToLibraryDialog } from "@/features/library/SaveToLibraryDialog";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { AssetItem, AssetMetadata, Folder, LibrarySnapshot, SavedPrompt } from "@/mygo";
import { click, flushMicrotasks, pressKey, render } from "./helpers/dom";
import { makeAsset, makeMediaPreview, makeProvider } from "./helpers/factories";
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

function installMygo(handler: (method: string, args: unknown[]) => unknown): void {
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  Object.assign(globalThis, {
    mygo: { call: async (method: string, ...args: unknown[]) => handler(method, args), on: () => () => {} },
  });
}

const makeFolder = (id: string, name: string): Folder => ({ ...meta, id, name });

const makePrompt = (overrides: Partial<SavedPrompt> = {}): SavedPrompt => ({
  ...meta, id: "prompt-1", name: "My Prompt", node_kind: "image", provider_id: "provider-1", model_id: "",
  input_mode: "reference", prompt: [{ type: "text", text: "Neon night" }], params_json: JSON.stringify({ duration: 5 }), attachments: [],
  ...overrides,
});

const makeTextItem = (overrides: Partial<AssetItem> = {}): AssetItem => ({ ...meta, id: "text-1", kind: "text", name: "Notes", text_body: "Body copy", ...overrides });

const makeMetadata = (overrides: Partial<AssetMetadata> = {}): AssetMetadata => ({
  asset_id: "asset-1", project_id: "project", provider_id: "provider-1", model_id: "model-1", input_mode: "reference",
  prompt: [{ type: "text", text: "Rainy night" }], params_json: JSON.stringify({ duration: "5" }), created_at: 0, inputs: [], ...overrides,
});

const makeInput = (slot_index: number, kind: string, name: string, removed = false): AssetMetadata["inputs"][number] => ({
  slot_index, role: "reference", kind, name, input_asset_id: `in-${slot_index + 1}`, input_blob_id: kind === "video" ? "" : `blob-${slot_index + 1}`, removed,
});

function savePromptDialog() {
  return <SavePromptDialog open projectID="project" sourceNodeID="node-1" sourceAssetID="asset-1" nodeKind="image" onOpenChange={noop} />;
}

const usageEntry = (
  tier: 1 | 2,
  kind: string,
  node_id: string,
  location: string,
  output_asset_id = "",
  output_name = "",
  node_name?: string,
) => ({
  tier,
  kind,
  node_id,
  ...(node_name !== undefined ? { node_name } : {}),
  location,
  output_asset_id,
  output_name,
});

function usageElement(usage: Parameters<typeof AssetUsageDialog>[0]["usage"], nodeProjection: Parameters<typeof AssetUsageDialog>[0]["nodeProjection"] = new Map()) {
  return <AssetUsageDialog usage={usage} nodeProjection={nodeProjection} onLocateNode={noop} error="" deleting="" onClose={noop} onConfirmDetach={noop} />;
}

const modalProps: Parameters<typeof LibraryModal>[0] = {
  open: true, projectID: "project", nodeProjection: new Map(), onFocusNode: noop, onOpenChange: noop,
  onDropAsset: async () => {}, onDropLibraryItem: async () => {}, onDropPrompt: async () => "applied", onApplyPrompt: async () => "applied",
  onPreview: noop, onPreviewLibraryItem: noop, onSaveAsset: noop,
};

async function clickMenuItem(text: string): Promise<void> {
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((entry) => entry.textContent?.includes(text));
  if (!item) throw new Error(`menu item ${text} not found`);
  await click(item);
  await flushMicrotasks();
}

describe("library dialogs bilingual rendering and live locale switches", () => {
  test("SaveToLibraryDialog localizes fields, folder creation, and structured errors live", async () => {
    setLocaleForTest("en");
    installMygo((method) => {
      if (method === "Library.ListLibrary")
        return {
          folders: [makeFolder("folder-1", "Characters")],
          asset_items: [],
          prompts: [],
          design_sheets: [],
        };
      if (method === "Library.SaveProjectAssetToLibrary") throw new Error('kurobako_err:{"code":"folder_not_empty"}');
      throw new Error(`unexpected call ${method}`);
    });
    const view = await render(<SaveToLibraryDialog open projectID="project" source={{ kind: "asset", assetID: "asset-1", name: "Shot" }} onOpenChange={noop} />);
    await flushMicrotasks(3);
    const dialog = view.byTestID("save-library-dialog");
    expect(view.byRole("heading", "Save to Library")).not.toBeNull();
    expectText(view.byRole("tablist", "Save scope"), "Project Library");
    expect(view.byTestID("save-library-scope-global").textContent).toBe("Global Library");
    expect(dialog.textContent).not.toMatch(CJK);
    await click(view.byTestID("save-library-folder-create-toggle"));
    expect(view.byTestID<HTMLInputElement>("save-library-folder-create-input").placeholder).toBe("New folder in Root");
    await switchLocale("zh-Hans");
    expect(view.byRole("heading", "保存到资源库")).not.toBeNull();
    expect(view.byRole("button", "关闭保存资源库窗口")).not.toBeNull();
    expectText(view.byRole("tablist", "保存范围"), "项目资源库");
    expectText(view.byTestID("save-library-folder"), "根目录");
    expect(view.byTestID<HTMLInputElement>("save-library-folder-create-input").placeholder).toBe("在根目录新建文件夹");
    expect(view.byRole("button", "确认新建文件夹")).not.toBeNull();
    await click(view.byRole("button", "取消新建文件夹"));
    expect(view.byTestID("save-library-folder-create-toggle").textContent).toBe("新建文件夹");
    expect(view.byTestID("save-library-submit").textContent).toBe("保存");
    await switchLocale("en");
    await click(view.byTestID("save-library-submit"));
    await flushMicrotasks(2);
    const alert = dialog.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toBe("Folder is not empty. Move or delete its contents first");
    await switchLocale("zh-Hans");
    expect(alert?.textContent).toBe("该文件夹不为空，请先移出或删除其中的内容");
  });

  test("SavePromptDialog localizes metadata preview, attachments, and suggested names live", async () => {
    setLocaleForTest("en");
    const metadata = makeMetadata({ inputs: [makeInput(0, "image", "Hero.png"), makeInput(1, "image", "", true), makeInput(2, "video", "Clip.mp4"), makeInput(3, "image", "")] });
    installMygo((method) => {
      if (method === "Library.ListLibrary")
        return { folders: [], asset_items: [], prompts: [], design_sheets: [] };
      if (method === "Assets.GetAssetMetadata") return metadata;
      if (method === "Assets.GetMediaPreviews") return {};
      if (method === "Generation.GetProvidersState") return { status: "ready", providers: [makeProvider({ id: "provider-1", models: [{ model_id: "model-1", display_name: "Studio Model", node_kind: "image", source: "builtin", enabled: true, configured: true, binding: "", binding_status: "resolved", binding_display_name: "", stale: false, can_configure: true, can_delete: false }] })] };
      throw new Error(`unexpected call ${method}`);
    });
    const view = await render(savePromptDialog());
    await flushMicrotasks(4);
    const dialog = view.byTestID("save-prompt-dialog");
    expect(view.byRole("heading", "Save Prompt")).not.toBeNull();
    expect(view.byTestID<HTMLInputElement>("save-prompt-name").value).toBe("Rainy night");
    expect(dialog.querySelector('[aria-label="Recipe preview"]')).not.toBeNull();
    expectText(dialog, "Studio Model", "Reference Generation", "Duration: 5s", "Reference Images", "2 selected");
    expect(view.byTestID("save-prompt-preview-text").textContent).toBe("Rainy night");
    expectText(view.byTestID("save-prompt-attachment-removed-1"), "Historical reference image", "Reference · Removed (unavailable)");
    expectText(view.byTestID("save-prompt-attachment-3"), "Reference image");
    expect(dialog.querySelector('[data-testid="save-prompt-attachment-removed-1"] [role="checkbox"]')?.getAttribute("aria-label")).toContain("Removed (unavailable)");
    expect(dialog.textContent).not.toMatch(CJK);
    await switchLocale("zh-Hans");
    expect(view.byRole("heading", "保存提示词")).not.toBeNull();
    expect(view.byRole("button", "关闭保存提示词窗口")).not.toBeNull();
    expect(dialog.querySelector('[aria-label="配方预览"]')).not.toBeNull();
    expectText(dialog, "Studio Model", "参考生成", "时长: 5 秒", "参考图片", "2 张已选");
    expectText(view.byTestID("save-prompt-attachment-removed-1"), "历史参考图片", "参考 · 已移除（不可用）");
    expect(view.byTestID("save-prompt-submit").textContent).toBe("保存提示词");
  });

  test("SavePromptDialog updates suggested names and missing-metadata errors live", async () => {
    setLocaleForTest("en");
    const metadata = makeMetadata({ prompt: [], params_json: "{}" });
    let metadataMode: "empty" | "missing" = "empty";
    installMygo((method) => {
      if (method === "Library.ListLibrary")
        return { folders: [], asset_items: [], prompts: [], design_sheets: [] };
      if (method === "Assets.GetAssetMetadata") return metadataMode === "empty" ? metadata : null;
      if (method === "Assets.GetMediaPreviews") return {};
      if (method === "Generation.GetProvidersState") return { status: "ready", providers: [] };
      throw new Error(`unexpected call ${method}`);
    });
    const first = await render(savePromptDialog());
    await flushMicrotasks(4);
    expect(first.byTestID<HTMLInputElement>("save-prompt-name").value).toBe("model-1 Prompt");
    expect(first.byTestID("save-prompt-preview-text").textContent).toBe("Empty prompt");
    expectText(first.byTestID("save-prompt-dialog"), "This output has no direct reference images");
    await switchLocale("zh-Hans");
    await flushMicrotasks(2);
    expect(first.byTestID<HTMLInputElement>("save-prompt-name").value).toBe("model-1 提示词");
    expect(first.byTestID("save-prompt-preview-text").textContent).toBe("空提示词");
    expectText(first.byTestID("save-prompt-dialog"), "该成果没有直接参考图片");
    await first.unmount();
    await switchLocale("en");
    metadataMode = "missing";
    const second = await render(savePromptDialog());
    await flushMicrotasks(4);
    const alert = second.byTestID("save-prompt-dialog").querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toBe("This output has no generation metadata to save");
    await switchLocale("zh-Hans");
    expect(alert?.textContent).toBe("该成果没有可保存的生成信息");
  });

  test("SavedPromptDetailDialog localizes provider states and fallback copy live", async () => {
    setLocaleForTest("en");
    let providersMode: "fail" | "missing" = "fail";
    installMygo((method) => {
      if (method === "Generation.GetProvidersState") {
        if (providersMode === "fail") throw new Error("provider lookup failed");
        return { status: "ready", providers: [makeProvider({ id: "other-provider", name: "Other" })] };
      }
      throw new Error(`unexpected call ${method}`);
    });
    const prompt = makePrompt({ attachments: [{ id: "att-1", slot_index: 0, role: "reference", kind: "image", name: "", blob_id: "blob-1" }] });
    const view = await render(<SavedPromptDetailDialog prompt={prompt} onOpenChange={noop} />);
    await flushMicrotasks(2);
    const dialog = view.byTestID("saved-prompt-detail-dialog");
    expectText(dialog, "Failed to load provider", "Model not recorded", "Reference Generation", "Reference Images", "Reference image");
    expect(dialog.textContent).not.toContain("Original provider removed");
    expect(dialog.querySelector('[data-testid="saved-prompt-provider-status"]')?.getAttribute("data-warning")).toBeNull();
    expect(dialog.textContent).not.toMatch(CJK);
    await switchLocale("zh-Hans");
    expectText(dialog, "供应商读取失败", "未记录模型", "参考生成", "参考图片");
    expect(view.byRole("button", "关闭提示词详情")).not.toBeNull();
    expectText(dialog, "复制", "关闭");
    await view.unmount();
    await switchLocale("en");
    providersMode = "missing";
    const removedView = await render(<SavedPromptDetailDialog prompt={makePrompt({ prompt: [] })} onOpenChange={noop} />);
    await flushMicrotasks(2);
    const removedDialog = removedView.byTestID("saved-prompt-detail-dialog");
    expectText(removedDialog, "Original provider removed (reselect after applying)", "Empty prompt");
    expect(removedDialog.querySelector('[data-testid="saved-prompt-provider-status"]')?.getAttribute("data-warning")).toBe("true");
    expect(Array.from(removedDialog.querySelectorAll("button")).find((button) => button.textContent?.trim() === "Copy")).toBeUndefined();
    await switchLocale("zh-Hans");
    expectText(removedDialog, "原供应商已移除（应用后需重新选型）", "空提示词");
  });

  test("text preview, delete confirmation, and asset usage dialogs switch locales live", async () => {
    setLocaleForTest("en");
    const copiedTexts: string[] = [];
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void copiedTexts.push(text) } });
    registerCleanup(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
    });
    installMygo((method) => {
      if (method === "Generation.GetProvidersState") return { status: "ready", providers: [] };
      throw new Error(`unexpected call ${method}`);
    });
    const preview = await render(<LibraryTextPreviewDialog item={makeTextItem()} onOpenChange={noop} onAddToCanvas={noop} />);
    const previewDialog = preview.byTestID("library-text-preview-dialog");
    expectText(previewDialog, "Library text item", "Copy Text", "Add to Canvas");
    await click(Array.from(previewDialog.querySelectorAll("button")).find((button) => button.textContent?.includes("Copy Text"))!);
    await flushMicrotasks();
    expect(copiedTexts).toEqual(["Body copy"]);
    expectText(previewDialog, "Copied");
    await switchLocale("zh-Hans");
    expectText(previewDialog, "资源库文本条目", "已复制", "添加到画布");
    expect(preview.byRole("button", "关闭文本预览")).not.toBeNull();
    await preview.unmount();
    await switchLocale("en");
    const emptyPreview = await render(<LibraryTextPreviewDialog item={makeTextItem({ name: "", text_body: "" })} onOpenChange={noop} />);
    const emptyDialog = emptyPreview.byTestID("library-text-preview-dialog");
    expectText(emptyDialog, "Script Text", "Library text item", "Empty script text");
    await switchLocale("zh-Hans");
    expectText(emptyDialog, "剧本文本", "空剧本文本");
    await emptyPreview.unmount();
    await switchLocale("en");
    const deleteView = await render(<LibraryDeleteDialog pendingDelete={{ kind: "folder", id: "folder-1", name: "Opening shot" }} deleting={false} onCancel={noop} onConfirm={noop} />);
    const deleteDialog = deleteView.byTestID("library-delete-dialog");
    expectText(deleteDialog, "Delete empty folder?", "This action cannot be undone", 'Permanently remove "Opening shot" from the library');
    expect(deleteDialog.querySelector("strong")?.textContent).toBe("Opening shot");
    expect(deleteView.byTestID("library-delete-confirm").textContent).toBe("Confirm Delete");
    await switchLocale("zh-Hans");
    expectText(deleteDialog, "删除空文件夹？", "此操作无法撤销", "将从资源库永久移除「Opening shot」");
    expect(deleteView.byRole("button", "关闭删除确认")).not.toBeNull();
    expect(deleteView.byTestID("library-delete-confirm").textContent).toBe("确认删除");
    await deleteView.unmount();
    await switchLocale("en");
    const deleteItemView = await render(<LibraryDeleteDialog pendingDelete={{ kind: "asset", id: "asset-item-1", name: "Rain Street.png" }} deleting={false} onCancel={noop} onConfirm={noop} />);
    const deleteItemDialog = deleteItemView.byTestID("library-delete-dialog");
    expectText(deleteItemDialog, "Delete library item?", "This action cannot be undone", 'Permanently remove "Rain Street.png" from the library');
    expect(deleteItemDialog.querySelector("strong")?.textContent).toBe("Rain Street.png");
    await switchLocale("zh-Hans");
    expectText(deleteItemDialog, "删除资源库条目？", "此操作无法撤销", "将从资源库永久移除「Rain Street.png」");
    await deleteItemView.unmount();
    await switchLocale("en");
    const locatedNodes = new Map([["node-live", { name: "Camera Node", kind: "image" as const, media: makeMediaPreview() }]]);
    const tierOne = await render(usageElement({
      asset: makeAsset({ id: "asset-1", name: "character_ref.png" }), tier: 1, scopeExpanded: false, expectedAffectedOutputIDs: [],
      usages: [
        usageEntry(1, "node_content", "node-missing", "node_content"),
        usageEntry(1, "generation_task_input", "node-live", "task_input"),
        usageEntry(1, "local_media_job_input", "node-live", "local_media_job:job-1:0:source"),
      ],
    }, locatedNodes));
    const tierOneDialog = tierOne.byTestID("asset-usage-dialog");
    expectText(
      tierOneDialog,
      "Cannot delete asset in use",
      "Current node content",
      "Node node-missing",
      "Current node content · Node no longer on canvas",
      "Generation task input · Image Node",
      "Local media job input · Image Node",
      "Got It",
    );
    const locateButton = tierOne.byTestID("asset-usage-node-live");
    expectAttr(locateButton, "title", "Focus node on canvas");
    expectAttr(locateButton, "aria-label", "Focus Camera Node");
    await switchLocale("zh-Hans");
    expectText(
      tierOneDialog,
      "无法删除正在使用的素材",
      "节点 node-missing",
      "当前节点内容 · 该节点已不在当前画布",
      "生成任务输入 · 图片节点",
      "本地媒体处理任务输入 · 图片节点",
      "知道了",
    );
    expectAttr(locateButton, "aria-label", "定位到Camera Node");
    await tierOne.unmount();
    await switchLocale("en");
    const tierTwo = await render(usageElement({
      asset: makeAsset({ id: "asset-2", name: "character_ref.png" }), tier: 2, scopeExpanded: true, expectedAffectedOutputIDs: ["out-1"],
      usages: [usageEntry(2, "asset_metadata", "", "metadata_input:0:reference", "out-1", "Result A"), usageEntry(2, "asset_metadata", "", "legacy", "out-1", "Result A")],
    }));
    const tierTwoDialog = tierTwo.byTestID("asset-usage-dialog");
    expectText(tierTwoDialog, "Deleting will detach history references", "character_ref.png", "Affected outputs have changed. Review the updated list below before confirming", "Slot 1 · Reference", "History reference", "Detach References & Delete");
    await switchLocale("zh-Hans");
    expectText(tierTwoDialog, "删除将解除历史生成参考", "槽位 1 · 参考", "历史生成参考", "解除历史参考关联并彻底删除", "取消");
    await tierTwo.unmount();

    const missingJobSourceULID = "SP4POGRT3D2BYKYXT4TGKOE6MM";
    const missingJobSource = await render(usageElement({
      asset: makeAsset({ id: "asset-video-src", kind: "video", name: "source.mp4" }),
      tier: 1,
      scopeExpanded: false,
      expectedAffectedOutputIDs: [],
      usages: [
        usageEntry(1, "local_media_job_input", missingJobSourceULID, "local_media_job:job-2:0:source", "", "", "测试视频源"),
        usageEntry(1, "local_media_job_input", "01JZZZZZZZZZZZZZZZZZZZZZZZ", "local_media_job:job-3:0:source", "", "", ""),
      ],
    }));
    const missingJobDialog = missingJobSource.byTestID("asset-usage-dialog");
    expectText(missingJobDialog, "测试视频源", "本地媒体处理任务输入 · 该节点已不在当前画布");
    expect(missingJobDialog.textContent).not.toContain(missingJobSourceULID);
    expect(missingJobDialog.textContent).not.toContain("01JZZZZZZZZZZZZZZZZZZZZZZZ");
    await missingJobSource.unmount();

    const derivationRoleCases = [
      { kind: "video" as const, location: "derivation_input:0:source", enLabel: "Slot 1 · Source video", zhLabel: "槽位 1 · 原视频" },
      { kind: "audio" as const, location: "derivation_input:0:source", enLabel: "Slot 1 · Source audio", zhLabel: "槽位 1 · 原音频" },
      { kind: "audio" as const, location: "derivation_input:1:audio", enLabel: "Slot 2 · Audio Track", zhLabel: "槽位 2 · 合入音轨" },
      { kind: "text" as const, location: "derivation_input:0:source", enLabel: "Slot 1 · Source media", zhLabel: "槽位 1 · 原素材" },
    ];
    for (const roleCase of derivationRoleCases) {
      await switchLocale("en");
      const roleView = await render(usageElement({
        asset: makeAsset({ id: `src-${roleCase.kind}-${roleCase.location}`, kind: roleCase.kind, name: `source.${roleCase.kind}` }),
        tier: 2,
        scopeExpanded: false,
        expectedAffectedOutputIDs: ["out-deriv"],
        usages: [usageEntry(2, "derivation_input", "", roleCase.location, "out-deriv", "Derived clip")],
      }));
      const roleOutput = roleView.byTestID("asset-usage-output-out-deriv");
      expectText(roleOutput, roleCase.enLabel);
      await switchLocale("zh-Hans");
      expectText(roleOutput, roleCase.zhLabel);
      expect(roleOutput.textContent).not.toContain("原图");
      await roleView.unmount();
    }
  });

  test("formats save destinations and folder move dialogs in both locales", async () => {
    setLocaleForTest("en");
    expect(formatSaveDestination("project", [], "")).toBe("Project Library · Root");
    const folder = makeFolder("folder-1", "Characters");
    expect(formatSaveDestination("global", [folder], "folder-1")).toBe("Global Library · Characters");
    await switchLocale("zh-Hans");
    expect(formatSaveDestination("project", [], "")).toBe("项目资源库 · 根目录");
    expect(formatSaveDestination("global", [folder], "folder-1")).toBe("全局资源库 · Characters");
    await switchLocale("en");
    installMygo((method) => {
      if (method === "Library.ListLibrary")
        return {
          folders: [folder],
          asset_items: [{ ...meta, id: "item-1", folder_id: "", kind: "image", name: "Hero" }],
          prompts: [],
          design_sheets: [],
        } satisfies LibrarySnapshot;
      throw new Error(`unexpected call ${method}`);
    });
    const view = await render(<LibraryModal {...modalProps} />);
    await flushMicrotasks(3);
    await click(view.byTestID("library-folder-menu-folder-1"));
    await flushMicrotasks();
    await clickMenuItem("Move to...");
    let moveDialog = view.byTestID("library-move-dialog");
    expectText(moveDialog, "Move Folder", 'Choose a destination for "Characters"', "Root", "Current", "Confirm Move");
    await switchLocale("zh-Hans");
    expectText(moveDialog, "移动文件夹", "为「Characters」选择目标位置", "根目录", "当前位置", "确认移动");
    expect(view.byRole("button", "关闭移动窗口")).not.toBeNull();
    expect(moveDialog.querySelector('[role="listbox"][aria-label="目标文件夹"]')).not.toBeNull();
    await pressKey(moveDialog, "Escape");
    await flushMicrotasks();
    await switchLocale("en");
    await click(view.byTestID("library-item-menu-item-1"));
    await flushMicrotasks();
    await clickMenuItem("Move to...");
    moveDialog = view.byTestID("library-move-dialog");
    expectText(moveDialog, "Move to Folder");
  });
});
