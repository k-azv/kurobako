import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Project } from "@/mygo";

let ProviderManagerProvider: typeof import("@/features/providers/ProviderManagerContext").ProviderManagerProvider;
let ProjectHome: typeof import("@/features/projects/ProjectHome").ProjectHome;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ ProviderManagerProvider } = await import("@/features/providers/ProviderManagerContext"));
  ({ ProjectHome } = await import("@/features/projects/ProjectHome"));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function project(id: string, name: string): Project {
  return {
    id,
    name,
    viewport: { x: 0, y: 0, zoom: 1 },
    node_count: 0,
    asset_count: 0,
    cover_media_url: "",
    cover_media_kind: "",
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await flush();
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function mountProjectHome(initialProjects: Project[]) {
  const projects = structuredClone(initialProjects);
  let nextProject = 1;
  const globals = Object.assign(globalThis, {
    mygo: {
      call: async (method: string, ...args: unknown[]) => {
        switch (method) {
          case "Projects.ListProjects":
            return structuredClone(projects);
          case "Projects.GetProject": {
            const found = projects.find((candidate) => candidate.id === args[0]);
            if (!found) throw new Error("project not found");
            return structuredClone(found);
          }
          case "Projects.GetCanvas":
            return {
              project: projects.find((candidate) => candidate.id === args[0]),
              nodes: [],
            };
          case "Projects.RenameProject": {
            const index = projects.findIndex((candidate) => candidate.id === args[0]);
            if (index < 0) throw new Error("project not found");
            const renamed = { ...projects[index]!, name: String(args[1]) };
            projects[index] = renamed;
            return structuredClone(renamed);
          }
          case "Projects.CreateProject": {
            const created = project(`created-${nextProject++}`, String(args[0]));
            projects.unshift(created);
            return structuredClone(created);
          }
          case "Generation.ListProjectTasks":
            return [];
          default:
            throw new Error(`unexpected call ${method}`);
        }
      },
      on: () => () => {},
    },
  });
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ProviderManagerProvider>
        <ProjectHome />
      </ProviderManagerProvider>,
    );
  });
  await flush();
  return {
    projects,
    unmount: async () => {
      try {
        await act(async () => root.unmount());
      } finally {
        container.remove();
        Reflect.deleteProperty(globals, "mygo");
      }
    },
  };
}

async function setInput(testID: string, value: string): Promise<void> {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>(`[data-testid="${testID}"]`);
    if (!input) throw new Error(`missing ${testID}`);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
}

function cardIDs(): string[] {
  return [...document.querySelectorAll<HTMLElement>(".project-grid .project-card")].map(
    (element) => element.dataset.testid?.replace("project-card-", "") ?? "",
  );
}

describe("project home search", () => {
  test("filters project names case-insensitively and clears in one action", async () => {
    const mounted = await mountProjectHome([
      project("alpha", "Alpha 街道"),
      project("beta", "beta 站台"),
    ]);
    try {
      expect(cardIDs()).toEqual(["alpha", "beta"]);

      await setInput("project-search-input", "ALPHA");
      expect(cardIDs()).toEqual(["alpha"]);
      expect(document.querySelector('[data-testid="project-search-clear"]')).not.toBeNull();

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="project-search-clear"]')?.click();
      });
      expect(cardIDs()).toEqual(["alpha", "beta"]);
      expect(document.querySelector<HTMLInputElement>('[data-testid="project-search-input"]')?.value)
        .toBe("");
    } finally {
      await mounted.unmount();
    }
  });

  test("distinguishes no matches from a project list that is empty", async () => {
    const mounted = await mountProjectHome([project("alpha", "Alpha 街道")]);
    try {
      await setInput("project-search-input", "不存在");
      expect(document.querySelector('[data-testid="project-filter-empty"]')?.textContent).toContain(
        "没有匹配的项目",
      );
      expect(document.querySelector('[data-testid="project-filter-empty"]')?.textContent).toContain(
        "清空搜索",
      );

      await setInput("project-search-input", "");
      expect(document.querySelector('[data-testid="project-filter-empty"]')).toBeNull();
      expect(document.querySelector('[data-testid="project-list"]')?.textContent).not.toContain(
        "还没有项目",
      );
    } finally {
      await mounted.unmount();
    }

    const empty = await mountProjectHome([]);
    try {
      expect(document.querySelector('[data-testid="project-list"]')?.textContent).toContain(
        "还没有项目",
      );
      expect(document.querySelector('[data-testid="project-filter-empty"]')).toBeNull();
    } finally {
      await empty.unmount();
    }
  });

  test("keeps the query after creating and leaving a project", async () => {
    const mounted = await mountProjectHome([project("alpha", "Alpha 街道")]);
    try {
      await setInput("project-search-input", "alpha");
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="new-project-button"]')?.click();
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="create-project-dialog"]')),
        "create dialog",
      );
      await setInput("create-project-input", "Alpha 新镜头");
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="create-project-submit"]')?.click();
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="workspace"]')),
        "workspace",
      );

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="back-to-projects"]')?.click();
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="project-list"]')),
        "project list",
      );

      expect(document.querySelector<HTMLInputElement>('[data-testid="project-search-input"]')?.value)
        .toBe("alpha");
      expect(cardIDs()).toEqual(["created-1", "alpha"]);
    } finally {
      await mounted.unmount();
    }
  });

  test("returns focus to search when renaming removes the current card from results", async () => {
    const mounted = await mountProjectHome([project("alpha", "Alpha 街道")]);
    try {
      await setInput("project-search-input", "Alpha");
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="rename-project-alpha"]')?.click();
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="rename-project-input-alpha"]')),
        "rename input",
      );
      await setInput("rename-project-input-alpha", "Gamma 街道");
      await act(async () => {
        document.querySelector<HTMLInputElement>('[data-testid="rename-project-input-alpha"]')?.blur();
      });

      await waitFor(
        () => Boolean(document.querySelector('[data-testid="project-filter-empty"]')),
        "filtered empty state",
      );
      await waitFor(
        () =>
          document.activeElement?.getAttribute("data-testid") === "project-search-input",
        "search focus",
      );
    } finally {
      await mounted.unmount();
    }
  });
});

