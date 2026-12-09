import { describe, expect, test } from "bun:test";
import { act } from "react";
import { App } from "@/App";
import type { Project } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeProject } from "./helpers/factories";
import { registerCleanup } from "./setup";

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
      const created = makeProject({ id: `created-${nextProject++}`, name: String(name) });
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
  const beginRenameAlpha = async () => {
    await tap("rename-project-alpha");
    await waitID("rename-project-input-alpha");
    return view.byTestID<HTMLInputElement>("rename-project-input-alpha");
  };
  return { ...view, projects, waitID, tap, setField, searchVal, search, cardIDs, beginRenameAlpha };
}

const alpha = () => makeProject({ id: "alpha", name: "Alpha 街道" });
const activeTestID = () => document.activeElement?.getAttribute("data-testid");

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
});

describe("project card controls & rename focus", () => {
  test("keeps the card free of nested interactive controls with open before rename", async () => {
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
    expect(ctrls).toEqual(["open-project-alpha", "rename-project-alpha"]);

    const open = home.byTestID("open-project-alpha");
    expect(open.tagName).toBe("BUTTON");
    expect(open.getAttribute("aria-label")).toBe("打开项目 Alpha 街道");
    expect(open.contains(home.byTestID("rename-project-alpha"))).toBe(false);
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
    expect(document.querySelector('[data-testid="project-list-error"]')?.textContent).toContain(
      "database unavailable",
    );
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
      cover_media_url: "/fresh-cover.png",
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
    await waitFor(() => Boolean(view.queryTestID("rename-project-alpha")), "project card");
    await click(view.byTestID("rename-project-alpha"));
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
      "/fresh-cover.png",
    );
  });
});
