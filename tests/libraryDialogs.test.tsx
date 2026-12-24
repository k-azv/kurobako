import { describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createAppQueryClient, queryKeys } from "@/api/queries";
import {
  AssetUsageDialog,
  LibraryTextPreviewDialog,
  SavedPromptDetailDialog,
} from "@/features/library/AssetUsageDialog";
import { SavePromptDialog } from "@/features/library/SavePromptDialog";
import { FolderMoveDialog } from "@/features/library/LibraryTreeSidebar";
import { SaveToLibraryDialog } from "@/features/library/SaveToLibraryDialog";
import { archivedPromptTokensFromText } from "@/lib/promptTokens";
import type {
  AssetItem,
  AssetMetadata,
  AssetUsage,
  Folder,
  LibrarySnapshot,
  SavedPrompt,
} from "@/mygo";
import { click, flushMicrotasks, render, setInput } from "./helpers/dom";
import { makeAsset, makeProvider } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

const meta = { scope: "project", created_at: 0, updated_at: 0 } as const;

function makeFolder(id: string, name: string, scope: "project" | "global" = "project"): Folder {
  return {
    id,
    name,
    scope,
    project_id: scope === "project" ? "project" : undefined,
    created_at: 0,
    updated_at: 0,
  };
}

function makePrompt(overrides: Partial<SavedPrompt> = {}): SavedPrompt {
  return {
    ...meta,
    id: "prompt-1",
    name: "提示词 1",
    node_kind: "image",
    provider_id: "provider-1",
    model_id: "model-1",
    input_mode: "generate",
    prompt: archivedPromptTokensFromText("雨夜镜头"),
    params_json: "{}",
    attachments: [],
    ...overrides,
  };
}

