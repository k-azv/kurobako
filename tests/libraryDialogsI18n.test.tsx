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
import type {
  AssetItem,
  AssetMetadata,
  Folder,
  LibrarySnapshot,
  SavedPrompt,
} from "@/mygo";
import { click, flushMicrotasks, pressKey, render } from "./helpers/dom";
import { makeAsset, makeMediaPreview, makeProvider } from "./helpers/factories";
import { registerCleanup } from "./setup";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const meta = { scope: "project", created_at: 0, updated_at: 0 } as const;

function installMygo(handler: (method: string, args: unknown[]) => unknown): void {
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  Object.assign(globalThis, {
    mygo: {
      call: async (method: string, ...args: unknown[]) => handler(method, args),
      on: () => () => {},
    },
  });
}

function makeFolder(id: string, name: string): Folder {
  return { ...meta, id, name };
}

function makePrompt(overrides: Partial<SavedPrompt> = {}): SavedPrompt {
  return {
    ...meta,
    id: "prompt-1",
    name: "My Prompt",
    node_kind: "image",
    provider_id: "provider-1",
    model_id: "",
    input_mode: "reference",
    prompt: [{ type: "text", text: "Neon night" }],
    params_json: JSON.stringify({ duration: 5 }),
    attachments: [],
    ...overrides,
  };
}

function makeTextItem(overrides: Partial<AssetItem> = {}): AssetItem {
  return {
    ...meta,
    id: "text-1",
    kind: "text",
    name: "Notes",
    text_body: "Body copy",
    ...overrides,
  };
}

async function clickMenuItem(text: string): Promise<void> {
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (entry) => entry.textContent?.includes(text),
  );
  if (!item) throw new Error(`menu item ${text} not found`);
  await click(item);
  await flushMicrotasks();
}

