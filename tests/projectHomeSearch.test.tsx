import { describe, expect, test } from "bun:test";
import { act } from "react";
import { App } from "@/App";
import { formatDateTime } from "@/lib/formatters";
import { setLocaleForTest } from "@/lib/i18n";
import type { Project } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeProject } from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

async function mountProjectHome(initialProjects: Project[]) {
  const projects = structuredClone(initialProjects);
  let nextProject = 1;
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  const find = (id: unknown) => projects.find((item) => item.id === id);
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    "Assets.RegisterMediaOrigin": () => "",
    "Projects.ListProjects": () => structuredClone(projects),
    "Projects.GetProject": (id) => structuredClone(find(id)!),
    "Projects.GetCanvas": (id) => ({ project: find(id), nodes: [] }),
    "Generation.ListProjectTasks": () => [],
    "Projects.RenameProject": (id, name) => {
      const idx = projects.findIndex((item) => item.id === id);
      if (idx < 0) throw new Error("project not found");
      projects[idx] = { ...projects[idx]!, name: String(name) };
      return structuredClone(projects[idx]!);
    },
    "Projects.CreateProject": (name) => {
      const timestamp = Math.max(0, ...projects.map((item) => item.updated_at)) + 1;
      const created = makeProject({
        id: `created-${nextProject++}`,
        name: String(name),
        created_at: timestamp,
        updated_at: timestamp,
      });
      projects.unshift(created);
      return structuredClone(created);
    },
  };
  const call = async (method: string, ...args: unknown[]) => {
    if (!handlers[method]) throw new Error(method);
    return handlers[method](...args);
  };
  Object.assign(globalThis, { mygo: { call, on: () => () => {} } });

  const view = await render(<App />);
  const waitID = (id: string) => waitFor(() => Boolean(view.queryTestID(id)), id);
  const tap = (id: string) => click(view.byTestID(id));
  const setField = (id: string, val: string) => setInput(view.byTestID<HTMLInputElement>(id), val);
  await waitID("project-list");
  const searchVal = () => view.byTestID<HTMLInputElement>("project-search-input").value;
  const search = (val: string) => setField("project-search-input", val);
  const cardIDs = () =>
    [
      ...document.querySelectorAll<HTMLElement>('[data-testid="project-list"] [data-project-card]'),
    ].map((el) => el.dataset.testid?.replace("project-card-", "") ?? "");
  const startRename = async (id: string) => {
    await tap(`project-card-more-${id}`);
    await waitID("project-card-menu");
    await tap("project-context-rename");
    await waitID(`rename-project-input-${id}`);
    return view.byTestID<HTMLInputElement>(`rename-project-input-${id}`);
  };
  const beginRenameAlpha = () => startRename("alpha");
  return {
    ...view,
    projects,
    waitID,
    tap,
    setField,
    searchVal,
    search,
    cardIDs,
    startRename,
    beginRenameAlpha,
  };
}

const alpha = () => makeProject({ id: "alpha", name: "Alpha 街道" });
const activeTestID = () => document.activeElement?.getAttribute("data-testid");
const THUMBNAIL_IMAGE_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z8xQAAAAASUVORK5CYII=";
const FALLBACK_IMAGE_URL =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";