describe("SaveToLibraryDialog and SavePromptDialog guards", () => {
  test("SaveToLibraryDialog disables actions until catalog ready, deduplicates folder cache, and isolates sessions", async () => {
    const projectList = Promise.withResolvers<LibrarySnapshot>();
    const globalList = Promise.withResolvers<LibrarySnapshot>();
    const createFolderDeferred = Promise.withResolvers<Folder>();
    const saveDeferred = Promise.withResolvers<AssetItem>();
    const client: QueryClient = createAppQueryClient();
    const savedCalls: AssetItem[] = [];
    const openChanges: boolean[] = [];

    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
      client.clear();
    });

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Library.ListLibrary") {
            return args[0] === "global" ? globalList.promise : projectList.promise;
          }
          if (method === "Library.CreateFolder") {
            return createFolderDeferred.promise;
          }
          if (method === "Library.SaveProjectAssetToLibrary") {
            return saveDeferred.promise;
          }
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    const sourceA = { kind: "asset" as const, assetID: "asset-a", name: "素材 A" };
    const sourceB = { kind: "asset" as const, assetID: "asset-b", name: "素材 B" };
    const view = await render(
      <QueryClientProvider client={client}>
        <SaveToLibraryDialog
          open
          projectID="project"
          source={sourceA}
          onOpenChange={(next) => openChanges.push(next)}
          onSaved={(item) => savedCalls.push(item)}
        />
      </QueryClientProvider>,
    );
    await flushMicrotasks();

    // 目录未就绪时保存与新建目录按钮均禁用
    expect(view.byTestID<HTMLButtonElement>("save-library-submit").disabled).toBe(true);
    expect(
      view.byTestID<HTMLButtonElement>("save-library-folder-create-toggle").disabled,
    ).toBe(true);

    await act(async () => {
      projectList.resolve({ folders: [], asset_items: [], prompts: [], design_sheets: [] });
    });
    await flushMicrotasks(2);
    expect(view.byTestID<HTMLButtonElement>("save-library-submit").disabled).toBe(false);

    // 在 project 范围发起新建目录，期间切换到 global 且模拟事件先写入重复 ID
    await click(view.byTestID("save-library-folder-create-toggle"));
    await setInput(view.byTestID<HTMLInputElement>("save-library-folder-create-input"), "新目录");
    await click(view.byTestID("save-library-folder-create-submit"));

    await click(view.byTestID("save-library-scope-global"));
    expect(view.byTestID<HTMLButtonElement>("save-library-submit").disabled).toBe(true);

    const createdFolder = makeFolder("folder-new", "新目录", "project");
    client.setQueryData<LibrarySnapshot>(queryKeys.library.list("project", "project"), {
      folders: [createdFolder],
      asset_items: [],
      prompts: [],
      design_sheets: [],
    });

    await act(async () => {
      createFolderDeferred.resolve(createdFolder);
    });
    await flushMicrotasks(2);

    const projectCache = client.getQueryData<LibrarySnapshot>(
      queryKeys.library.list("project", "project"),
    );
    expect(projectCache?.folders.filter((folder) => folder.id === "folder-new")).toHaveLength(1);
    expect(view.byTestID("save-library-folder").textContent).toContain("根目录");

    // global 范围失败时禁用保存且提示错误
    await act(async () => {
      globalList.reject(new Error("library: global unavailable"));
      await globalList.promise.catch(() => {});
    });
    await flushMicrotasks(2);
    expect(view.byTestID<HTMLButtonElement>("save-library-submit").disabled).toBe(true);
    expect(view.byTestID("save-library-dialog").textContent).toContain("资源库操作失败");

    // 切回 project 发起保存，中途切换来源，迟到保存响应不得关闭弹窗或触发 onSaved
    await click(view.byTestID("save-library-scope-project"));
    await flushMicrotasks(2);
    await click(view.byTestID("save-library-submit"));
    await view.rerender(
      <QueryClientProvider client={client}>
        <SaveToLibraryDialog
          open
          projectID="project"
          source={sourceB}
          onOpenChange={(next) => openChanges.push(next)}
          onSaved={(item) => savedCalls.push(item)}
        />
      </QueryClientProvider>,
    );
    await flushMicrotasks();

    await act(async () => {
      saveDeferred.resolve({
        id: "saved-a",
        scope: "project",
        project_id: "project",
        kind: "image",
        name: "素材 A",
        created_at: 0,
        updated_at: 0,
      });
    });
    await flushMicrotasks(2);
    expect(savedCalls).toEqual([]);
    expect(openChanges).toEqual([]);
    expect(view.byTestID<HTMLInputElement>("save-library-name").value).toBe("素材 B");
  });

  test("SavePromptDialog blocks submit when library query fails and ignores stale submit after close", async () => {
    const projectList = Promise.withResolvers<LibrarySnapshot>();
    const savePromptDeferred = Promise.withResolvers<SavedPrompt>();
    const metadata: AssetMetadata = {
      asset_id: "asset-1",
      project_id: "project",
      provider_id: "provider-1",
      model_id: "model-1",
      input_mode: "generate",
      prompt: [{ type: "text", text: "城市夜景" }],
      params_json: "{}",
      created_at: 0,
      inputs: [],
    };
    const savedCalls: SavedPrompt[] = [];
    const openChanges: boolean[] = [];

    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Assets.GetAssetMetadata") return metadata;
          if (method === "Library.ListLibrary") return projectList.promise;
          if (method === "Library.SavePromptFromAsset") return savePromptDeferred.promise;
          if (method === "Generation.GetProvidersState") return { status: "ready", providers: [] };
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    const view = await render(
      <SavePromptDialog
        open
        projectID="project"
        sourceNodeID="node-1"
        sourceAssetID="asset-1"
        nodeKind="image"
        onOpenChange={(next) => openChanges.push(next)}
        onSaved={(prompt) => savedCalls.push(prompt)}
      />,
    );
    await flushMicrotasks(2);

    // 元数据已就绪但目录未就绪，禁止提交
    expect(view.byTestID<HTMLButtonElement>("save-prompt-submit").disabled).toBe(true);

    await act(async () => {
      projectList.resolve({ folders: [], asset_items: [], prompts: [], design_sheets: [] });
    });
    await flushMicrotasks(2);
    expect(view.byTestID<HTMLButtonElement>("save-prompt-submit").disabled).toBe(false);

    // 提交保存后关闭窗口，迟到响应不得再调用 onSaved 或 onOpenChange
    await click(view.byTestID("save-prompt-submit"));
    await view.rerender(
      <SavePromptDialog
        open={false}
        projectID="project"
        sourceNodeID="node-1"
        sourceAssetID="asset-1"
        nodeKind="image"
        onOpenChange={(next) => openChanges.push(next)}
        onSaved={(prompt) => savedCalls.push(prompt)}
      />,
    );
    await flushMicrotasks();

    await act(async () => {
      savePromptDeferred.resolve(makePrompt());
    });
    await flushMicrotasks(2);
    expect(savedCalls).toEqual([]);
    expect(openChanges).toEqual([]);
  });

  test("SavePromptDialog keeps submit disabled when catalog succeeds but metadata fails or is null", async () => {
    let mode: "reject" | "null" = "reject";
    let saveCalls = 0;
    const client = createAppQueryClient();
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
      client.clear();
    });

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Assets.GetAssetMetadata") {
            if (mode === "reject") throw new Error("metadata unavailable");
            return null;
          }
          if (method === "Library.ListLibrary") {
            return { folders: [], asset_items: [], prompts: [], design_sheets: [] };
          }
          if (method === "Library.SavePromptFromAsset") {
            saveCalls += 1;
            return makePrompt();
          }
          if (method === "Generation.GetProvidersState") return { status: "ready", providers: [] };
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    for (const currentMode of ["reject", "null"] as const) {
      mode = currentMode;
      const view = await render(
        <QueryClientProvider client={client}>
          <SavePromptDialog
            open
            projectID="project"
            sourceNodeID="node-1"
            sourceAssetID={`asset-${currentMode}`}
            nodeKind="image"
            onOpenChange={() => {}}
          />
        </QueryClientProvider>,
      );
      await flushMicrotasks(3);
      await setInput(view.byTestID<HTMLInputElement>("save-prompt-name"), "手动输入名称");
      const submitButton = view.byTestID<HTMLButtonElement>("save-prompt-submit");
      expect(submitButton.disabled).toBe(true);
      await click(submitButton);
      expect(saveCalls).toBe(0);
      await view.unmount();
    }
  });
});

