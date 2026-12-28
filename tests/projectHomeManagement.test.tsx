import { describe, expect, test } from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { App } from "@/App";
import { createAppQueryClient, queryKeys } from "@/api/queries";
import type { Project } from "@/mygo";
import { act } from "react";
import { click, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeProject } from "./helpers/factories";
import { setLocaleForTest } from "@/lib/i18n";
import { registerCleanup } from "./setup";
import { installFakeClock } from "./helpers/fakeTimers";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const activeTestID = () => document.activeElement?.getAttribute("data-testid") ?? null;

const appError = (code: string) =>
  new Error(`kurobako_err:${JSON.stringify({ code })}`);

interface MountOptions {
  deleteProject?: (id: string) => Promise<void> | void;
  duplicateProject?: (id: string, projects: Project[]) => Promise<Project> | Project;
}

async function mountProjectHome(initialProjects: Project[], options: MountOptions = {}) {
  const projects = structuredClone(initialProjects);
  const client = createAppQueryClient();
  const deleteCalls: string[] = [];
  const duplicateCalls: string[] = [];
  const pinCalls: Array<{ id: string; pinned: boolean }> = [];
  let nextProject = 1;
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
    client.clear();
  });
  const find = (id: unknown) => projects.find((item) => item.id === id);
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    "Assets.RegisterMediaOrigin": () => "",
    "Projects.ListProjects": () => structuredClone(projects),
    "Projects.GetProject": (id) => structuredClone(find(id)!),
    "Projects.GetCanvas": (id) => ({ project: find(id), nodes: [] }),
    "Generation.GetProjectTasksSnapshot": () => ({ list_tasks: [], node_latest_tasks: [] }),
    "Projects.RenameProject": (id, name) => {
      const idx = projects.findIndex((item) => item.id === id);
      if (idx < 0) throw appError("project_not_found");
      projects[idx] = { ...projects[idx]!, name: String(name) };
      return structuredClone(projects[idx]!);
    },
    "Projects.SetProjectPinned": (id, pinned) => {
      const idx = projects.findIndex((item) => item.id === id);
      if (idx < 0) throw appError("project_not_found");
      const flag = Boolean(pinned);
      pinCalls.push({ id: String(id), pinned: flag });
      const current = projects[idx]!;
      const next = { ...current };
      if (flag) {
        next.pinned_at = Date.now();
      } else {
        delete next.pinned_at;
      }
      projects[idx] = next;
      return structuredClone(next);
    },
    "Projects.CreateProject": (name) => {
      const created = makeProject({ id: `created-${nextProject++}`, name: String(name) });
      projects.unshift(created);
      return structuredClone(created);
    },
    "Projects.DuplicateProject": async (id) => {
      duplicateCalls.push(String(id));
      if (options.duplicateProject) {
        return structuredClone(await options.duplicateProject(String(id), projects));
      }
      const source = find(id);
      if (!source) throw appError("project_not_found");
      const now = Math.max(Date.now(), ...projects.map((item) => item.updated_at)) + 1;
      const duplicated = makeProject({
        id: `${source.id}-copy-${nextProject++}`,
        name: `${source.name} 副本`,
        node_count: source.node_count,
        asset_count: source.asset_count,
        created_at: now,
        updated_at: now,
      });
      projects.push(duplicated);
      return structuredClone(duplicated);
    },
    "Projects.DeleteProject": async (id) => {
      deleteCalls.push(String(id));
      if (options.deleteProject) {
        await options.deleteProject(String(id));
        return;
      }
      const index = projects.findIndex((item) => item.id === id);
      if (index >= 0) projects.splice(index, 1);
    },
  };
  const call = async (method: string, ...args: unknown[]) => {
    if (!handlers[method]) throw new Error(method);
    return handlers[method](...args);
  };
  Object.assign(globalThis, { mygo: { call, on: () => () => {} } });

  const view = await render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
  const waitID = (id: string) => waitFor(() => Boolean(view.queryTestID(id)), id);
  const tap = (id: string) => click(view.byTestID(id));
  await waitID("project-list");
  const cardIDs = () =>
    [
      ...document.querySelectorAll<HTMLElement>('[data-testid="project-list"] [data-project-card]'),
    ].map((el) => el.dataset.testid?.replace("project-card-", "") ?? "");
  const openCardMenu = async (id: string) => {
    await tap(`project-card-more-${id}`);
    await waitID("project-card-menu");
  };
  const seedProjectCaches = (id: string) => {
    client.setQueryData(queryKeys.projects.detail(id), makeProject({ id }));
    client.setQueryData(queryKeys.projects.summary(id), makeProject({ id }));
    client.setQueryData(queryKeys.tasks.project(id), { list_tasks: [], node_latest_tasks: [] });
    client.setQueryData(queryKeys.library.list("project", id), {
      folders: [],
      asset_items: [],
      prompts: [],
      design_sheets: [],
    });
    client.setQueryData(queryKeys.library.projectAssets(id), []);
    client.setQueryData(queryKeys.library.mediaItems(id), []);
  };
  const seedGlobalLibraryCache = () => {
    const snapshot = { folders: [], asset_items: [], prompts: [], design_sheets: [] };
    client.setQueryData(queryKeys.library.list("global", ""), snapshot);
    return snapshot;
  };
  const sectionCardIDs = (section: "pinned" | "unpinned") =>
    [
      ...document.querySelectorAll<HTMLElement>(
        `[data-testid="project-section-${section}"] [data-project-card]`,
      ),
    ].map((el) => el.dataset.testid?.replace("project-card-", "") ?? "");
  return {
    ...view,
    client,
    projects,
    deleteCalls,
    duplicateCalls,
    pinCalls,
    waitID,
    tap,
    cardIDs,
    sectionCardIDs,
    openCardMenu,
    seedProjectCaches,
    seedGlobalLibraryCache,
  };
}