describe("project home search", () => {
  test("filters project names case-insensitively and clears in one action", async () => {
    const home = await mountProjectHome([alpha(), makeProject({ id: "beta", name: "beta 站台" })]);
    expect(home.cardIDs()).toEqual(["alpha", "beta"]);
    await home.search("ALPHA");
    expect(home.cardIDs()).toEqual(["alpha"]);
    expect(home.queryTestID("project-search-clear")).not.toBeNull();
    await home.tap("project-search-clear");
    expect(home.cardIDs()).toEqual(["alpha", "beta"]);
    expect(home.searchVal()).toBe("");
  });

  test("distinguishes no matches from a project list that is empty", async () => {
    const home = await mountProjectHome([alpha()]);
    await home.search("不存在");
    const emptyMsg = home.byTestID("project-filter-empty").textContent;
    expect(emptyMsg).toContain("没有匹配的项目");
    expect(emptyMsg).toContain("清空搜索");
    await home.search("");
    expect(home.queryTestID("project-filter-empty")).toBeNull();
    expect(home.byTestID("project-list").textContent).not.toContain("还没有项目");
    await home.unmount();

    const empty = await mountProjectHome([]);
    expect(empty.byTestID("project-list").textContent).toContain("还没有项目");
    expect(empty.queryTestID("project-filter-empty")).toBeNull();
  });

  test("keeps the query after creating and leaving a project", async () => {
    const home = await mountProjectHome([alpha()]);
    await home.search("alpha");
    await home.tap("new-project-button");
    await home.waitID("create-project-dialog");
    await home.setField("create-project-input", "Alpha 新镜头");
    await home.tap("create-project-submit");
    await home.waitID("workspace");

    await home.tap("back-to-projects");
    await home.waitID("project-list");
    expect(home.searchVal()).toBe("alpha");
    expect(home.cardIDs()).toEqual(["created-1", "alpha"]);
  });

  test("returns focus to search when renaming removes the current card from results", async () => {
    const home = await mountProjectHome([alpha()]);
    await home.search("Alpha");
    const input = await home.beginRenameAlpha();
    await setInput(input, "Gamma 街道");
    await act(async () => input.blur());
    await home.waitID("project-filter-empty");
    await waitFor(() => activeTestID() === "project-search-input", "search focus");
  });

  test("sorts by updated, created, and natural name and persists the choice across remounts", async () => {
    const projects = [
      makeProject({ id: "ep10", name: "EP10", created_at: 1000, updated_at: 4000 }),
      makeProject({ id: "ep2", name: "EP2", created_at: 3000, updated_at: 2000 }),
      makeProject({ id: "ep1", name: "EP1", created_at: 2000, updated_at: 3000 }),
    ];
    const home = await mountProjectHome(projects);
    expect(home.cardIDs()).toEqual(["ep10", "ep1", "ep2"]);
    expect(home.byTestID("project-sort-trigger").textContent?.trim()).toBe("最近编辑");

    await home.tap("project-sort-trigger");
    await waitFor(
      () => document.querySelector('[data-testid="project-sort-popup"]') !== null,
      "sort popup open",
    );
    expect(
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="project-sort-popup"] [role="option"]',
        ),
      ).map((option) => option.textContent?.trim()),
    ).toEqual(["最近编辑", "创建时间", "名称"]);
    await home.tap("project-sort-option-created");
    await waitFor(() => home.cardIDs().join("|") === "ep2|ep1|ep10", "created order");
    expect(home.byTestID("project-sort-trigger").textContent?.trim()).toBe("创建时间");

    await home.tap("project-sort-trigger");
    await waitFor(
      () => document.querySelector('[data-testid="project-sort-popup"]') !== null,
      "sort popup reopen",
    );
    await home.tap("project-sort-option-name");
    await waitFor(() => home.cardIDs().join("|") === "ep1|ep2|ep10", "natural name order");
    expect(home.byTestID("project-sort-trigger").textContent?.trim()).toBe("名称");

    await home.unmount();
    const remounted = await mountProjectHome(projects);
    expect(remounted.cardIDs()).toEqual(["ep1", "ep2", "ep10"]);
    expect(remounted.byTestID("project-sort-trigger").textContent?.trim()).toBe("名称");
  });

  test("breaks equal sort keys by ascending project id", async () => {
    const home = await mountProjectHome([
      makeProject({ id: "beta", name: "Same", created_at: 100, updated_at: 200 }),
      makeProject({ id: "alpha", name: "Same", created_at: 100, updated_at: 200 }),
    ]);
    expect(home.cardIDs()).toEqual(["alpha", "beta"]);

    await home.tap("project-sort-trigger");
    await waitFor(
      () => document.querySelector('[data-testid="project-sort-popup"]') !== null,
      "sort popup open",
    );
    await home.tap("project-sort-option-name");
    await waitFor(() => home.byTestID("project-sort-trigger").textContent?.trim() === "名称", "name mode");
    expect(home.cardIDs()).toEqual(["alpha", "beta"]);
  });
});