describe("library dialogs bilingual rendering and live locale switches", () => {
  test("SaveToLibraryDialog localizes fields, folder creation, and live structured errors", async () => {
    setLocaleForTest("en");
    installMygo((method) => {
      if (method === "Library.ListLibrary") {
        return { folders: [makeFolder("folder-1", "Characters")], asset_items: [], prompts: [] };
      }
      if (method === "Library.SaveProjectAssetToLibrary") {
        throw new Error('kurobako_err:{"code":"folder_not_empty"}');
      }
      throw new Error(`unexpected call ${method}`);
    });
    const view = await render(
      <SaveToLibraryDialog
        open
        projectID="project"
        source={{ kind: "asset", assetID: "asset-1", name: "Shot" }}
        onOpenChange={() => {}}
      />,
    );
    await flushMicrotasks(3);

    const dialog = view.byTestID("save-library-dialog");
    expect(view.byRole("heading", "Save to Library")).not.toBeNull();
    expect(dialog.textContent).toContain("Save as an independent media item");
    expect(dialog.textContent).toContain("Name");
    expect(view.byRole("button", "Close save to library dialog")).not.toBeNull();
    expect(view.byRole("group", "Save scope").textContent).toContain("Project Library");
    expect(view.byTestID("save-library-scope-global").textContent).toBe("Global Library");
    expect(dialog.textContent).toContain("Folder");
    expect(view.byTestID("save-library-folder").textContent).toContain("Root");
    expect(view.byTestID("save-library-folder-create-toggle").textContent).toBe("New Folder");
    expect(view.byTestID("save-library-submit").textContent).toBe("Save");
    expect(view.byRole("button", "Cancel")).not.toBeNull();

    await click(view.byTestID("save-library-folder-create-toggle"));
    expect(
      view.byTestID<HTMLInputElement>("save-library-folder-create-input").placeholder,
    ).toBe("New folder in Root");
    expect(view.byRole("button", "Confirm new folder")).not.toBeNull();
    expect(view.byRole("button", "Cancel new folder")).not.toBeNull();

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(view.byRole("heading", "保存到资源库")).not.toBeNull();
    expect(dialog.textContent).toContain("保存为独立媒体条目");
    expect(dialog.textContent).toContain("名称");
    expect(view.byRole("button", "关闭保存资源库窗口")).not.toBeNull();
    expect(view.byRole("group", "保存范围").textContent).toContain("项目资源库");
    expect(view.byTestID("save-library-scope-global").textContent).toBe("全局资源库");
    expect(dialog.textContent).toContain("文件夹");
    expect(view.byTestID("save-library-folder").textContent).toContain("根目录");
    expect(
      view.byTestID<HTMLInputElement>("save-library-folder-create-input").placeholder,
    ).toBe("在根目录新建文件夹");
    expect(view.byRole("button", "确认新建文件夹")).not.toBeNull();
    await click(view.byRole("button", "取消新建文件夹"));
    expect(view.byTestID("save-library-folder-create-toggle").textContent).toBe("新建文件夹");
    expect(view.byRole("button", "取消")).not.toBeNull();
    expect(view.byTestID("save-library-submit").textContent).toBe("保存");

    await act(async () => {
      setLocaleForTest("en");
    });
    await click(view.byTestID("save-library-submit"));
    await flushMicrotasks(2);
    const alert = view.byTestID("save-library-dialog").querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toBe("Folder is not empty. Move or delete its contents first");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(alert?.textContent).toBe("该文件夹不为空，请先移出或删除其中的内容");
  });

  test("SavePromptDialog localizes metadata preview, attachments, and suggested names live", async () => {
    setLocaleForTest("en");
    const metadata: AssetMetadata = {
      asset_id: "asset-1",
      project_id: "project",
      provider_id: "provider-1",
      model_id: "model-1",
      input_mode: "reference",
      prompt: [{ type: "text", text: "Rainy night" }],
      params_json: JSON.stringify({ duration: "5" }),
      created_at: 0,
      inputs: [
        {
          slot_index: 0,
          role: "reference",
          kind: "image",
          name: "Hero.png",
          input_asset_id: "in-1",
          input_blob_id: "blob-1",
          removed: false,
        },
        {
          slot_index: 1,
          role: "reference",
          kind: "image",
          name: "",
          input_asset_id: "in-2",
          input_blob_id: "blob-2",
          removed: true,
        },
        {
          slot_index: 2,
          role: "reference",
          kind: "video",
          name: "Clip.mp4",
          input_asset_id: "in-3",
          input_blob_id: "",
          removed: false,
        },
        {
          slot_index: 3,
          role: "reference",
          kind: "image",
          name: "",
          input_asset_id: "in-4",
          input_blob_id: "blob-4",
          removed: false,
        },
      ],
    };
    installMygo((method) => {
      if (method === "Library.ListLibrary") {
        return { folders: [], asset_items: [], prompts: [] };
      }
      if (method === "Assets.GetAssetMetadata") return metadata;
      if (method === "Assets.GetMediaPreviews") return {};
      throw new Error(`unexpected call ${method}`);
    });
    const view = await render(
      <SavePromptDialog
        open
        projectID="project"
        sourceNodeID="node-1"
        sourceAssetID="asset-1"
        nodeKind="image"
        onOpenChange={() => {}}
      />,
    );
    await flushMicrotasks(4);

    const dialog = view.byTestID("save-prompt-dialog");
    expect(view.byRole("heading", "Save Prompt")).not.toBeNull();
    expect(dialog.textContent).toContain(
      "Save the prompt, parameters, and selected direct reference images",
    );
    expect(view.byRole("button", "Close save prompt dialog")).not.toBeNull();
    expect(dialog.textContent).toContain("Name");
    expect(view.byTestID<HTMLInputElement>("save-prompt-name").value).toBe("Rainy night");
    expect(dialog.querySelector('[aria-label="Recipe preview"]')).not.toBeNull();
    expect(dialog.textContent).toContain("Reference Generation");
    expect(view.byTestID("save-prompt-preview-text").textContent).toBe("Rainy night");
    expect(dialog.textContent).toContain("duration: 5");
    expect(dialog.textContent).toContain("Reference Images");
    expect(dialog.textContent).toContain("2 selected");
    expect(view.byTestID("save-prompt-attachment-removed-1").textContent).toContain(
      "Historical reference image",
    );
    expect(view.byTestID("save-prompt-attachment-removed-1").textContent).toContain(
      "Reference · Removed (unavailable)",
    );
    expect(view.byTestID("save-prompt-attachment-3").textContent).toContain("Reference image");
    expect(dialog.textContent).toContain(
      "Only selected reference images are saved; video, audio, and text references are excluded",
    );
    expect(view.byTestID("save-prompt-submit").textContent).toBe("Save Prompt");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(view.byRole("heading", "保存提示词")).not.toBeNull();
    expect(dialog.textContent).toContain("保存提示词、参数与勾选的直接参考图片");
    expect(view.byRole("button", "关闭保存提示词窗口")).not.toBeNull();
    expect(dialog.textContent).toContain("名称");
    expect(dialog.querySelector('[aria-label="配方预览"]')).not.toBeNull();
    expect(dialog.textContent).toContain("参考生成");
    expect(dialog.textContent).toContain("参考图片");
    expect(dialog.textContent).toContain("2 张已选");
    expect(view.byTestID("save-prompt-attachment-removed-1").textContent).toContain(
      "历史参考图片",
    );
    expect(view.byTestID("save-prompt-attachment-removed-1").textContent).toContain(
      "参考 · 已移除（不可用）",
    );
    expect(dialog.textContent).toContain(
      "仅保存勾选的参考图片，视频、音频与文本参考不随提示词保存",
    );
    expect(view.byTestID("save-prompt-submit").textContent).toBe("保存提示词");
  });

  test("SavePromptDialog updates suggested names and missing-metadata errors live", async () => {
    setLocaleForTest("en");
    const metadata: AssetMetadata = {
      asset_id: "asset-1",
      project_id: "project",
      provider_id: "provider-1",
      model_id: "model-1",
      input_mode: "reference",
      prompt: [],
      params_json: "{}",
      created_at: 0,
      inputs: [],
    };
    let metadataMode: "empty" | "missing" = "empty";
    installMygo((method) => {
      if (method === "Library.ListLibrary") {
        return { folders: [], asset_items: [], prompts: [] };
      }
      if (method === "Assets.GetAssetMetadata") {
        return metadataMode === "empty" ? metadata : null;
      }
      if (method === "Assets.GetMediaPreviews") return {};
      throw new Error(`unexpected call ${method}`);
    });
    const first = await render(
      <SavePromptDialog
        open
        projectID="project"
        sourceNodeID="node-1"
        sourceAssetID="asset-1"
        nodeKind="image"
        onOpenChange={() => {}}
      />,
    );
    await flushMicrotasks(4);
    expect(first.byTestID<HTMLInputElement>("save-prompt-name").value).toBe("model-1 Prompt");
    expect(first.byTestID("save-prompt-preview-text").textContent).toBe("Empty prompt");
    expect(first.byTestID("save-prompt-dialog").textContent).toContain(
      "This output has no direct reference images",
    );

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    await flushMicrotasks(2);
    expect(first.byTestID<HTMLInputElement>("save-prompt-name").value).toBe("model-1 提示词");
    expect(first.byTestID("save-prompt-preview-text").textContent).toBe("空提示词");
    expect(first.byTestID("save-prompt-dialog").textContent).toContain(
      "该成果没有直接参考图片",
    );
    await first.unmount();

    await act(async () => {
      setLocaleForTest("en");
    });
    metadataMode = "missing";
    const second = await render(
      <SavePromptDialog
        open
        projectID="project"
        sourceNodeID="node-1"
        sourceAssetID="asset-1"
        nodeKind="image"
        onOpenChange={() => {}}
      />,
    );
    await flushMicrotasks(4);
    const alert = second.byTestID("save-prompt-dialog").querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toBe("This output has no generation metadata to save");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(alert?.textContent).toBe("该成果没有可保存的生成信息");
  });

  test("SavedPromptDetailDialog localizes provider states, sections, and fallback copy", async () => {
    setLocaleForTest("en");
    let providersMode: "fail" | "missing" = "fail";
    installMygo((method) => {
      if (method === "Generation.ListProviders") {
        if (providersMode === "fail") throw new Error("provider lookup failed");
        return [makeProvider({ id: "other-provider", name: "Other" })];
      }
      throw new Error(`unexpected call ${method}`);
    });
    const prompt = makePrompt({
      attachments: [
        {
          id: "att-1",
          slot_index: 0,
          role: "reference",
          kind: "image",
          name: "",
          blob_id: "blob-1",
        },
      ],
    });
    const view = await render(
      <SavedPromptDetailDialog prompt={prompt} onOpenChange={() => {}} />,
    );
    await flushMicrotasks(2);
    const dialog = view.byTestID("saved-prompt-detail-dialog");
    expect(dialog.textContent).toContain("Failed to load provider");
    expect(dialog.textContent).not.toContain("Original provider removed");
    expect(dialog.querySelector('[data-testid="saved-prompt-provider-status"]')?.getAttribute("data-warning")).toBeNull();
    expect(dialog.textContent).toContain("Model not recorded");
    expect(dialog.textContent).toContain("Reference Generation");
    expect(dialog.textContent).toContain("Prompt");
    expect(dialog.textContent).toContain("Parameters");
    expect(dialog.textContent).toContain("Reference Images");
    expect(dialog.textContent).toContain("Reference image");
    expect(dialog.textContent).toContain("Reference");
    expect(view.byRole("button", "Close prompt details")).not.toBeNull();
    expect(dialog.textContent).toContain("Copy");
    expect(dialog.textContent).toContain("Close");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(dialog.textContent).toContain("服务商读取失败");
    expect(dialog.textContent).toContain("未记录模型");
    expect(dialog.textContent).toContain("参考生成");
    expect(dialog.textContent).toContain("提示词");
    expect(dialog.textContent).toContain("参数");
    expect(dialog.textContent).toContain("参考图片");
    expect(view.byRole("button", "关闭提示词详情")).not.toBeNull();
    expect(dialog.textContent).toContain("复制");
    expect(dialog.textContent).toContain("关闭");
    await view.unmount();

    await act(async () => {
      setLocaleForTest("en");
    });
    providersMode = "missing";
    const removedView = await render(
      <SavedPromptDetailDialog
        prompt={makePrompt({ prompt: [] })}
        onOpenChange={() => {}}
      />,
    );
    await flushMicrotasks(2);
    const removedDialog = removedView.byTestID("saved-prompt-detail-dialog");
    expect(removedDialog.textContent).toContain(
      "Original provider removed (reselect after applying)",
    );
    expect(
      removedDialog
        .querySelector('[data-testid="saved-prompt-provider-status"]')
        ?.getAttribute("data-warning"),
    ).toBe("true");
    expect(removedDialog.textContent).toContain("Empty prompt");
    const copyButton = Array.from(removedDialog.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Copy",
    );
    expect(copyButton).toBeUndefined();
    expect(removedDialog.querySelector('[data-testid="saved-prompt-detail-text"]')?.textContent).toBe(
      "Empty prompt",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(removedDialog.textContent).toContain("原服务商已移除（应用后需重新选型）");
    expect(removedDialog.textContent).toContain("空提示词");
  });

  test("text preview, delete confirmation, and asset usage dialogs switch locales live", async () => {
    setLocaleForTest("en");
    const copiedTexts: string[] = [];
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });
    registerCleanup(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
      Reflect.deleteProperty(globalThis, "mygo");
    });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Generation.ListProviders") return [];
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    const preview = await render(
      <LibraryTextPreviewDialog item={makeTextItem()} onOpenChange={() => {}} onAddToCanvas={() => {}} />,
    );
    const previewDialog = preview.byTestID("library-text-preview-dialog");
    expect(previewDialog.textContent).toContain("Library text item");
    expect(preview.byRole("button", "Close text preview")).not.toBeNull();
    expect(previewDialog.textContent).toContain("Copy Text");
    expect(previewDialog.textContent).toContain("Close");
    expect(previewDialog.textContent).toContain("Add to Canvas");
    await click(
      Array.from(previewDialog.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Copy Text"),
      )!,
    );
    await flushMicrotasks();
    expect(copiedTexts).toEqual(["Body copy"]);
    expect(previewDialog.textContent).toContain("Copied");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(previewDialog.textContent).toContain("资源库文本条目");
    expect(previewDialog.textContent).toContain("已复制");
    expect(preview.byRole("button", "关闭文本预览")).not.toBeNull();
    expect(previewDialog.textContent).toContain("关闭");
    expect(previewDialog.textContent).toContain("添加到画布");
    await preview.unmount();

    await act(async () => {
      setLocaleForTest("en");
    });
    const emptyPreview = await render(
      <LibraryTextPreviewDialog item={makeTextItem({ name: "", text_body: "" })} onOpenChange={() => {}} />,
    );
    expect(emptyPreview.byTestID("library-text-preview-dialog").textContent).toContain(
      "Script Text",
    );
    expect(emptyPreview.byTestID("library-text-preview-dialog").textContent).toContain(
      "Library text item",
    );
    expect(emptyPreview.byTestID("library-text-preview-dialog").textContent).toContain(
      "Empty script text",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(emptyPreview.byTestID("library-text-preview-dialog").textContent).toContain(
      "剧本文本",
    );
    expect(emptyPreview.byTestID("library-text-preview-dialog").textContent).toContain(
      "资源库文本条目",
    );
    expect(emptyPreview.byTestID("library-text-preview-dialog").textContent).toContain(
      "空剧本文本",
    );
    await emptyPreview.unmount();

    await act(async () => {
      setLocaleForTest("en");
    });
    const deleteView = await render(
      <LibraryDeleteDialog
        pendingDelete={{ kind: "folder", id: "folder-1", name: "Opening shot" }}
        deleting={false}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    const deleteDialog = deleteView.byTestID("library-delete-dialog");
    expect(deleteDialog.textContent).toContain("Delete Empty Folder");
    expect(deleteDialog.textContent).toContain(
      'Delete "Opening shot"? This action cannot be undone',
    );
    expect(deleteView.byRole("button", "Close delete confirmation")).not.toBeNull();
    expect(deleteDialog.textContent).toContain("Cancel");
    expect(deleteView.byTestID("library-delete-confirm").textContent).toBe("Confirm Delete");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(deleteDialog.textContent).toContain("删除空文件夹");
    expect(deleteDialog.textContent).toContain("确认删除「Opening shot」吗？此操作无法撤销");
    expect(deleteView.byRole("button", "关闭删除确认")).not.toBeNull();
    expect(deleteDialog.textContent).toContain("取消");
    expect(deleteView.byTestID("library-delete-confirm").textContent).toBe("确认删除");
    await deleteView.unmount();

    await act(async () => {
      setLocaleForTest("en");
    });
    const locatedNodes = new Map([
      [
        "node-live",
        {
          name: "Camera Node",
          kind: "image" as const,
          media: makeMediaPreview(),
        },
      ],
    ]);
    const tierOne = await render(
      <AssetUsageDialog
        usage={{
          asset: makeAsset({ id: "asset-1", name: "character_ref.png" }),
          tier: 1,
          scopeExpanded: false,
          expectedAffectedOutputIDs: [],
          usages: [
            {
              tier: 1,
              kind: "node_content",
              node_id: "node-missing",
              location: "node_content",
              output_asset_id: "",
              output_name: "",
            },
            {
              tier: 1,
              kind: "generation_task_input",
              node_id: "node-live",
              location: "task_input",
              output_asset_id: "",
              output_name: "",
            },
          ],
        }}
        nodeProjection={locatedNodes}
        onLocateNode={() => {}}
        error=""
        deleting=""
        onClose={() => {}}
        onConfirmDetach={() => {}}
      />,
    );
    const tierOneDialog = tierOne.byTestID("asset-usage-dialog");
    expect(tierOneDialog.textContent).toContain("Cannot delete asset in use");
    expect(tierOneDialog.textContent).toContain("Current node content");
    expect(tierOneDialog.textContent).toContain("Node node-missing");
    expect(tierOneDialog.textContent).toContain(
      "Current node content · Node no longer on canvas",
    );
    expect(tierOneDialog.textContent).toContain("Generation task input · Image Node");
    const locateButton = tierOne.byTestID("asset-usage-node-live");
    expect(locateButton.getAttribute("title")).toBe("Focus node on canvas");
    expect(locateButton.getAttribute("aria-label")).toBe("Focus Camera Node");
    expect(tierOneDialog.textContent).toContain("Got It");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(tierOneDialog.textContent).toContain("无法删除正在使用的素材");
    expect(tierOneDialog.textContent).toContain("当前节点内容");
    expect(tierOneDialog.textContent).toContain("节点 node-missing");
    expect(tierOneDialog.textContent).toContain("当前节点内容 · 该节点已不在当前画布");
    expect(tierOneDialog.textContent).toContain("生成任务输入 · 图片节点");
    expect(locateButton.getAttribute("title")).toBe("定位到画布节点");
    expect(locateButton.getAttribute("aria-label")).toBe("定位到Camera Node");
    expect(tierOneDialog.textContent).toContain("知道了");
    await tierOne.unmount();

    await act(async () => {
      setLocaleForTest("en");
    });
    const tierTwo = await render(
      <AssetUsageDialog
        usage={{
          asset: makeAsset({ id: "asset-2", name: "character_ref.png" }),
          tier: 2,
          scopeExpanded: true,
          expectedAffectedOutputIDs: ["out-1"],
          usages: [
            {
              tier: 2,
              kind: "asset_metadata",
              node_id: "",
              location: "metadata_input:0:reference",
              output_asset_id: "out-1",
              output_name: "Result A",
            },
            {
              tier: 2,
              kind: "asset_metadata",
              node_id: "",
              location: "legacy",
              output_asset_id: "out-1",
              output_name: "Result A",
            },
          ],
        }}
        nodeProjection={new Map()}
        onLocateNode={() => {}}
        error=""
        deleting=""
        onClose={() => {}}
        onConfirmDetach={() => {}}
      />,
    );
    const tierTwoDialog = tierTwo.byTestID("asset-usage-dialog");
    expect(tierTwoDialog.textContent).toContain("Deleting will detach history references");
    expect(tierTwoDialog.textContent).toContain("character_ref.png");
    expect(tierTwoDialog.textContent).toContain(
      "Affected outputs have changed. Review the updated list below before confirming",
    );
    expect(tierTwoDialog.textContent).toContain("Slot 1 · Reference");
    expect(tierTwoDialog.textContent).toContain("History reference");
    expect(tierTwoDialog.textContent).toContain("Detach References & Delete");
    expect(tierTwoDialog.textContent).toContain("Cancel");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(tierTwoDialog.textContent).toContain("删除将解除历史生成参考");
    expect(tierTwoDialog.textContent).toContain("槽位 1 · 参考");
    expect(tierTwoDialog.textContent).toContain("历史生成参考");
    expect(tierTwoDialog.textContent).toContain("解除历史参考关联并彻底删除");
    expect(tierTwoDialog.textContent).toContain("取消");
  });

  test("formats save destinations and folder move dialogs in both locales", async () => {
    setLocaleForTest("en");
    expect(formatSaveDestination("project", [], "")).toBe("Project Library · Root");
    const folder = makeFolder("folder-1", "Characters");
    expect(formatSaveDestination("global", [folder], "folder-1")).toBe(
      "Global Library · Characters",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(formatSaveDestination("project", [], "")).toBe("项目资源库 · 根目录");
    expect(formatSaveDestination("global", [folder], "folder-1")).toBe(
      "全局资源库 · Characters",
    );

    await act(async () => {
      setLocaleForTest("en");
    });
    installMygo((method) => {
      if (method === "Library.ListLibrary") {
        return {
          folders: [folder],
          asset_items: [
            { ...meta, id: "item-1", folder_id: "", kind: "image", name: "Hero" },
          ],
          prompts: [],
        } satisfies LibrarySnapshot;
      }
      throw new Error(`unexpected call ${method}`);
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
    await click(view.byTestID("library-folder-menu-folder-1"));
    await flushMicrotasks();
    await clickMenuItem("Move to...");
    let moveDialog = view.byTestID("library-move-dialog");
    expect(moveDialog.textContent).toContain("Move Folder");
    expect(moveDialog.textContent).toContain('Choose a destination for "Characters"');
    expect(moveDialog.textContent).toContain("Root");
    expect(moveDialog.textContent).toContain("Current");
    expect(moveDialog.textContent).toContain("Cancel");
    expect(moveDialog.textContent).toContain("Confirm Move");
    expect(view.byRole("button", "Close move dialog")).not.toBeNull();
    expect(moveDialog.querySelector('[role="listbox"][aria-label="Destination folders"]')).not.toBeNull();

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(moveDialog.textContent).toContain("移动文件夹");
    expect(moveDialog.textContent).toContain("为「Characters」选择目标位置");
    expect(moveDialog.textContent).toContain("根目录");
    expect(moveDialog.textContent).toContain("当前位置");
    expect(moveDialog.textContent).toContain("取消");
    expect(moveDialog.textContent).toContain("确认移动");
    expect(view.byRole("button", "关闭移动窗口")).not.toBeNull();
    expect(moveDialog.querySelector('[role="listbox"][aria-label="目标文件夹"]')).not.toBeNull();
    await pressKey(moveDialog, "Escape");
    await flushMicrotasks();

    await act(async () => {
      setLocaleForTest("en");
    });
    await click(view.byTestID("library-item-menu-item-1"));
    await flushMicrotasks();
    await clickMenuItem("Move to...");
    moveDialog = view.byTestID("library-move-dialog");
    expect(moveDialog.textContent).toContain("Move to Folder");
  });
});