const alpha = () => makeProject({ id: "alpha", name: "Alpha 街道" });
const beta = () => makeProject({ id: "beta", name: "Beta 站台" });
const gamma = () => makeProject({ id: "gamma", name: "Gamma 片场" });

const menuItemIDs = () =>
  [
    ...document.querySelectorAll<HTMLElement>(
      '[data-testid="project-card-menu"] [role="menuitem"]',
    ),
  ].map((el) => el.dataset.testid);

describe("project card menu and deletion", () => {
  test("opens one shared card menu from the more button, right-click, and keyboard", async () => {
    const home = await mountProjectHome([alpha(), beta()]);
    const card = home.byTestID("project-card-alpha");
    expect(home.queryTestID("rename-project-alpha")).toBeNull();
    const more = home.byTestID("project-card-more-alpha");
    expect(more.tagName).toBe("BUTTON");
    expect(more.getAttribute("title")).toBeNull();
    expect(more.getAttribute("aria-label")).toBe("项目 Alpha 街道 的更多操作");
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(
      card.querySelector("button button, button input, button a, button [role=button]"),
    ).toBeNull();

    await home.openCardMenu("alpha");
    expect(menuItemIDs()).toEqual([
      "project-context-open",
      "project-context-pin",
      "project-context-rename",
      "project-context-duplicate",
      "project-context-delete",
    ]);
    const menu = home.byTestID("project-card-menu");
    expect(menu.textContent).toContain("打开");
    expect(menu.textContent).toContain("置顶");
    expect(home.byTestID("project-context-rename").textContent).toBe("重命名 F2");
    expect(home.byTestID("project-context-rename").querySelector("kbd")?.textContent).toBe("F2");
    expect(menu.textContent).toContain("复制");
    expect(home.byTestID("project-context-delete").textContent).toBe("删除 Del");
    expect(home.byTestID("project-context-delete").querySelector("kbd")?.textContent).toBe("Del");
    expect(home.byTestID("project-context-delete").className).toContain("is-danger");
    expect(menu.querySelector('[role="separator"]')).not.toBeNull();
    await pressKey(document.activeElement!, "Escape");
    await waitFor(() => home.queryTestID("project-card-menu") === null, "menu closed");

    await act(async () => {
      home
        .byTestID("project-card-alpha")
        .dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
        );
    });
    await home.waitID("project-card-menu");
    expect(menuItemIDs()).toEqual([
      "project-context-open",
      "project-context-pin",
      "project-context-rename",
      "project-context-duplicate",
      "project-context-delete",
    ]);
    await pressKey(document.activeElement!, "Escape");
    await waitFor(() => home.queryTestID("project-card-menu") === null, "context menu closed");

    const open = home.byTestID("open-project-alpha");
    await act(async () => open.focus());
    await pressKey(open, "F10", { shiftKey: true });
    await home.waitID("project-card-menu");
    expect(menuItemIDs()).toEqual([
      "project-context-open",
      "project-context-pin",
      "project-context-rename",
      "project-context-duplicate",
      "project-context-delete",
    ]);
  });

  test("confirms deletion with scope details and evicts project caches while preserving global library", async () => {
    const home = await mountProjectHome([alpha(), beta(), gamma()]);
    home.seedProjectCaches("alpha");
    const globalSnapshot = home.seedGlobalLibraryCache();
    await home.openCardMenu("alpha");
    await home.tap("project-context-delete");
    await home.waitID("delete-project-dialog");
    const dialog = home.byTestID("delete-project-dialog");
    expect(dialog.textContent).toContain("永久删除项目？");
    expect(dialog.textContent).toContain("此操作无法撤销");
    expect(dialog.textContent).toContain("Alpha 街道");
    expect(dialog.querySelector("strong")?.textContent).toBe("Alpha 街道");
    expect(dialog.textContent).toContain("画布");
    expect(dialog.textContent).toContain("节点");
    expect(dialog.textContent).toContain("本项目素材");
    expect(dialog.textContent).toContain("项目资源库");
    expect(dialog.textContent).toContain("已存入全局资源库的素材、提示词与设定卡将保留");
    expect(home.byTestID("delete-project-global-note").textContent).toContain("设定卡");
    const confirm = home.byTestID("delete-project-confirm");
    expect(confirm.textContent).toContain("永久删除");

    await home.tap("delete-project-confirm");
    await waitFor(() => home.queryTestID("delete-project-dialog") === null, "dialog closed");
    await waitFor(() => home.cardIDs().join(",") === "beta,gamma", "alpha removed");
    expect(home.deleteCalls).toEqual(["alpha"]);
    expect(home.client.getQueryData(queryKeys.projects.detail("alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.projects.summary("alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.tasks.project("alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.library.list("project", "alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.library.projectAssets("alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.library.mediaItems("alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.library.list("global", ""))).toEqual(globalSnapshot);
    await waitFor(() => activeTestID() === "open-project-beta", "focus next card");
  });

  test("blocks deletion when active tasks remain and opens the project without evicting caches", async () => {
    const home = await mountProjectHome([alpha(), beta()], {
      deleteProject: async () => {
        throw appError("project_has_active_tasks");
      },
    });
    home.seedProjectCaches("alpha");
    const globalSnapshot = home.seedGlobalLibraryCache();
    await home.openCardMenu("alpha");
    await home.tap("project-context-delete");
    await home.waitID("delete-project-dialog");
    await home.tap("delete-project-confirm");
    await home.waitID("delete-project-blocked");
    expect(home.byTestID("delete-project-blocked").textContent).toContain(
      "项目仍有关联的未终结任务",
    );
    expect(home.queryTestID("delete-project-confirm")).toBeNull();
    expect(home.queryTestID("delete-project-dialog")).not.toBeNull();
    expect(home.deleteCalls).toEqual(["alpha"]);
    expect(home.byTestID("delete-project-open").textContent).toContain("打开项目");

    await home.tap("delete-project-open");
    await home.waitID("workspace");
    expect(home.queryTestID("delete-project-dialog")).toBeNull();
    expect(home.client.getQueryData(queryKeys.projects.summary("alpha"))).not.toBeUndefined();
    expect(home.client.getQueryData(queryKeys.tasks.project("alpha"))).toEqual({
      list_tasks: [],
      node_latest_tasks: [],
    });
    expect(
      home.client.getQueryData(queryKeys.library.list("project", "alpha")),
    ).not.toBeUndefined();
    expect(home.client.getQueryData(queryKeys.library.list("global", ""))).toEqual(globalSnapshot);
  });

  test("treats reclaim failure as deleted, shows a dismissible warning banner, and restores focus", async () => {
    const home = await mountProjectHome([alpha(), beta()], {
      deleteProject: () => {
        throw appError("project_reclaim_failed");
      },
    });
    home.seedProjectCaches("alpha");
    const globalSnapshot = home.seedGlobalLibraryCache();
    await home.openCardMenu("alpha");
    await home.tap("project-context-delete");
    await home.waitID("delete-project-dialog");
    await home.tap("delete-project-confirm");
    await waitFor(() => home.queryTestID("delete-project-dialog") === null, "dialog closed");
    await waitFor(() => home.cardIDs().join(",") === "beta", "alpha removed");
    const banner = home.byTestID("project-reclaim-warning");
    expect(banner.textContent).toContain("项目已删除，但部分文件未清理完成");
    expect(home.deleteCalls).toEqual(["alpha"]);
    expect(home.client.getQueryData(queryKeys.projects.detail("alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.projects.summary("alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.tasks.project("alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.library.list("project", "alpha"))).toBeUndefined();
    expect(home.client.getQueryData(queryKeys.library.list("global", ""))).toEqual(globalSnapshot);
    await waitFor(() => activeTestID() === "open-project-beta", "focus next card");
    await home.tap("project-reclaim-warning-dismiss");
    expect(home.queryTestID("project-reclaim-warning")).toBeNull();
  });

  test("restores focus to the previous card or search input when no next card remains", async () => {
    const home = await mountProjectHome([alpha(), beta()]);
    await home.openCardMenu("beta");
    await home.tap("project-context-delete");
    await home.waitID("delete-project-dialog");
    await home.tap("delete-project-confirm");
    await waitFor(() => home.cardIDs().join(",") === "alpha", "beta removed");
    await waitFor(() => activeTestID() === "open-project-alpha", "focus previous card");

    await home.openCardMenu("alpha");
    await home.tap("project-context-delete");
    await home.waitID("delete-project-dialog");
    await home.tap("delete-project-confirm");
    await waitFor(() => home.cardIDs().length === 0, "alpha removed");
    await waitFor(() => activeTestID() === "project-search-input", "focus search input");
  });

  test("keeps the dialog open with a localized fallback error and allows retry", async () => {
    let attempts = 0;
    const home = await mountProjectHome([alpha()], {
      deleteProject: () => {
        attempts += 1;
        throw new Error("disk full raw upstream");
      },
    });
    await home.openCardMenu("alpha");
    await home.tap("project-context-delete");
    await home.waitID("delete-project-dialog");
    await home.tap("delete-project-confirm");
    await home.waitID("delete-project-error");
    const error = home.byTestID("delete-project-error");
    expect(error.textContent).toContain("操作失败，请重试");
    expect(error.textContent).not.toContain("disk full raw upstream");
    expect(home.queryTestID("delete-project-dialog")).not.toBeNull();
    expect(home.cardIDs().join(",")).toBe("alpha");
    expect(home.byTestID<HTMLButtonElement>("delete-project-confirm").disabled).toBe(false);
    expect(attempts).toBe(1);
  });

  test("locks closing and cancelling while submitting so deletion and reclaim failure complete cleanly", async () => {
    const gates: Array<{ id: string; deferred: ReturnType<typeof Promise.withResolvers<void>> }> = [];
    const home = await mountProjectHome([alpha(), beta(), gamma()], {
      deleteProject: (id) => {
        const deferred = Promise.withResolvers<void>();
        gates.push({ id, deferred });
        return deferred.promise;
      },
    });
    const assertLocked = async (projectName: string) => {
      const dialog = home.byTestID("delete-project-dialog");
      const closeButton = dialog.querySelector<HTMLButtonElement>(
        'button[aria-label="关闭删除项目弹窗"]',
      );
      if (!closeButton) throw new Error("delete dialog close button missing");
      expect(home.byTestID<HTMLButtonElement>("delete-project-confirm").disabled).toBe(true);
      expect(home.byTestID<HTMLButtonElement>("delete-project-cancel").disabled).toBe(true);
      expect(closeButton.disabled).toBe(true);
      await home.tap("delete-project-cancel");
      await click(closeButton);
      await pressKey(dialog, "Escape");
      await flushMicrotasks(2);
      expect(home.queryTestID("delete-project-dialog")?.textContent).toContain(projectName);
    };

    await home.openCardMenu("alpha");
    await home.tap("project-context-delete");
    await home.waitID("delete-project-dialog");
    await home.tap("delete-project-confirm");
    await waitFor(() => gates.length === 1, "alpha delete started");
    await assertLocked("Alpha 街道");

    await act(async () => {
      gates[0]!.deferred.resolve();
      await Promise.resolve();
    });
    await waitFor(() => home.queryTestID("delete-project-dialog") === null, "alpha dialog closed");
    await waitFor(() => home.cardIDs().join(",") === "beta,gamma", "alpha removed");
    expect(home.queryTestID("project-reclaim-warning")).toBeNull();
    await waitFor(() => activeTestID() === "open-project-beta", "focus next card");

    await home.openCardMenu("beta");
    await home.tap("project-context-delete");
    await home.waitID("delete-project-dialog");
    await home.tap("delete-project-confirm");
    await waitFor(() => gates.length === 2, "beta delete started");
    await assertLocked("Beta 站台");

    await act(async () => {
      gates[1]!.deferred.reject(appError("project_reclaim_failed"));
      await gates[1]!.deferred.promise.catch(() => {});
    });
    await waitFor(() => home.queryTestID("delete-project-dialog") === null, "beta dialog closed");
    await waitFor(() => home.cardIDs().join(",") === "gamma", "beta removed after reclaim failure");
    expect(home.byTestID("project-reclaim-warning").textContent).toContain(
      "项目已删除，但部分文件未清理完成",
    );
    await waitFor(() => activeTestID() === "open-project-gamma", "focus remaining card");
  });

  test("focuses and selects search with Cmd/Ctrl+K and slash outside inputs and overlays", async () => {
    const home = await mountProjectHome([alpha(), beta()]);
    const search = home.byTestID<HTMLInputElement>("project-search-input");
    await setInput(search, "Alpha");
    const open = home.byTestID("open-project-alpha");

    await act(async () => open.focus());
    let event!: KeyboardEvent;
    await act(async () => {
      event = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
      open.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search);
    expect([search.selectionStart, search.selectionEnd]).toEqual([0, 5]);

    await act(async () => open.focus());
    await pressKey(open, "k", { ctrlKey: true });
    expect(document.activeElement).toBe(search);
    expect([search.selectionStart, search.selectionEnd]).toEqual([0, 5]);

    await act(async () => open.focus());
    await pressKey(open, "k", { metaKey: true });
    expect(document.activeElement).toBe(search);

    const inputEvent = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      search.dispatchEvent(inputEvent);
    });
    expect(inputEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(search);

    await home.tap("new-project-button");
    await home.waitID("create-project-dialog");
    const close = home
      .byTestID("create-project-dialog")
      .querySelector<HTMLButtonElement>('button[aria-label="关闭新建项目"]');
    if (!close) throw new Error("create dialog close button missing");
    await act(async () => close.focus());
    const overlayEvent = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      close.dispatchEvent(overlayEvent);
    });
    expect(overlayEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(close);
  });

  test("handles F2 rename and Delete confirmation on focused cards while ignoring Backspace and input keys", async () => {
    const home = await mountProjectHome([alpha(), beta()]);
    const open = home.byTestID("open-project-alpha");
    await act(async () => open.focus());
    await pressKey(open, "F2");
    await home.waitID("rename-project-input-alpha");
    const input = home.byTestID<HTMLInputElement>("rename-project-input-alpha");
    expect(document.activeElement).toBe(input);

    await pressKey(input, "Delete");
    expect(home.queryTestID("delete-project-dialog")).toBeNull();
    await pressKey(input, "Backspace");
    expect(home.queryTestID("delete-project-dialog")).toBeNull();
    await pressKey(input, "Escape");
    await waitFor(() => home.queryTestID("rename-project-input-alpha") === null, "rename cancelled");
    await waitFor(() => activeTestID() === "open-project-alpha", "focus restored to card");

    await pressKey(open, "Backspace");
    expect(home.queryTestID("delete-project-dialog")).toBeNull();

    await pressKey(open, "Delete");
    await home.waitID("delete-project-dialog");
    expect(home.byTestID("delete-project-dialog").textContent).toContain("Alpha 街道");
    await home.tap("delete-project-cancel");
    await waitFor(() => home.queryTestID("delete-project-dialog") === null, "delete dialog closed");

    await act(async () => open.focus());
    await pressKey(open, "ContextMenu");
    await waitFor(
      () =>
        home.queryTestID("project-card-menu") !== null &&
        document.activeElement?.getAttribute("data-testid") === "project-context-open",
      "context menu keyboard focus",
    );
    await pressKey(document.activeElement!, "Escape");
    await waitFor(() => home.queryTestID("project-card-menu") === null, "menu closed");

    await act(async () => open.focus());
    await pressKey(open, "F10", { shiftKey: true });
    await waitFor(
      () =>
        home.queryTestID("project-card-menu") !== null &&
        document.activeElement?.getAttribute("data-testid") === "project-context-open",
      "shift F10 menu keyboard focus",
    );
    await pressKey(document.activeElement!, "Escape");
    await waitFor(() => home.queryTestID("project-card-menu") === null, "shift F10 menu closed");
  });
});

describe("project pinning and sections", () => {
  test("toggles pin from the card button and menu and updates section headers across filters and locales", async () => {
    const initialUpdatedAt = 1_700_000_123_000;
    const home = await mountProjectHome([
      makeProject({ id: "alpha", name: "Alpha 街道", updated_at: initialUpdatedAt }),
      makeProject({ id: "beta", name: "Beta 站台", updated_at: initialUpdatedAt + 1000 }),
      makeProject({ id: "gamma", name: "Gamma 片场", updated_at: initialUpdatedAt + 2000 }),
    ]);

    expect(home.queryTestID("project-section-pinned")).toBeNull();
    expect(home.queryTestID("project-section-all-heading")).toBeNull();
    expect(home.cardIDs()).toEqual(["gamma", "beta", "alpha"]);
    expect(home.byTestID("project-card-pin-alpha").getAttribute("aria-pressed")).toBe("false");
    expect(home.byTestID("project-card-pin-alpha").className).toContain("opacity-0");

    await home.tap("project-card-pin-alpha");
    await waitFor(() => home.queryTestID("project-section-pinned") !== null, "pinned section shown");
    expect(home.pinCalls).toEqual([{ id: "alpha", pinned: true }]);
    expect(home.projects.find((item) => item.id === "alpha")?.updated_at).toBe(initialUpdatedAt);
    expect(home.byTestID("project-section-pinned-heading").textContent).toBe("已置顶");
    expect(home.byTestID("project-section-all-heading").textContent).toBe("全部项目");
    expect(home.sectionCardIDs("pinned")).toEqual(["alpha"]);
    expect(home.sectionCardIDs("unpinned")).toEqual(["gamma", "beta"]);
    expect(home.cardIDs()).toEqual(["alpha", "gamma", "beta"]);
    expect(home.byTestID("project-card-pin-alpha").getAttribute("aria-pressed")).toBe("true");
    expect(home.byTestID("project-card-pin-alpha").className).not.toContain("opacity-0");
    await waitFor(() => activeTestID() === "project-card-pin-alpha", "pin button focus preserved");

    const search = home.byTestID<HTMLInputElement>("project-search-input");
    await setInput(search, "Beta");
    expect(home.queryTestID("project-section-pinned")).toBeNull();
    expect(home.queryTestID("project-section-all-heading")).toBeNull();
    expect(home.sectionCardIDs("unpinned")).toEqual(["beta"]);

    await setInput(search, "Alpha");
    expect(home.byTestID("project-section-pinned-heading").textContent).toBe("已置顶");
    expect(home.queryTestID("project-section-unpinned")).toBeNull();
    expect(home.queryTestID("project-section-all-heading")).toBeNull();
    expect(home.sectionCardIDs("pinned")).toEqual(["alpha"]);

    await setInput(search, "不存在");
    expect(home.queryTestID("project-section-pinned")).toBeNull();
    expect(home.queryTestID("project-section-unpinned")).toBeNull();
    expect(home.queryTestID("project-filter-empty")).not.toBeNull();

    await setInput(search, "");
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(home.byTestID("project-section-pinned-heading").textContent).toBe("Pinned");
    expect(home.byTestID("project-section-all-heading").textContent).toBe("All Projects");
    expect(home.byTestID("project-card-pin-alpha").getAttribute("aria-label")).toBe(
      "Unpin project Alpha 街道",
    );
    expect(home.byTestID("project-card-pin-beta").getAttribute("aria-label")).toBe(
      "Pin project Beta 站台",
    );

    await home.openCardMenu("alpha");
    expect(home.byTestID("project-context-pin").textContent).toContain("Unpin");
    await home.tap("project-context-pin");
    await waitFor(() => home.queryTestID("project-section-pinned") === null, "unpinned section hidden");
    expect(home.pinCalls).toEqual([
      { id: "alpha", pinned: true },
      { id: "alpha", pinned: false },
    ]);
    expect(home.queryTestID("project-section-all-heading")).toBeNull();
    expect(home.cardIDs()).toEqual(["gamma", "beta", "alpha"]);
    expect(home.projects.find((item) => item.id === "alpha")?.updated_at).toBe(initialUpdatedAt);
  });

  test("sorts multiple pinned and unpinned projects by the active sort mode", async () => {
    const home = await mountProjectHome([
      makeProject({ id: "ep10", name: "EP10", created_at: 1000, updated_at: 4000, pinned_at: 90 }),
      makeProject({ id: "ep2", name: "EP2", created_at: 3000, updated_at: 2000, pinned_at: 100 }),
      makeProject({ id: "ep1", name: "EP1", created_at: 2000, updated_at: 3000 }),
      makeProject({ id: "ep3", name: "EP3", created_at: 4000, updated_at: 1000 }),
    ]);

    expect(home.sectionCardIDs("pinned")).toEqual(["ep10", "ep2"]);
    expect(home.sectionCardIDs("unpinned")).toEqual(["ep1", "ep3"]);

    await home.tap("project-sort-trigger");
    await home.waitID("project-sort-popup");
    await home.tap("project-sort-option-created");
    await waitFor(
      () =>
        home.sectionCardIDs("pinned").join(",") === "ep2,ep10" &&
        home.sectionCardIDs("unpinned").join(",") === "ep3,ep1",
      "created order inside both sections",
    );

    await home.tap("project-sort-trigger");
    await home.waitID("project-sort-popup");
    await home.tap("project-sort-option-name");
    await waitFor(
      () =>
        home.sectionCardIDs("pinned").join(",") === "ep2,ep10" &&
        home.sectionCardIDs("unpinned").join(",") === "ep1,ep3",
      "natural name order inside both sections",
    );
  });

  test("recalculates sections and moves focus across the section boundary when deleting a pinned project", async () => {
    const home = await mountProjectHome([
      makeProject({ id: "alpha", name: "Alpha 街道", updated_at: 100, pinned_at: 500 }),
      makeProject({ id: "beta", name: "Beta 站台", updated_at: 200 }),
    ]);
    expect(home.sectionCardIDs("pinned")).toEqual(["alpha"]);
    expect(home.sectionCardIDs("unpinned")).toEqual(["beta"]);

    await home.openCardMenu("alpha");
    await home.tap("project-context-delete");
    await home.waitID("delete-project-dialog");
    await home.tap("delete-project-confirm");
    await waitFor(() => home.queryTestID("delete-project-dialog") === null, "dialog closed");
    await waitFor(() => home.queryTestID("project-section-pinned") === null, "pinned section cleared");
    expect(home.queryTestID("project-section-all-heading")).toBeNull();
    expect(home.cardIDs()).toEqual(["beta"]);
    await waitFor(() => activeTestID() === "open-project-beta", "focus moves to first unpinned card");
  });
});

describe("project duplication and toast", () => {
  test("duplicates a pinned project without a modal, keeps clone unpinned, focuses it, and opens it via the bottom toast", async () => {
    const home = await mountProjectHome([
      makeProject({ id: "alpha", name: "Alpha 街道", updated_at: 1000, pinned_at: 5000 }),
      makeProject({ id: "beta", name: "Beta 站台", updated_at: 2000 }),
    ]);

    await home.openCardMenu("alpha");
    await home.tap("project-context-duplicate");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await home.waitID("project-card-alpha-copy-1");
    expect(home.duplicateCalls).toEqual(["alpha"]);
    expect(home.sectionCardIDs("pinned")).toEqual(["alpha"]);
    expect(home.sectionCardIDs("unpinned")).toEqual(["alpha-copy-1", "beta"]);
    expect(home.queryTestID("workspace")).toBeNull();
    await waitFor(() => activeTestID() === "open-project-alpha-copy-1", "focus new duplicate card");

    const toast = await home.waitID("project-duplicate-toast").then(() =>
      home.byTestID("project-duplicate-toast"),
    );
    expect(toast.getAttribute("role")).toBe("status");
    expect(toast.textContent).toContain("Alpha 街道 副本");
    expect(home.byTestID("project-duplicate-toast-open").textContent).toContain("打开");

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(toast.textContent).toContain('Duplicated as "Alpha 街道 副本"');
    expect(home.byTestID("project-duplicate-toast-open").textContent).toContain("Open");

    await home.tap("project-duplicate-toast-open");
    await home.waitID("workspace");
    expect(home.queryTestID("project-duplicate-toast")).toBeNull();

    await home.tap("back-to-projects");
    await home.waitID("project-list");
    expect(home.queryTestID("project-duplicate-toast")).toBeNull();

    await act(async () => {
      home
        .byTestID("project-card-beta")
        .dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
        );
    });
    await home.waitID("project-card-menu");
    expect(home.byTestID("project-context-duplicate").textContent).toContain("Duplicate");
    await home.tap("project-context-duplicate");
    await home.waitID("project-card-beta-copy-2");
    await home.waitID("project-duplicate-toast");
    await home.tap("project-duplicate-toast-dismiss");
    expect(home.queryTestID("project-duplicate-toast")).toBeNull();
  });

  test("uses the current time for a freshly duplicated project between 60-second relative-time ticks", async () => {
    const clock = installFakeClock();
    const mountedAt = Date.now();
    const home = await mountProjectHome(
      [makeProject({ id: "alpha", name: "Alpha 街道", updated_at: mountedAt - 60_000 })],
      {
        duplicateProject: (id, projects) => {
          const duplicated = makeProject({
            id: `${id}-copy`,
            name: "Alpha 街道 副本",
            created_at: mountedAt + 30_000,
            updated_at: mountedAt + 30_000,
          });
          projects.push(duplicated);
          return duplicated;
        },
      },
    );

    await clock.advance(30_000);
    await home.openCardMenu("alpha");
    await home.tap("project-context-duplicate");
    await home.waitID("project-card-alpha-copy");
    const updated = home
      .byTestID("project-card-alpha-copy")
      .querySelector<HTMLElement>('[data-testid="project-card-updated"]');
    expect(updated?.textContent).toContain("现在");
    expect(updated?.textContent).not.toContain("后");
    expect(updated?.textContent).not.toContain("in ");
  });

  test("guards against duplicate concurrent submissions while a project is being duplicated", async () => {
    const deferred = Promise.withResolvers<Project>();
    const home = await mountProjectHome(
      [makeProject({ id: "alpha", name: "Alpha 街道", updated_at: 1000 })],
      {
        duplicateProject: () => deferred.promise,
      },
    );

    await home.openCardMenu("alpha");
    await home.tap("project-context-duplicate");
    await waitFor(() => home.duplicateCalls.length === 1, "first duplicate started");

    await home.openCardMenu("alpha");
    const dupItem = home.byTestID("project-context-duplicate");
    expect(
      dupItem.hasAttribute("data-disabled") || dupItem.getAttribute("aria-disabled") === "true",
    ).toBe(true);
    await act(async () => {
      dupItem.click();
    });
    expect(home.duplicateCalls).toEqual(["alpha"]);
    await pressKey(document.activeElement!, "Escape");
    await waitFor(() => home.queryTestID("project-card-menu") === null, "menu closed");

    const created = makeProject({
      id: "alpha-copy-1",
      name: "Alpha 街道 副本",
      updated_at: 2000,
    });
    home.projects.push(created);
    await act(async () => {
      deferred.resolve(created);
      await Promise.resolve();
    });
    await home.waitID("project-card-alpha-copy-1");
    await home.openCardMenu("alpha");
    const reenabled = home.byTestID("project-context-duplicate");
    expect(
      reenabled.hasAttribute("data-disabled") || reenabled.getAttribute("aria-disabled") === "true",
    ).toBe(false);
  });

  test("auto-clears search and focuses the clone when truncation drops the search term, and keeps matching search", async () => {
    const longSource = `${"A".repeat(110)} TAIL`;
    const truncatedClone = `${"A".repeat(110)}... 副本`;
    const home = await mountProjectHome(
      [
        makeProject({ id: "long", name: longSource, updated_at: 1000 }),
        makeProject({ id: "alpha", name: "Alpha 街道", updated_at: 500 }),
      ],
      {
        duplicateProject: (id, projects) => {
          const source = projects.find((item) => item.id === id)!;
          const now = 2000;
          const dup = makeProject({
            id: `${id}-copy`,
            name: id === "long" ? truncatedClone : `${source.name} 副本`,
            updated_at: now,
          });
          projects.push(dup);
          return dup;
        },
      },
    );

    const search = home.byTestID<HTMLInputElement>("project-search-input");
    await setInput(search, "Alpha");
    await home.openCardMenu("alpha");
    await home.tap("project-context-duplicate");
    await home.waitID("project-card-alpha-copy");
    expect(search.value).toBe("Alpha");
    await waitFor(() => activeTestID() === "open-project-alpha-copy", "focus matching clone");

    await setInput(search, "TAIL");
    expect(home.cardIDs()).toEqual(["long"]);
    await home.openCardMenu("long");
    await home.tap("project-context-duplicate");
    await home.waitID("project-card-long-copy");
    expect(search.value).toBe("");
    await waitFor(() => activeTestID() === "open-project-long-copy", "focus truncated clone");
    expect(home.byTestID("project-duplicate-toast").textContent).toContain(truncatedClone);
  });

  test("preserves search and list, shows a localized error, and restores source card focus on duplication failure", async () => {
    const home = await mountProjectHome(
      [
        makeProject({ id: "alpha", name: "Alpha 街道", updated_at: 2000 }),
        makeProject({ id: "beta", name: "Beta 站台", updated_at: 1000 }),
      ],
      {
        duplicateProject: () => {
          throw new Error("sqlite busy raw upstream");
        },
      },
    );

    const search = home.byTestID<HTMLInputElement>("project-search-input");
    await setInput(search, "Alpha");
    expect(home.cardIDs()).toEqual(["alpha"]);

    await home.openCardMenu("alpha");
    await home.tap("project-context-duplicate");
    await home.waitID("project-list-error");
    const errorText = home.byTestID("project-list-error").textContent ?? "";
    expect(errorText).toContain("操作失败，请重试");
    expect(errorText).not.toContain("sqlite busy raw upstream");
    expect(search.value).toBe("Alpha");
    expect(home.cardIDs()).toEqual(["alpha"]);
    expect(home.projects.map((item) => item.id)).toEqual(["alpha", "beta"]);
    expect(home.queryTestID("project-duplicate-toast")).toBeNull();
    expect(home.queryTestID("workspace")).toBeNull();
    await waitFor(() => activeTestID() === "open-project-alpha", "focus restored to source card");
  });
});