describe("project card controls & rename focus", () => {
  test("keeps the card free of nested interactive controls with open before more menu", async () => {
    const home = await mountProjectHome([alpha()]);
    const card = home.byTestID("project-card-alpha");
    expect(card.getAttribute("role")).toBeNull();
    expect(card.getAttribute("tabindex")).toBeNull();
    expect(
      card.querySelector("button button, button input, button a, button [role=button]"),
    ).toBeNull();
    const ctrls = [...card.querySelectorAll<HTMLElement>("button, input")].map(
      (el) => el.dataset.testid,
    );
    expect(ctrls).toEqual([
      "open-project-alpha",
      "project-card-pin-alpha",
      "project-card-more-alpha",
    ]);
    expect(home.queryTestID("rename-project-alpha")).toBeNull();

    const open = home.byTestID("open-project-alpha");
    expect(open.tagName).toBe("BUTTON");
    expect(open.getAttribute("aria-label")).toBe("打开项目 Alpha 街道");
    expect(open.contains(home.byTestID("project-card-more-alpha"))).toBe(false);
  });

  test("opens the project from the card main button", async () => {
    const home = await mountProjectHome([alpha()]);
    await home.tap("open-project-alpha");
    await home.waitID("workspace");
  });

  test.each([
    ["Enter", "Beta 街道", "Beta 街道"],
    ["Escape", "丢弃的名称", "Alpha 街道"],
  ] as const)("returns focus to the card main button on %s", async (key, nextName, expected) => {
    const home = await mountProjectHome([alpha()]);
    const input = await home.beginRenameAlpha();
    await setInput(input, nextName);
    await pressKey(input, key);
    await waitFor(() => !home.queryTestID("rename-project-input-alpha"), "rename input closed");
    await waitFor(() => activeTestID() === "open-project-alpha", "card main focus");
    const title = document.querySelector(
      '[data-testid="project-card-alpha"] [data-testid="project-card-title"]',
    );
    expect(title?.textContent).toBe(expected);
    expect(home.projects[0]?.name).toBe(expected);
  });

  test("keeps the destination control focused when renaming blurs away", async () => {
    const home = await mountProjectHome([alpha()]);
    await home.beginRenameAlpha();
    const search = home.byTestID<HTMLInputElement>("project-search-input");
    await act(async () => search.focus());
    await flushMicrotasks();
    expect(document.activeElement).toBe(search);
    expect(home.queryTestID("rename-project-input-alpha")).toBeNull();
  });

  test("does not show empty state when initial project list query fails", async () => {
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Assets.RegisterMediaOrigin") return "";
          if (method === "Projects.ListProjects") throw new Error("database unavailable");
          throw new Error(method);
        },
        on: () => () => {},
      },
    });

    const view = await render(<App />);
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="project-list-error"]')),
      "initial list error",
    );
    const errorText = document.querySelector('[data-testid="project-list-error"]')?.textContent ?? "";
    expect(errorText).toContain("操作失败，请重试");
    expect(errorText).not.toContain("database unavailable");
    expect(view.byTestID("project-list").textContent).not.toContain("还没有项目");
  });

  test("preserves newer cover and counts when rename response arrives after list refresh", async () => {
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    const listeners = new Set<(change: unknown) => void>();
    let listCalls = 0;
    const renameGate = Promise.withResolvers<Project>();
    const initial = makeProject({
      id: "alpha",
      name: "Alpha 旧名",
      node_count: 1,
      asset_count: 1,
    });
    const refreshed = makeProject({
      id: "alpha",
      name: "Alpha 新名",
      node_count: 5,
      asset_count: 8,
      cover_media_url: FALLBACK_IMAGE_URL,
      cover_media_kind: "image",
    });

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Assets.RegisterMediaOrigin") return "";
          if (method === "Projects.ListProjects") {
            listCalls += 1;
            return listCalls === 1 ? [structuredClone(initial)] : [structuredClone(refreshed)];
          }
          if (method === "Projects.RenameProject") {
            // 模拟后端先发事件触发列表重查，再返回不含最新封面的旧重命名响应
            for (const listener of listeners) {
              listener({ resource: "project", id: "alpha", kind: "updated", revision: 2 });
            }
            return renameGate.promise;
          }
          throw new Error(method);
        },
        on: (name: string, listener: (change: unknown) => void) => {
          if (name === "resourceChanged") listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });

    const view = await render(<App />);
    await waitFor(() => Boolean(view.queryTestID("project-card-more-alpha")), "project card");
    await click(view.byTestID("project-card-more-alpha"));
    await waitFor(() => Boolean(view.queryTestID("project-context-rename")), "card menu");
    await click(view.byTestID("project-context-rename"));
    const input = view.byTestID<HTMLInputElement>("rename-project-input-alpha");
    await setInput(input, "Alpha 新名");
    await act(async () => input.blur());
    await waitFor(() => listCalls >= 2, "event-triggered list refresh");

    await act(async () => {
      renameGate.resolve(
        makeProject({
          id: "alpha",
          name: "Alpha 新名",
          node_count: 1,
          asset_count: 1,
          cover_media_url: "",
        }),
      );
      await flushMicrotasks(4);
    });

    await waitFor(
      () =>
        document
          .querySelector('[data-testid="project-card-alpha"] [data-testid="project-card-meta"]')
          ?.textContent?.includes("5 节点 · 8 素材") ?? false,
      "fresh cover and counts preserved",
    );
    expect(document.querySelector('[data-testid="project-card-alpha"] img')?.getAttribute("src")).toBe(
      FALLBACK_IMAGE_URL,
    );
  });

  test("focuses search input when clicking search icon label and isolates concurrent rename sessions", async () => {
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    const projects = [alpha(), makeProject({ id: "beta", name: "Beta 站台" })];
    const renameGates: Array<{
      id: string;
      name: string;
      deferred: ReturnType<typeof Promise.withResolvers<Project>>;
    }> = [];
    const renameCalls: Array<{ id: string; name: string }> = [];

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Assets.RegisterMediaOrigin") return "";
          if (method === "Projects.ListProjects") return structuredClone(projects);
          if (method === "Projects.RenameProject") {
            const id = String(args[0]);
            const name = String(args[1]);
            renameCalls.push({ id, name });
            const deferred = Promise.withResolvers<Project>();
            renameGates.push({ id, name, deferred });
            return deferred.promise;
          }
          throw new Error(method);
        },
        on: () => () => {},
      },
    });

    const view = await render(<App />);
    await waitFor(() => Boolean(view.queryTestID("project-card-more-alpha")), "project list");
    const startRename = async (id: string) => {
      await click(view.byTestID(`project-card-more-${id}`));
      await waitFor(() => Boolean(view.queryTestID("project-context-rename")), "card menu");
      await click(view.byTestID("project-context-rename"));
      return view.byTestID<HTMLInputElement>(`rename-project-input-${id}`);
    };

    // 搜索框仅保留唯一的 sr-only label，图标容器不再重复绑定 label
    const searchLabels = document.querySelectorAll('search label[for="project-search-input"]');
    expect(searchLabels).toHaveLength(1);
    expect(searchLabels[0]?.className).toContain("sr-only");
    expect((searchLabels[0] as HTMLLabelElement | undefined)?.control).toBe(
      view.byTestID("project-search-input"),
    );
    expect(document.querySelector('search [aria-hidden="true"] svg')).not.toBeNull();

    // #79: A 重命名在途时切换到重命名 B，A 迟到失败不得污染 B 的错误提示或抢走焦点
    const alphaInput = await startRename("alpha");
    await setInput(alphaInput, "Alpha 失败名");
    await act(async () => alphaInput.blur());
    expect(renameGates).toHaveLength(1);

    const betaInput = await startRename("beta");
    expect(document.activeElement).toBe(betaInput);

    await act(async () => {
      renameGates[0]!.deferred.reject(new Error("rename alpha failed"));
      await renameGates[0]!.deferred.promise.catch(() => {});
      await flushMicrotasks(4);
    });
    expect(view.queryTestID("project-list-error")).toBeNull();
    expect(view.queryTestID("rename-project-input-beta")).not.toBeNull();

    // #81: 对同项目在重命名请求返回前再次打开重命名，未修改第二份草稿失焦不得覆盖刚保存的新名称
    await pressKey(betaInput, "Escape");
    await waitFor(() => !view.queryTestID("rename-project-input-beta"), "beta rename closed");

    const alphaFirst = await startRename("alpha");
    await setInput(alphaFirst, "Gamma 街道");
    await act(async () => alphaFirst.blur());
    expect(renameGates).toHaveLength(2);

    await act(async () => {
      view
        .byTestID("project-card-alpha")
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(view.queryTestID("project-context-rename")), "context rename menu");
    await click(view.byTestID("project-context-rename"));
    const alphaSecond = view.byTestID<HTMLInputElement>("rename-project-input-alpha");
    expect(alphaSecond.value).toBe("Alpha 街道");

    const gammaProject = { ...projects[0]!, name: "Gamma 街道" };
    projects[0] = gammaProject;
    await act(async () => {
      renameGates[1]!.deferred.resolve(structuredClone(gammaProject));
      await flushMicrotasks(4);
    });
    // 第二份未编辑草稿聚焦后失焦，应跳过提交并保留 Gamma 街道
    await act(async () => alphaSecond.focus());
    await act(async () => alphaSecond.blur());
    await waitFor(() => !view.queryTestID("rename-project-input-alpha"), "second rename input closed");
    expect(renameCalls).toHaveLength(2);
    expect(
      document.querySelector('[data-testid="project-card-alpha"] [data-testid="project-card-title"]')
        ?.textContent,
    ).toBe("Gamma 街道");

    // #80: 提交重命名期间变更搜索条件为不再匹配新名称，响应返回后应聚焦到搜索框
    const alphaThird = await startRename("alpha");
    await setInput(alphaThird, "Delta 街道");
    await pressKey(alphaThird, "Enter");
    expect(renameGates).toHaveLength(3);

    await setInput(view.byTestID<HTMLInputElement>("project-search-input"), "Gamma");
    const deltaProject = { ...projects[0]!, name: "Delta 街道" };
    projects[0] = deltaProject;
    await act(async () => {
      renameGates[2]!.deferred.resolve(structuredClone(deltaProject));
      await flushMicrotasks(4);
    });
    await waitFor(() => activeTestID() === "project-search-input", "focus moves to latest search");
  });
});