describe("AssetUsageDialog provider lookup and copy timers", () => {
  test("SavedPromptDetailDialog distinguishes provider query failure from removed provider", async () => {
    let failProviders = true;
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Generation.GetProvidersState") {
            if (failProviders) throw new Error("provider lookup failed");
            return { status: "ready", providers: [makeProvider({ id: "other-provider", name: "其他供应商" })] };
          }
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    const prompt = makePrompt({ provider_id: "missing-provider" });
    const errView = await render(
      <SavedPromptDetailDialog prompt={prompt} onOpenChange={() => {}} />,
    );
    await flushMicrotasks(2);
    const errDlg = errView.byTestID("saved-prompt-detail-dialog");
    expect(errDlg.textContent).toContain("供应商读取失败");
    expect(errDlg.textContent).not.toContain("原供应商已移除");
    expect(errDlg.querySelector('[data-testid="saved-prompt-provider-status"]')?.getAttribute("data-warning")).toBeNull();
    await errView.unmount();

    failProviders = false;
    const removedView = await render(
      <SavedPromptDetailDialog prompt={prompt} onOpenChange={() => {}} />,
    );
    await flushMicrotasks(2);
    const removedDlg = removedView.byTestID("saved-prompt-detail-dialog");
    expect(removedDlg.textContent).toContain("原供应商已移除（应用后需重新选型）");
    expect(removedDlg.querySelector('[data-testid="saved-prompt-provider-status"]')?.getAttribute("data-warning")).toBe("true");
  });

  test("LibraryTextPreviewDialog and SavedPromptDetailDialog clear copy timers on switch and unmount", async () => {
    const clearSpy = spyOn(window, "clearTimeout");
    const clip = { writeText: async () => {} };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clip });
    registerCleanup(() => {
      Reflect.deleteProperty(navigator, "clipboard");
      Reflect.deleteProperty(globalThis, "mygo");
      clearSpy.mockRestore();
    });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Generation.GetProvidersState") return { status: "ready", providers: [] };
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    const textA: AssetItem = {
      ...meta,
      id: "text-a",
      kind: "text",
      name: "文本 A",
      text_body: "第一段正文",
    };
    const textB: AssetItem = {
      ...meta,
      id: "text-b",
      kind: "text",
      name: "文本 B",
      text_body: "第二段正文",
    };
    const textView = await render(
      <LibraryTextPreviewDialog item={textA} onOpenChange={() => {}} />,
    );
    expect(document.querySelector(".markdown-preview")?.className).toContain("select-text");
    await click(
      Array.from(document.querySelectorAll("button")).find((el) =>
        el.textContent?.includes("复制正文"),
      )!,
    );
    await flushMicrotasks();
    expect(document.body.textContent).toContain("已复制");

    const callsBeforeSwitch = clearSpy.mock.calls.length;
    await textView.rerender(<LibraryTextPreviewDialog item={textB} onOpenChange={() => {}} />);
    expect(clearSpy.mock.calls.length).toBeGreaterThan(callsBeforeSwitch);
    await textView.unmount();

    const promptView = await render(
      <SavedPromptDetailDialog prompt={makePrompt()} onOpenChange={() => {}} />,
    );
    await flushMicrotasks();
    await click(
      Array.from(document.querySelectorAll("button")).find((el) =>
        el.textContent?.trim() === "复制",
      )!,
    );
    await flushMicrotasks();
    const callsBeforeUnmount = clearSpy.mock.calls.length;
    await promptView.unmount();
    expect(clearSpy.mock.calls.length).toBeGreaterThan(callsBeforeUnmount);
  });

  test("SavedPromptDetailDialog allows long 120-char provider names to wrap inside the chip", async () => {
    const longProviderName = "超长中文供应商名称测试".repeat(12);
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Generation.GetProvidersState") {
            return { status: "ready", providers: [makeProvider({ id: "provider-long", name: longProviderName })] };
          }
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    const view = await render(
      <SavedPromptDetailDialog
        prompt={makePrompt({ provider_id: "provider-long" })}
        onOpenChange={() => {}}
      />,
    );
    await flushMicrotasks(2);

    const chip = view.byTestID("saved-prompt-provider-status");
    expect(chip.textContent).toBe(longProviderName);
    expect(chip.className).toContain("whitespace-normal");
    expect(chip.className).toContain("wrap-anywhere");
    expect(chip.className).toContain("max-w-full");
    expect(chip.className).not.toContain("whitespace-nowrap");
  });

  test("SavePromptDialog projects pure-ref prompt as readable non-empty preview and suggested name", async () => {
    const client: QueryClient = createAppQueryClient();
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
      client.clear();
    });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Library.ListLibrary") {
            return {
              folders: [],
              asset_items: [],
              prompts: [],
              design_sheets: [],
            } satisfies LibrarySnapshot;
          }
          if (method === "Assets.GetAssetMetadata") {
            return {
              asset_id: "asset-out",
              project_id: "project",
              provider_id: "provider-1",
              model_id: "model-1",
              input_mode: "omni-reference",
              prompt: [{ type: "ref", slot_index: 0, fallback_label: "旧快照" }],
              params_json: "{}",
              created_at: 0,
              inputs: [
                {
                  slot_index: 0,
                  role: "reference",
                  kind: "image",
                  name: "hero-face.png",
                  input_asset_id: "in-1",
                  input_blob_id: "blob-1",
                  removed: false,
                },
              ],
            } satisfies AssetMetadata;
          }
          if (method === "Assets.GetMediaPreviews") return {};
          if (method === "Generation.GetProvidersState") return { status: "ready", providers: [] };
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    const view = await render(
      <QueryClientProvider client={client}>
        <SavePromptDialog
          open
          projectID="project"
          sourceNodeID="node-1"
          sourceAssetID="asset-out"
          nodeKind="image"
          onOpenChange={() => {}}
        />
      </QueryClientProvider>,
    );
    await flushMicrotasks(4);

    expect(view.byTestID("save-prompt-preview-text").textContent).toBe("@hero-face");
    expect(view.byTestID<HTMLInputElement>("save-prompt-name").value).toBe("@hero-face");
    expect(view.byTestID<HTMLButtonElement>("save-prompt-submit").disabled).toBe(false);
  });

  test("SavedPromptDetailDialog projects structured prompt refs and copies readable text", async () => {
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
          if (method === "Generation.GetProvidersState") return { status: "ready", providers: [] };
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });

    const structuredPrompt = makePrompt({
      prompt: [
        { type: "ref", slot_index: 0, fallback_label: "旧名" },
        { type: "text", text: " 搭配 " },
        { type: "ref", slot_index: -1, fallback_label: "未勾选背景" },
      ],
      attachments: [
        {
          id: "att-0",
          slot_index: 0,
          role: "reference",
          kind: "image",
          name: "主角正脸.png",
          blob_id: "blob-0",
        },
      ],
    });
    const view = await render(
      <SavedPromptDetailDialog prompt={structuredPrompt} onOpenChange={() => {}} />,
    );
    await flushMicrotasks(2);

    expect(view.byTestID("saved-prompt-detail-text").textContent).toBe("@主角正脸 搭配 @未勾选背景");
    const copyButton = Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "复制",
    );
    expect(copyButton).toBeTruthy();
    await click(copyButton!);
    await flushMicrotasks();
    expect(copiedTexts).toEqual(["@主角正脸 搭配 @未勾选背景"]);

    // Pure-ref saved prompt also shows copy button and never falls back to 空提示词
    await view.rerender(
      <SavedPromptDetailDialog
        prompt={makePrompt({
          prompt: [{ type: "ref", slot_index: -1, fallback_label: "纯引用角色" }],
          attachments: [],
        })}
        onOpenChange={() => {}}
      />,
    );
    await flushMicrotasks(2);
    expect(view.byTestID("saved-prompt-detail-text").textContent).toBe("@纯引用角色");
    const pureRefCopy = Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "复制",
    );
    expect(pureRefCopy).toBeTruthy();
  });

  test("FolderMoveDialog supports Arrow/End navigation and locks close while busy", async () => {
    const folders = [makeFolder("f1", "Alpha"), makeFolder("f2", "Beta")];
    const confirmed: string[] = [];
    const openChanges: boolean[] = [];
    const props = { open: true, title: "移动文件夹", targetName: "Alpha", folders, currentFolderID: "", onOpenChange: (next: boolean) => openChanges.push(next), onConfirm: async (id: string) => void confirmed.push(id) };
    const view = await render(<FolderMoveDialog {...props} />);
    const listbox = view.byRole("listbox", "目标文件夹");
    for (const [key, expected] of [["ArrowDown", "f1"], ["End", "f2"]] as const) {
      await act(async () => void listbox.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
      expect(view.byTestID(`library-move-option-${expected}`).getAttribute("aria-selected")).toBe("true");
    }
    await act(async () => void listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(confirmed).toEqual(["f2"]);

    await view.rerender(<FolderMoveDialog {...props} busy />);
    await act(async () => void view.byTestID("library-move-dialog").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(openChanges).toEqual([]);
    expect(view.byRole<HTMLButtonElement>("button", "关闭移动窗口").disabled).toBe(true);
    expect(view.byRole<HTMLButtonElement>("button", "取消").disabled).toBe(true);
  });

  test("SavePromptDialog toggles attachment checkbox once, ignores IME Escape, and locks close while saving", async () => {
    const saveDeferred = Promise.withResolvers<SavedPrompt>();
    const openChanges: boolean[] = [];
    const metadata: AssetMetadata = { asset_id: "asset-ime", project_id: "project", provider_id: "provider-1", model_id: "model-1", input_mode: "reference", prompt: [{ type: "text", text: "IME 测试" }], params_json: "{}", created_at: 0, inputs: [{ slot_index: 0, role: "reference", kind: "image", name: "Ref.png", input_asset_id: "in-1", input_blob_id: "blob-1", removed: false }] };
    registerCleanup(() => { Reflect.deleteProperty(globalThis, "mygo"); });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Assets.GetAssetMetadata") return metadata;
          if (method === "Assets.GetMediaPreviews") return {};
          if (method === "Library.ListLibrary")
            return { folders: [], asset_items: [], prompts: [], design_sheets: [] };
          if (method === "Generation.GetProvidersState") return { status: "ready", providers: [] };
          if (method === "Library.SavePromptFromAsset") return saveDeferred.promise;
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });
    const view = await render(<SavePromptDialog open projectID="project" sourceNodeID="node-1" sourceAssetID="asset-ime" nodeKind="image" onOpenChange={(next) => openChanges.push(next)} />);
    await flushMicrotasks(3);
    const checkbox = view.byTestID("save-prompt-attachment-0").querySelector<HTMLElement>('[role="checkbox"]')!;
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    await click(checkbox);
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    await click(checkbox);
    expect(checkbox.getAttribute("aria-checked")).toBe("true");

    const dialog = view.byTestID("save-prompt-dialog");
    await act(async () => void dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true, cancelable: true })));
    expect(openChanges).toEqual([]);
    await click(view.byTestID("save-prompt-submit"));
    await flushMicrotasks();
    await act(async () => void dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(openChanges).toEqual([]);
    expect(view.byRole<HTMLButtonElement>("button", "关闭保存提示词窗口").disabled).toBe(true);
    expect(view.byRole<HTMLButtonElement>("button", "取消").disabled).toBe(true);
    await act(async () => saveDeferred.resolve(makePrompt()));
    await flushMicrotasks(2);
    expect(openChanges).toEqual([false]);
  });

  test("LibraryTextPreviewDialog clears copied state and shows failure alert when clipboard rejects", async () => {
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let shouldFail = false;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          if (shouldFail) throw new Error("clipboard denied");
        },
      },
    });
    registerCleanup(() => {
      if (prevClipboard) Object.defineProperty(navigator, "clipboard", prevClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    });

    const item: AssetItem = {
      ...meta,
      id: "text-item-1",
      kind: "text",
      name: "脚本正文",
      text_body: "测试正文内容",
      blob_id: "blob-text-1",
    };
    const view = await render(
      <LibraryTextPreviewDialog item={item} onOpenChange={() => {}} />,
    );
    const copyButton = view.byRole("button", "复制正文");
    await click(copyButton);
    await flushMicrotasks(2);
    expect(view.byTestID("library-text-preview-dialog").textContent).toContain("已复制");
    expect(view.byTestID("library-text-preview-dialog").querySelector('[role="alert"]')).toBeNull();

    shouldFail = true;
    await click(view.byRole("button", "已复制"));
    await flushMicrotasks(2);
    const dialog = view.byTestID("library-text-preview-dialog");
    expect(dialog.textContent).not.toContain("已复制");
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("复制失败");
  });

  test("AssetUsageDialog distinguishes pure AI, pure derivation, and mixed Tier 2 usages and localizes derivation_input labels", async () => {
    const asset = makeAsset({ id: "src-img", name: "原图.png" });
    const aiUsage: AssetUsage = {
      tier: 2,
      kind: "metadata_input",
      node_id: "",
      output_asset_id: "out-ai",
      output_name: "生成结果.png",
      location: "metadata_input:0:reference",
    };
    const derivationUsage: AssetUsage = {
      tier: 2,
      kind: "derivation_input",
      node_id: "",
      output_asset_id: "out-crop",
      output_name: "裁剪结果.png",
      location: "derivation_input:0:source",
    };
    const malformedDerivationUsage: AssetUsage = {
      tier: 2,
      kind: "derivation_input",
      node_id: "",
      output_asset_id: "out-crop-2",
      output_name: "裁剪结果 2.png",
      location: "derivation_input:unknown",
    };
    const renderTier2 = (usages: AssetUsage[]) => (
      <AssetUsageDialog
        usage={{
          asset,
          tier: 2,
          scopeExpanded: false,
          expectedAffectedOutputIDs: Array.from(
            new Set(usages.map((usage) => usage.output_asset_id)),
          ),
          usages,
        }}
        nodeProjection={new Map()}
        onLocateNode={() => {}}
        error=""
        deleting=""
        onClose={() => {}}
        onConfirmDetach={() => {}}
      />
    );

    const aiView = await render(renderTier2([aiUsage]));
    await flushMicrotasks();
    const aiText = aiView.byTestID("asset-usage-dialog").textContent ?? "";
    expect(aiText).toContain("删除将解除历史生成参考");
    expect(aiText).toContain("历史生成记录");
    expect(aiView.byTestID("confirm-detach-delete").textContent).toContain("解除历史参考关联并彻底删除");
    await aiView.unmount();

    const derivView = await render(renderTier2([derivationUsage, malformedDerivationUsage]));
    await flushMicrotasks();
    const derivText = derivView.byTestID("asset-usage-dialog").textContent ?? "";
    expect(derivText).toContain("删除将解除历史来源关联");
    expect(derivText).toContain("衍生素材保留");
    expect(derivText).not.toContain("历史生成记录");
    expect(derivText).not.toContain("配方");
    expect(derivView.byTestID("asset-usage-output-out-crop").textContent).toContain("原图");
    expect(derivView.byTestID("asset-usage-output-out-crop-2").textContent).toContain("历史来源引用");
    expect(derivView.byTestID("confirm-detach-delete").textContent).toContain("解除历史来源引用并彻底删除");
    await derivView.unmount();

    const mixedView = await render(renderTier2([aiUsage, derivationUsage]));
    await flushMicrotasks();
    const mixedText = mixedView.byTestID("asset-usage-dialog").textContent ?? "";
    expect(mixedText).toContain("删除将解除历史关联");
    expect(mixedText).toContain("生成记录与衍生素材");
    expect(mixedText).toContain("成果、配方与衍生素材保留");
    expect(mixedView.byTestID("confirm-detach-delete").textContent).toContain("解除历史关联并彻底删除");
    await mixedView.unmount();
  });
});
