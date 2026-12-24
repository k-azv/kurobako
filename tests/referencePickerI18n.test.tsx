import { describe, expect, test } from "bun:test";
import { act } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createAppQueryClient } from "@/api/queries";
import { ReferencePicker } from "@/features/configuration/ReferencePickerPanel";
import { setLocaleForTest } from "@/lib/i18n";
import type { ConfigReferenceAdmission } from "@/mygo";
import { click, render, waitFor } from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

const noop = () => {};

function fullAdmission(): ConfigReferenceAdmission {
  const kind = {
    accepted: true,
    used: 0,
    has_limit: false,
    limit: 0,
    role_available: true,
    default_role: "reference",
  };
  return {
    ready: true,
    kinds: { image: kind, video: kind, audio: kind, text: kind },
  };
}

describe("reference picker bilingual rendering", () => {
  test("dialog, sources, search, and local upload follow live locale switches", async () => {
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Projects.GetCanvas") return { nodes: [] };
        if (method === "Assets.ListProjectAssets") return [];
        if (method === "Library.ListMediaItems") return [];
        return [];
      },
      on: () => () => {},
    };
    const queryClient = createAppQueryClient();
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      queryClient.clear();
    });

    await act(async () => {
      setLocaleForTest("en");
    });
    const view = await render(
      <QueryClientProvider client={queryClient}>
        <ReferencePicker
          open
          projectID="project"
          referenceAdmission={fullAdmission()}
          onOpenChange={noop}
          onChoose={async () => {}}
          onChooseLibraryItem={async () => {}}
          onChoosePath={async () => {}}
        />
      </QueryClientProvider>,
    );
    const dialog = view.byTestID("reference-picker-dialog");
    expect(dialog.textContent).toContain("Add Reference");
    expect(dialog.textContent).toContain(
      "Link a canvas node or add an independent asset from your collections",
    );
    expect(dialog.querySelector('[aria-label="Close reference picker"]')).not.toBeNull();
    expect(dialog.querySelector('[aria-label="Reference sources"]')).not.toBeNull();
    expect(view.byTestID("reference-tab-canvas").textContent).toBe("Canvas Nodes");
    expect(view.byTestID("reference-tab-project").textContent).toBe("Project Assets");
    expect(view.byTestID("reference-tab-library").textContent).toBe("Library");
    expect(view.byTestID("reference-tab-design_sheet").textContent).toBe("Design Sheets");
    expect(view.byTestID("reference-tab-local").textContent).toBe("Local Upload");
    const search = view.byTestID<HTMLInputElement>("reference-search-input");
    expect(search.placeholder).toBe("Search by name");
    expect(document.querySelector(`label[for="${search.id}"]`)?.textContent?.trim()).toBe(
      "Search references",
    );
    await waitFor(
      () => dialog.textContent?.includes("No linkable nodes on canvas") ?? false,
      "empty canvas choices",
    );

    await click(view.byTestID("reference-tab-local"));
    await waitFor(
      () => Boolean(view.queryTestID("reference-local-upload")),
      "local upload available",
    );
    expect(view.byTestID("reference-local-upload").textContent).toContain("Choose Local Media");
    expect(view.byTestID("reference-local-upload").textContent).toContain(
      "Supports Image, Video, and Audio",
    );

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(dialog.textContent).toContain("添加参考素材");
    expect(dialog.textContent).toContain("从画布节点建立节点引用，或从素材集合添加独立素材");
    expect(dialog.querySelector('[aria-label="关闭参考素材窗口"]')).not.toBeNull();
    expect(view.byTestID("reference-tab-canvas").textContent).toBe("画布节点");
    expect(view.byTestID("reference-tab-project").textContent).toBe("本项目素材");
    expect(view.byTestID("reference-tab-library").textContent).toBe("资源库");
    expect(view.byTestID("reference-tab-design_sheet").textContent).toBe("设定卡");
    expect(view.byTestID("reference-tab-local").textContent).toBe("本地上传");
    expect(view.byTestID("reference-local-upload").textContent).toContain("选择本地媒体文件");
    expect(view.byTestID("reference-local-upload").textContent).toContain(
      "支持图片、视频和音频",
    );
    await click(view.byTestID("reference-tab-canvas"));
    const zhSearch = view.byTestID<HTMLInputElement>("reference-search-input");
    expect(zhSearch.placeholder).toBe("按名称搜索");
    expect(document.querySelector(`label[for="${zhSearch.id}"]`)?.textContent?.trim()).toBe(
      "搜索参考素材",
    );
    expect(dialog.textContent).toContain("画布上暂无可引用节点");
  });

  test("updates picker action errors live across locales without exposing raw errors", async () => {
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Projects.GetCanvas") return { nodes: [] };
        if (method === "Assets.ListProjectAssets") return [];
        if (method === "Library.ListMediaItems") return [];
        if (method === "MediaFiles.ChooseMedia") throw new Error("raw picker failure detail");
        return [];
      },
      on: () => () => {},
    };
    const queryClient = createAppQueryClient();
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      queryClient.clear();
    });
    const view = await render(
      <QueryClientProvider client={queryClient}>
        <ReferencePicker
          open
          projectID="project"
          referenceAdmission={fullAdmission()}
          onOpenChange={noop}
          onChoose={async () => {}}
          onChooseLibraryItem={async () => {}}
          onChoosePath={async () => {}}
        />
      </QueryClientProvider>,
    );
    await click(view.byTestID("reference-tab-local"));
    await waitFor(
      () => Boolean(view.queryTestID("reference-local-upload")),
      "local upload available",
    );
    await click(view.byTestID("reference-local-upload"));
    const dialog = view.byTestID("reference-picker-dialog");
    await waitFor(
      () => (dialog.textContent ?? "").includes("读取参考素材失败"),
      "picker error shown",
    );
    expect(dialog.textContent).not.toContain("raw picker failure detail");
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(dialog.textContent).toContain("Failed to load references");
    expect(dialog.textContent).not.toContain("raw picker failure detail");
  });
});