describe("project card metadata and cover fallback", () => {
  test("renders two metadata lines with relative time and full timestamp tooltip", async () => {
    const updatedAt = Date.now() - 3 * 60 * 1000 - 5_000;
    const createdAt = updatedAt - 2 * 60 * 60 * 1000;
    const home = await mountProjectHome([
      makeProject({
        id: "alpha",
        name: "Alpha 街道",
        node_count: 4,
        asset_count: 7,
        created_at: createdAt,
        updated_at: updatedAt,
      }),
    ]);
    expect(home.byTestID("project-card-counts").textContent).toBe("4 节点 · 7 素材");
    expect(home.byTestID("project-card-updated").textContent).toBe("编辑于 3分钟前");
    expect(home.byTestID("project-card-counts").getAttribute("title")).toBeNull();
    expect(home.byTestID("project-card-meta").getAttribute("title")).toBeNull();
    expect(home.byTestID("project-card-updated").getAttribute("title")).toBe(
      `更新于 ${formatDateTime(updatedAt)}\n创建于 ${formatDateTime(createdAt)}`,
    );
  });

  test("prefers cached thumbnails and degrades video and image covers step by step", async () => {
    const home = await mountProjectHome([
      makeProject({
        id: "video",
        name: "Video 项目",
        cover_thumbnail_url: THUMBNAIL_IMAGE_URL,
        cover_media_url: "/media/video.mp4",
        cover_media_kind: "video",
      }),
      makeProject({
        id: "image",
        name: "Image 项目",
        cover_thumbnail_url: THUMBNAIL_IMAGE_URL,
        cover_media_url: FALLBACK_IMAGE_URL,
        cover_media_kind: "image",
      }),
    ]);

    const videoCard = home.byTestID("project-card-video");
    let cover = videoCard.querySelector<HTMLElement>('[data-testid="project-card-cover"]')!;
    expect(cover.tagName).toBe("IMG");
    expect(cover.getAttribute("src")).toBe(THUMBNAIL_IMAGE_URL);
    expect(cover.getAttribute("loading")).toBe("lazy");
    expect(cover.getAttribute("decoding")).toBe("async");
    await act(async () => {
      cover.dispatchEvent(new Event("error", { bubbles: true }));
    });
    cover = videoCard.querySelector<HTMLElement>('[data-testid="project-card-cover"]')!;
    expect(cover.tagName).toBe("VIDEO");
    expect(cover.getAttribute("src")).toBe("/media/video.mp4");
    expect(cover.hasAttribute("playsinline")).toBe(true);
    expect(cover.getAttribute("preload")).toBe("metadata");
    expect((cover as HTMLVideoElement).muted).toBe(true);
    await act(async () => {
      cover.dispatchEvent(new Event("error", { bubbles: true }));
    });
    cover = videoCard.querySelector<HTMLElement>('[data-testid="project-card-cover"]')!;
    expect(cover.dataset.placeholder).toBe("true");
    expect(cover.querySelector("span")).not.toBeNull();

    const imageCard = home.byTestID("project-card-image");
    let imageCover = imageCard.querySelector<HTMLElement>('[data-testid="project-card-cover"]')!;
    expect(imageCover.tagName).toBe("IMG");
    expect(imageCover.getAttribute("src")).toBe(THUMBNAIL_IMAGE_URL);
    await act(async () => {
      imageCover.dispatchEvent(new Event("error", { bubbles: true }));
    });
    imageCover = imageCard.querySelector<HTMLElement>('[data-testid="project-card-cover"]')!;
    expect(imageCover.tagName).toBe("IMG");
    expect(imageCover.getAttribute("src")).toBe(FALLBACK_IMAGE_URL);
    await act(async () => {
      imageCover.dispatchEvent(new Event("error", { bubbles: true }));
    });
    imageCover = imageCard.querySelector<HTMLElement>('[data-testid="project-card-cover"]')!;
    expect(imageCover.dataset.placeholder).toBe("true");
  });
});

