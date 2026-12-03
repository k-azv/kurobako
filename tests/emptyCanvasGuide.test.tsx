import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { NodeKind } from "@/components/nodeKinds";

let EmptyCanvasGuide: typeof import("@/features/canvas/EmptyCanvasGuide").EmptyCanvasGuide;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ EmptyCanvasGuide } = await import("@/features/canvas/EmptyCanvasGuide"));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

describe("empty canvas guide", () => {
  test("offers node creation and local import as its only persistent actions", async () => {
    const added: NodeKind[] = [];
    let imports = 0;
    const { createRoot } = await import("react-dom/client");
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <EmptyCanvasGuide
          onAdd={async (kind) => {
            added.push(kind);
          }}
          onImport={async () => {
            imports += 1;
          }}
        />,
      );
    });

    try {
      const guide = document.querySelector<HTMLElement>('[data-testid="empty-canvas-guide"]');
      expect(guide).not.toBeNull();
      expect(guide?.querySelectorAll("button")).toHaveLength(2);
      expect(guide?.textContent).toContain("添加节点");
      expect(guide?.textContent).toContain("导入本地媒体");

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="empty-canvas-add"]')?.click();
      });
      await flush();
      await act(async () => {
        document.querySelector<HTMLElement>('[data-testid="add-text"]')?.click();
      });
      await flush();
      expect(added).toEqual(["text"]);

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="empty-canvas-import"]')?.click();
      });
      await flush();
      expect(imports).toBe(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
