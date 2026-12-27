import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { LibraryModal } from "@/features/library/LibraryModal";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type {
  Asset,
  AssetItem,
  ChosenLocalMedia,
  CreateDesignSheetInput,
  DesignSheet,
  Folder,
  LibrarySnapshot,
  UpdateDesignSheetInput,
} from "@/mygo";
import { click, flushMicrotasks, pressKey, render, setInput } from "./helpers/dom";
import { makeAsset, makeMediaPreview } from "./helpers/factories";
import { registerCleanup } from "./setup";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const noop = () => {};
const meta = { scope: "project", project_id: "project", created_at: 0, updated_at: 0 } as const;

const sampleFolders: Folder[] = [{ ...meta, id: "folder-1", name: "主角" }];

const sampleProjectAsset: Asset = makeAsset({
  id: "pa-1",
  name: "正视图.png",
  kind: "image",
  status: "ready",
});

const sampleLibraryMedia: AssetItem = {
  ...meta,
  id: "li-1",
  folder_id: "",
  kind: "video",
  name: "步态.mp4",
  blob_id: "blob-vid",
  media: makeMediaPreview({ kind: "video", name: "步态.mp4", media_url: "http://media/vid.mp4" } as never),
};

const sampleSheet: DesignSheet = {
  ...meta,
  id: "ds-1",
  folder_id: "",
  name: "林夏",
  description: "银发红瞳，深蓝水手服外套",
  items: [
    {
      id: "dsi-1",
      item_index: 0,
      kind: "image",
      name: "正视图.png",
      blob_id: "blob-img-1",
      media: makeMediaPreview({ name: "正视图.png", media_url: "http://media/1.png" }),
    },
    {
      id: "dsi-2",
      item_index: 1,
      kind: "image",
      name: "侧视图.png",
      blob_id: "blob-img-2",
      media: makeMediaPreview({ name: "侧视图.png", media_url: "http://media/2.png" }),
    },
    {
      id: "dsi-3",
      item_index: 2,
      kind: "audio",
      name: "声线.wav",
      blob_id: "blob-aud-1",
      media: makeMediaPreview({ name: "声线.wav", media_url: "http://media/1.wav" }),
    },
  ],
};

function installLibraryBackend(handlers: {
  snapshot: () => LibrarySnapshot;
  onCreate?: (input: CreateDesignSheetInput) => DesignSheet;
  onUpdate?: (input: UpdateDesignSheetInput) => DesignSheet;
  onRename?: (id: string, name: string) => DesignSheet;
  onMove?: (id: string, folderID: string) => DesignSheet;
  onDelete?: (id: string) => void;
  onChooseDesignSheetMedia?: () => ChosenLocalMedia;
}) {
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  Object.assign(globalThis, {
    mygo: {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Library.ListLibrary") return handlers.snapshot();
        if (method === "Assets.ListProjectAssets") return [sampleProjectAsset];
        if (method === "Library.ListMediaItems") return [sampleLibraryMedia];
        if (method === "MediaFiles.ChooseDesignSheetMedia") {
          return (
            handlers.onChooseDesignSheetMedia?.() ?? {
              path: "",
              name: "",
              kind: "",
              mime_type: "",
            }
          );
        }
        if (method === "Library.CreateDesignSheet") {
          return handlers.onCreate!(args[0] as CreateDesignSheetInput);
        }
        if (method === "Library.UpdateDesignSheet") {
          return handlers.onUpdate!(args[0] as UpdateDesignSheetInput);
        }
        if (method === "Library.RenameDesignSheet") {
          return handlers.onRename!(args[0] as string, args[1] as string);
        }
        if (method === "Library.MoveDesignSheet") {
          return handlers.onMove!(args[0] as string, args[1] as string);
        }
        if (method === "Library.DeleteDesignSheet") {
          handlers.onDelete!(args[0] as string);
          return undefined;
        }
        throw new Error(`unexpected call: ${method}`);
      },
      on: () => () => {},
    },
  });
}

const baseModalProps: Parameters<typeof LibraryModal>[0] = {
  open: true,
  projectID: "project",
  nodeProjection: new Map(),
  onFocusNode: noop,
  onOpenChange: noop,
  onDropAsset: async () => {},
  onDropLibraryItem: async () => {},
  onDropPrompt: async () => "applied",
  onAddLibraryItem: async () => {},
  onAddProjectAsset: async () => {},
  onApplyPrompt: async () => "applied",
  onPreview: noop,
  onPreviewLibraryItem: noop,
  onSaveAsset: noop,
};