describe("project home bilingual localization and live switching", () => {
  test("renders header, search, cards, menu, and create dialog in en and zh-Hans and updates live", async () => {
    const updatedAt = Date.now() - 3 * 60 * 1000 - 5_000;
    const createdAt = updatedAt - 2 * 60 * 60 * 1000;
    const home = await mountProjectHome([
      makeProject({
        id: "alpha",
        name: "Alpha",
        node_count: 4,
        asset_count: 7,
        created_at: createdAt,
        updated_at: updatedAt,
      }),
    ]);
    const list = home.byTestID("project-list");
    const searchInput = home.byTestID<HTMLInputElement>("project-search-input");
    const settingsButton = home.byTestID("open-settings-button");
    const newButton = home.byTestID("new-project-button");
    const openButton = home.byTestID("open-project-alpha");
    const counts = home.byTestID("project-card-counts");
    const updatedLine = home.byTestID("project-card-updated");
    const sortTrigger = home.byTestID("project-sort-trigger");
    const menuButton = home.byTestID("project-card-more-alpha");

    expect(list.getAttribute("aria-label")).toBe("项目列表");
    expect(searchInput.placeholder).toBe("搜索项目名称");
    expect(settingsButton.textContent).toBe("设置");
    expect(newButton.textContent).toBe("新建项目");
    expect(openButton.getAttribute("aria-label")).toBe("打开项目 Alpha");
    expect(counts.textContent).toBe("4 节点 · 7 素材");
    expect(updatedLine.textContent).toBe("编辑于 3分钟前");
    expect(updatedLine.getAttribute("title")).toBe(
      `更新于 ${formatDateTime(updatedAt)}\n创建于 ${formatDateTime(createdAt)}`,
    );
    expect(sortTrigger.textContent?.trim()).toBe("最近编辑");
    expect(sortTrigger.getAttribute("aria-label")).toBe("排序项目");
    expect(menuButton.getAttribute("title")).toBe("更多操作");
    expect(menuButton.getAttribute("aria-label")).toBe("项目 Alpha 的更多操作");

    await home.tap("new-project-button");
    await home.waitID("create-project-dialog");
    const dialog = home.byTestID("create-project-dialog");
    expect(dialog.textContent).toContain("新建项目");
    expect(home.byTestID<HTMLInputElement>("create-project-input").placeholder).toBe("项目名称");
    expect(home.byTestID("create-project-submit").textContent).toBe("创建项目");
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(dialog.textContent).toContain("New Project");
    expect(home.byTestID<HTMLInputElement>("create-project-input").placeholder).toBe(
      "Project name",
    );
    expect(home.byTestID("create-project-submit").textContent).toBe("Create Project");
    expect(
      dialog.querySelector('[aria-label="Close new project dialog"]'),
    ).not.toBeNull();

    const closeButton = dialog.querySelector<HTMLButtonElement>(
      '[aria-label="Close new project dialog"]',
    );
    if (!closeButton) throw new Error("close create dialog button missing");
    await click(closeButton);
    expect(list.getAttribute("aria-label")).toBe("Project list");
    expect(searchInput.placeholder).toBe("Search projects");
    expect(settingsButton.textContent).toBe("Settings");
    expect(newButton.textContent).toBe("New Project");
    expect(openButton.getAttribute("aria-label")).toBe("Open project Alpha");
    expect(counts.textContent).toBe("4 nodes · 7 assets");
    expect(updatedLine.textContent).toBe("Edited 3 minutes ago");
    expect(updatedLine.getAttribute("title")).toBe(
      `Updated ${formatDateTime(updatedAt)}\nCreated ${formatDateTime(createdAt)}`,
    );
    expect(sortTrigger.textContent?.trim()).toBe("Recently edited");
    expect(sortTrigger.getAttribute("aria-label")).toBe("Sort projects");
    expect(menuButton.getAttribute("title")).toBe("More actions");
    expect(menuButton.getAttribute("aria-label")).toBe("More actions for project Alpha");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(list.getAttribute("aria-label")).toBe("项目列表");
    expect(counts.textContent).toBe("4 节点 · 7 素材");
    expect(updatedLine.textContent).toBe("编辑于 3分钟前");
    expect(menuButton.getAttribute("title")).toBe("更多操作");
  });

  test("updates rename error fallback live across locales without exposing raw errors", async () => {
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    const project = alpha();
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          if (method === "Assets.RegisterMediaOrigin") return "";
          if (method === "Projects.ListProjects") return [structuredClone(project)];
          if (method === "Projects.RenameProject") throw new Error("disk full raw upstream");
          throw new Error(method);
        },
        on: () => () => {},
      },
    });
    const view = await render(<App />);
    await waitFor(() => Boolean(view.queryTestID("project-card-more-alpha")), "project card");
    await click(view.byTestID("project-card-more-alpha"));
    await waitFor(() => Boolean(view.queryTestID("project-context-rename")), "card menu");
    await click(view.byTestID("project-context-rename"));
    const input = view.byTestID<HTMLInputElement>("rename-project-input-alpha");
    await setInput(input, "新名称");
    await act(async () => input.blur());
    await waitFor(() => Boolean(view.queryTestID("project-list-error")), "rename error");
    const errorText = () => view.byTestID("project-list-error").textContent ?? "";
    expect(errorText()).toContain("操作失败，请重试");
    expect(errorText()).not.toContain("disk full raw upstream");
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(errorText()).toContain("Operation failed. Please try again");
    expect(errorText()).not.toContain("disk full raw upstream");
  });
});