describe("project card controls", () => {
  test("keeps the card free of nested interactive controls with open before rename", async () => {
    const mounted = await mountProjectHome([project("alpha", "Alpha 街道")]);
    try {
      const card = document.querySelector<HTMLElement>('[data-testid="project-card-alpha"]');
      if (!card) throw new Error("missing project card");
      expect(card.getAttribute("role")).toBeNull();
      expect(card.getAttribute("tabindex")).toBeNull();
      expect(card.querySelector("button button, button input, button a, button [role=button]"))
        .toBeNull();

      const controls = [...card.querySelectorAll<HTMLElement>("button, input")].map(
        (element) => element.dataset.testid,
      );
      expect(controls).toEqual(["open-project-alpha", "rename-project-alpha"]);
      const open = card.querySelector<HTMLElement>('[data-testid="open-project-alpha"]');
      const rename = card.querySelector<HTMLElement>('[data-testid="rename-project-alpha"]');
      if (!open || !rename) throw new Error("missing project card controls");
      expect(open.tagName).toBe("BUTTON");
      expect(open.getAttribute("aria-label")).toBe("打开项目 Alpha 街道");
      expect(open.contains(rename)).toBe(false);
    } finally {
      await mounted.unmount();
    }
  });

  test("opens the project from the card main button", async () => {
    const mounted = await mountProjectHome([project("alpha", "Alpha 街道")]);
    try {
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="open-project-alpha"]')?.click();
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="workspace"]')),
        "workspace",
      );
    } finally {
      await mounted.unmount();
    }
  });
});

describe("project card rename focus", () => {
  test("returns focus to the card main button after renaming with Enter", async () => {
    const mounted = await mountProjectHome([project("alpha", "Alpha 街道")]);
    try {
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="rename-project-alpha"]')?.click();
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="rename-project-input-alpha"]')),
        "rename input",
      );
      await setInput("rename-project-input-alpha", "Beta 街道");
      await act(async () => {
        document
          .querySelector<HTMLInputElement>('[data-testid="rename-project-input-alpha"]')
          ?.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
          );
      });

      await waitFor(
        () => !document.querySelector('[data-testid="rename-project-input-alpha"]'),
        "rename input closed",
      );
      await waitFor(
        () => document.activeElement?.getAttribute("data-testid") === "open-project-alpha",
        "card main focus",
      );
      expect(
        document.querySelector('[data-testid="project-card-alpha"] .project-card-title')
          ?.textContent,
      ).toBe("Beta 街道");
      expect(mounted.projects[0]?.name).toBe("Beta 街道");
    } finally {
      await mounted.unmount();
    }
  });

  test("returns focus to the card main button when renaming is cancelled with Escape", async () => {
    const mounted = await mountProjectHome([project("alpha", "Alpha 街道")]);
    try {
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="rename-project-alpha"]')?.click();
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="rename-project-input-alpha"]')),
        "rename input",
      );
      await setInput("rename-project-input-alpha", "丢弃的名称");
      await act(async () => {
        document
          .querySelector<HTMLInputElement>('[data-testid="rename-project-input-alpha"]')
          ?.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
          );
      });

      await waitFor(
        () => !document.querySelector('[data-testid="rename-project-input-alpha"]'),
        "rename input closed",
      );
      await waitFor(
        () => document.activeElement?.getAttribute("data-testid") === "open-project-alpha",
        "card main focus",
      );
      expect(
        document.querySelector('[data-testid="project-card-alpha"] .project-card-title')
          ?.textContent,
      ).toBe("Alpha 街道");
      expect(mounted.projects[0]?.name).toBe("Alpha 街道");
    } finally {
      await mounted.unmount();
    }
  });

  test("keeps the destination control focused when renaming blurs away", async () => {
    const mounted = await mountProjectHome([project("alpha", "Alpha 街道")]);
    try {
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="rename-project-alpha"]')?.click();
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="rename-project-input-alpha"]')),
        "rename input",
      );
      const search = document.querySelector<HTMLInputElement>(
        '[data-testid="project-search-input"]',
      );
      if (!search) throw new Error("missing search input");
      await act(async () => {
        search.focus();
      });
      await flush();
      expect(document.activeElement).toBe(search);
      expect(document.querySelector('[data-testid="rename-project-input-alpha"]')).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });
});