describe("LibraryModal design sheet CRUD integration", () => {
  test("filters design sheets, renders self-explaining card, validates empty shell, creates, edits, moves, and deletes", async () => {
    setLocaleForTest("zh-Hans");
    let sheets: DesignSheet[] = [sampleSheet];
    const recordedCreates: CreateDesignSheetInput[] = [];
    const recordedUpdates: UpdateDesignSheetInput[] = [];
    const recordedMoves: Array<[string, string]> = [];
    const recordedDeletes: string[] = [];

    installLibraryBackend({
      snapshot: () => ({
        folders: sampleFolders,
        asset_items: [],
        prompts: [],
        design_sheets: sheets,
      }),
      onCreate: (input) => {
        recordedCreates.push(input);
        const created: DesignSheet = {
          ...meta,
          id: "ds-2",
          folder_id: input.folder_id,
          name: input.name,
          description: input.description,
          items: input.items.map((item, idx) => ({
            id: `created-item-${idx}`,
            item_index: idx,
            kind: item.kind || "image",
            name: item.name || "",
            blob_id: item.blob_id || `blob-${idx}`,
          })),
        };
        sheets = [...sheets, created];
        return created;
      },
      onUpdate: (input) => {
        recordedUpdates.push(input);
        const updated: DesignSheet = {
          ...sampleSheet,
          name: input.name,
          description: input.description,
          items: input.items.map((item, idx) => ({
            id: `updated-item-${idx}`,
            item_index: idx,
            kind: item.kind || "image",
            name: item.name || "",
            blob_id: item.blob_id || `blob-${idx}`,
          })),
        };
        sheets = sheets.map((sheet) => (sheet.id === input.id ? updated : sheet));
        return updated;
      },
      onMove: (id, folderID) => {
        recordedMoves.push([id, folderID]);
        sheets = sheets.map((sheet) =>
          sheet.id === id ? { ...sheet, folder_id: folderID } : sheet,
        );
        return sheets.find((sheet) => sheet.id === id)!;
      },
      onDelete: (id) => {
        recordedDeletes.push(id);
        sheets = sheets.filter((sheet) => sheet.id !== id);
      },
    });

    const view = await render(<LibraryModal {...baseModalProps} />);
    await flushMicrotasks(4);

    // 筛选页签包含「设定卡」
    expect(view.byTestID("library-item-filter-design-sheets").textContent).toBe("设定卡");
    await click(view.byTestID("library-item-filter-design-sheets"));
    await flushMicrotasks(2);

    // 卡片呈现无多余中点与冗余文字，媒体计数仅显示数量 > 0 的图标+数字
    const card = view.byTestID("library-design-sheet-ds-1");
    expect(card.textContent).toContain("林夏");
    expect(card.textContent).toContain("银发红瞳，深蓝水手服外套");
    expect(card.textContent).not.toContain("·");
    const counts = view.byTestID("library-design-sheet-counts-ds-1");
    expect(counts.textContent).toBe("21");
    expect(counts.querySelector('[data-media-kind="video"]')).toBeNull();

    // 打开原位新建视图并校验空壳拦截
    await click(view.byTestID("library-create-design-sheet"));
    await flushMicrotasks(2);
    expect(view.byTestID("design-sheet-editor")).not.toBeNull();

    await setInput(view.byTestID("design-sheet-name-input"), "雨夜站台");
    await click(view.byTestID("design-sheet-save-submit"));
    await flushMicrotasks(2);
    expect(view.byTestID("design-sheet-editor-error").textContent).toContain(
      "请至少添加一项参考媒体或填写特征描述",
    );
    expect(recordedCreates).toHaveLength(0);

    // 从本项目素材与资源库各添加 1 项并提交创建
    await click(view.byTestID("design-sheet-add-project-asset"));
    await flushMicrotasks(3);
    await click(view.byTestID("design-sheet-pick-asset-pa-1"));
    await click(view.byTestID("design-sheet-add-library-item"));
    await flushMicrotasks(3);
    await click(view.byTestID("design-sheet-pick-library-li-1"));
    await setInput(view.byTestID("design-sheet-description-input"), "潮湿霓虹倒影");
    await click(view.byTestID("design-sheet-save-submit"));
    await flushMicrotasks(4);

    expect(recordedCreates).toHaveLength(1);
    expect(recordedCreates[0]!.items).toEqual([
      { project_asset_id: "pa-1", kind: "image", name: "正视图.png" },
      { library_item_id: "li-1", kind: "video", name: "步态.mp4" },
    ]);
    expect(view.queryTestID("design-sheet-editor")).toBeNull();
    expect(view.byTestID("library-design-sheet-ds-2")).not.toBeNull();

    // 打开编辑视图，移除一项并保存
    await click(view.byTestID("library-design-sheet-menu-ds-1"));
    await flushMicrotasks(2);
    const editItem = Array.from(
      view.byTestID("library-design-sheet-context-menu-ds-1").querySelectorAll('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes("编辑"));
    expect(editItem).toBeDefined();
    await click(editItem!);
    await flushMicrotasks(2);

    expect(view.byTestID("design-sheet-item-count").textContent).toBe("3 / 16");
    const coverTile = view.byTestID("design-sheet-draft-item-existing-dsi-1");
    expect(coverTile.querySelector('[data-testid="design-sheet-cover-badge"]')?.textContent).toBe(
      "封面",
    );
    const secondTile = view.byTestID("design-sheet-draft-item-existing-dsi-2");
    expect(secondTile.querySelector('[data-testid="design-sheet-cover-badge"]')).toBeNull();
    await click(view.byTestID("design-sheet-remove-item-existing-dsi-2"));
    await setInput(view.byTestID("design-sheet-name-input"), "林夏-定妆");
    await click(view.byTestID("design-sheet-save-submit"));
    await flushMicrotasks(4);

    expect(recordedUpdates).toHaveLength(1);
    expect(recordedUpdates[0]!.items).toHaveLength(2);
    expect(recordedUpdates[0]!.items.map((item) => item.blob_id)).toEqual([
      "blob-img-1",
      "blob-aud-1",
    ]);

    // 原位编辑器中按 Escape 仅返回列表而不关闭资源库
    await click(view.byTestID("library-create-design-sheet"));
    await flushMicrotasks(2);
    await pressKey(view.byTestID("design-sheet-name-input"), "Escape");
    await flushMicrotasks(2);
    expect(view.queryTestID("design-sheet-editor")).toBeNull();
    expect(view.byTestID("library-modal")).not.toBeNull();

    // 右键两步确认删除
    await click(view.byTestID("library-design-sheet-menu-ds-2"));
    await flushMicrotasks(2);
    const menuItems = Array.from(
      view.byTestID("library-design-sheet-context-menu-ds-2").querySelectorAll('[role="menuitem"]'),
    );
    const deleteItem = menuItems[menuItems.length - 1]!;
    await click(deleteItem);
    await flushMicrotasks(2);
    await click(deleteItem);
    await flushMicrotasks(4);
    expect(recordedDeletes).toEqual(["ds-2"]);
    expect(view.queryTestID("library-design-sheet-ds-2")).toBeNull();
  });

  test("filters design sheets by name and description, clears search, and previews local file drafts without empty placeholder", async () => {
    setLocaleForTest("zh-Hans");
    const secondSheet: DesignSheet = {
      ...meta,
      id: "ds-2",
      folder_id: "",
      name: "雨夜天台",
      description: "潮湿铁网与霓虹远景",
      items: [],
    };
    const chosenQueue: ChosenLocalMedia[] = [
      {
        path: "/tmp/reference-portrait.png",
        name: "reference-portrait.png",
        kind: "image",
        mime_type: "image/png",
        thumbnail_url: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      },
      {
        path: "/tmp/walk-cycle.mp4",
        name: "walk-cycle.mp4",
        kind: "video",
        mime_type: "video/mp4",
        thumbnail_url: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      },
      {
        path: "/tmp/voice-line.wav",
        name: "voice-line.wav",
        kind: "audio",
        mime_type: "audio/wav",
      },
    ];
    installLibraryBackend({
      snapshot: () => ({
        folders: sampleFolders,
        asset_items: [],
        prompts: [],
        design_sheets: [sampleSheet, secondSheet],
      }),
      onChooseDesignSheetMedia: () =>
        chosenQueue.shift() ?? { path: "", name: "", kind: "", mime_type: "" },
    });

    const view = await render(<LibraryModal {...baseModalProps} />);
    await flushMicrotasks(4);

    await click(view.byTestID("library-item-filter-design-sheets"));
    await flushMicrotasks(2);
    expect(view.byTestID("library-design-sheet-ds-1")).not.toBeNull();
    expect(view.byTestID("library-design-sheet-ds-2")).not.toBeNull();

    // Filter by description keyword
    await setInput(view.byTestID("library-design-sheet-search"), "铁网");
    await flushMicrotasks(2);
    expect(view.queryTestID("library-design-sheet-ds-1")).toBeNull();
    expect(view.byTestID("library-design-sheet-ds-2")).not.toBeNull();

    // No match state
    await setInput(view.byTestID("library-design-sheet-search"), "不存在的关键词");
    await flushMicrotasks(2);
    expect(view.byTestID("library-browser-scroll").textContent).toContain("没有匹配的设定卡");

    // Clear restores all design sheets
    await click(view.byTestID("library-design-sheet-search-clear"));
    await flushMicrotasks(2);
    expect(view.byTestID("library-design-sheet-ds-1")).not.toBeNull();
    expect(view.byTestID("library-design-sheet-ds-2")).not.toBeNull();

    // Local image and video drafts render real thumbnail <img> previews; video adds Film badge; audio falls back cleanly
    await click(view.byTestID("library-create-design-sheet"));
    await flushMicrotasks(2);
    await click(view.byTestID("design-sheet-add-local-file"));
    await flushMicrotasks(3);
    const imageTile = view.byTestID("design-sheet-draft-item-file-1");
    expect(imageTile.textContent).toContain("reference-portrait.png");
    expect(imageTile.textContent).not.toContain("空媒体");
    expect(imageTile.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
    );
    expect(imageTile.querySelector('[data-pending-local-file="true"]')).toBeNull();
    expect(imageTile.querySelector('[data-testid="design-sheet-draft-video-badge"]')).toBeNull();

    await click(view.byTestID("design-sheet-add-local-file"));
    await flushMicrotasks(3);
    const videoTile = view.byTestID("design-sheet-draft-item-file-2");
    expect(videoTile.textContent).toContain("walk-cycle.mp4");
    expect(videoTile.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
    );
    expect(videoTile.querySelector('[data-testid="design-sheet-draft-video-badge"]')).not.toBeNull();

    await click(view.byTestID("design-sheet-add-local-file"));
    await flushMicrotasks(3);
    const audioTile = view.byTestID("design-sheet-draft-item-file-3");
    expect(audioTile.textContent).toContain("voice-line.wav");
    expect(audioTile.textContent).not.toContain("空媒体");
    expect(audioTile.querySelector('[data-pending-local-file="true"]')).not.toBeNull();
    expect(audioTile.querySelector("img")).toBeNull();
  });

  test("protects unsaved design sheet edits across Escape, scope tab switch, and modal close with keep, save-and-leave, and discard", async () => {
    setLocaleForTest("zh-Hans");
    let sheets: DesignSheet[] = [sampleSheet];
    const recordedCreates: CreateDesignSheetInput[] = [];
    const recordedUpdates: UpdateDesignSheetInput[] = [];
    const openChanges: boolean[] = [];

    installLibraryBackend({
      snapshot: () => ({
        folders: sampleFolders,
        asset_items: [],
        prompts: [],
        design_sheets: sheets,
      }),
      onCreate: (input) => {
        recordedCreates.push(input);
        const created: DesignSheet = {
          ...meta,
          id: "ds-saved-from-confirm",
          folder_id: input.folder_id,
          name: input.name,
          description: input.description,
          items: [],
        };
        sheets = [...sheets, created];
        return created;
      },
      onUpdate: (input) => {
        recordedUpdates.push(input);
        return { ...sampleSheet, name: input.name, description: input.description };
      },
    });

    const view = await render(
      <LibraryModal
        {...baseModalProps}
        onOpenChange={(next) => {
          openChanges.push(next);
        }}
      />,
    );
    await flushMicrotasks(4);

    // 1. Create mode: type description only (missing name) -> Escape opens 3-button confirm
    await click(view.byTestID("library-create-design-sheet"));
    await flushMicrotasks(2);
    await setInput(view.byTestID("design-sheet-description-input"), "雨夜霓虹与银色发丝");
    await pressKey(view.byTestID("design-sheet-description-input"), "Escape");
    await flushMicrotasks(2);

    const unsavedDialog = view.byTestID("design-sheet-unsaved-dialog");
    expect(unsavedDialog.textContent).toContain("退出前保存更改？");
    expect(unsavedDialog.textContent).toContain("不保存退出");
    expect(unsavedDialog.textContent).toContain("继续编辑");
    expect(unsavedDialog.textContent).toContain("保存并退出");

    // Keep editing preserves draft
    await click(view.byTestID("design-sheet-unsaved-keep"));
    await flushMicrotasks(2);
    expect(view.queryTestID("design-sheet-unsaved-dialog")).toBeNull();
    expect(view.byTestID<HTMLTextAreaElement>("design-sheet-description-input").value).toBe(
      "雨夜霓虹与银色发丝",
    );

    // Switching scope tab while dirty triggers confirm; Save & Leave with missing name stays in editor with validation error
    await click(view.byTestID("library-tab-global"));
    await flushMicrotasks(2);
    expect(view.byTestID("design-sheet-unsaved-dialog")).not.toBeNull();
    expect(view.byTestID("library-tab-project").getAttribute("aria-selected")).toBe("true");
    await click(view.byTestID("design-sheet-unsaved-save"));
    await flushMicrotasks(2);
    expect(view.queryTestID("design-sheet-unsaved-dialog")).toBeNull();
    expect(view.byTestID("design-sheet-editor-error").textContent).toContain("请输入名称");
    expect(view.byTestID("library-tab-project").getAttribute("aria-selected")).toBe("true");
    expect(recordedCreates).toHaveLength(0);

    // Fill name -> switch scope tab -> Save & Leave persists sheet and completes tab switch
    await setInput(view.byTestID("design-sheet-name-input"), "雨夜定妆");
    await click(view.byTestID("library-tab-global"));
    await flushMicrotasks(2);
    await click(view.byTestID("design-sheet-unsaved-save"));
    await flushMicrotasks(4);
    expect(recordedCreates).toHaveLength(1);
    expect(recordedCreates[0]!.name).toBe("雨夜定妆");
    expect(view.queryTestID("design-sheet-editor")).toBeNull();
    expect(view.byTestID("library-tab-global").getAttribute("aria-selected")).toBe("true");

    // 2. Edit mode: switch back to project, edit existing sheet, click Library close button -> Discard & Leave closes modal without updating
    await click(view.byTestID("library-tab-project"));
    await flushMicrotasks(4);
    await click(view.byTestID("library-item-filter-design-sheets"));
    await flushMicrotasks(2);
    await click(view.byTestID("library-design-sheet-menu-ds-1"));
    await flushMicrotasks(2);
    const editItem = Array.from(
      view.byTestID("library-design-sheet-context-menu-ds-1").querySelectorAll('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes("编辑"));
    await click(editItem!);
    await flushMicrotasks(2);

    await setInput(view.byTestID("design-sheet-description-input"), "临时草稿描述");
    await click(view.byRole("button", "关闭资源库"));
    await flushMicrotasks(2);
    expect(openChanges).toEqual([]);
    const editConfirm = view.byTestID("design-sheet-unsaved-dialog");
    expect(editConfirm.querySelector("strong")?.textContent).toBe("林夏");

    await click(view.byTestID("design-sheet-unsaved-discard"));
    await flushMicrotasks(2);
    expect(recordedUpdates).toHaveLength(0);
    expect(openChanges).toEqual([false]);
  });

  test("Escape from LibraryModal header tab while design sheet is dirty returns to library list without closing modal", async () => {
    setLocaleForTest("zh-Hans");
    const openChanges: boolean[] = [];

    installLibraryBackend({
      snapshot: () => ({
        folders: sampleFolders,
        asset_items: [],
        prompts: [],
        design_sheets: [sampleSheet],
      }),
    });

    const view = await render(
      <LibraryModal
        {...baseModalProps}
        onOpenChange={(next) => {
          openChanges.push(next);
        }}
      />,
    );
    await flushMicrotasks(4);

    await click(view.byTestID("library-create-design-sheet"));
    await flushMicrotasks(2);
    await setInput(view.byTestID("design-sheet-description-input"), "从顶栏按 Esc 仅退出编辑器");

    const projectTab = view.byTestID("library-tab-project");
    projectTab.focus();
    await pressKey(projectTab, "Escape");
    await flushMicrotasks(2);

    expect(view.byTestID("design-sheet-unsaved-dialog")).not.toBeNull();
    await click(view.byTestID("design-sheet-unsaved-discard"));
    await flushMicrotasks(2);

    expect(view.queryTestID("design-sheet-editor")).toBeNull();
    expect(openChanges).toEqual([]);
  });
});
