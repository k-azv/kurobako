import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import type { Root } from "react-dom/client";

let ui: typeof import("@/components/ui/menu");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ui = await import("@/components/ui/menu");
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function Harness({ allDisabled = false }: { allDisabled?: boolean }) {
  const [open, setOpen] = useState(true);
  const { ContextMenu, MenuItem, menuPointAnchor } = ui;
  return (
    <ContextMenu
      open={open}
      onOpenChange={setOpen}
      anchor={menuPointAnchor(12, 18)}
      testID="menu-contract"
      ariaLabel="菜单契约"
    >
      <MenuItem testID="first-item" disabled>
        第一项
      </MenuItem>
      <MenuItem testID="second-item" disabled={allDisabled}>
        第二项
      </MenuItem>
      <MenuItem testID="third-item" disabled={allDisabled}>
        第三项
      </MenuItem>
    </ContextMenu>
  );
}

async function renderHarness(allDisabled = false) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  let root: Root | undefined = createRoot(container);
  await act(async () => {
    root!.render(<Harness allDisabled={allDisabled} />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  return {
    unmount: async () => {
      await act(async () => root?.unmount());
      root = undefined;
      container.remove();
    },
  };
}

function menu() {
  return document.querySelector<HTMLElement>('[data-testid="menu-contract"]');
}

function item(testID: string) {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function activeTestID() {
  return document.activeElement instanceof HTMLElement
    ? document.activeElement.dataset.testid ?? null
    : null;
}

describe("shared menu contract", () => {
  test("skips disabled items during keyboard navigation", async () => {
    const rendered = await renderHarness();
    try {
      expect(menu()).not.toBeNull();
      expect(activeTestID()).toBe("second-item");
      await act(async () => {
        item("second-item")!.focus();
      });

      await act(async () => {
        item("second-item")!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      });
      await settle();
      expect(activeTestID()).toBe("third-item");

      await act(async () => {
        item("third-item")!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
        );
      });
      await settle();
      expect(activeTestID()).toBe("second-item");
    } finally {
      await rendered.unmount();
    }
  });

  test("keeps focus on the menu when every item is disabled and Escape closes it", async () => {
    const rendered = await renderHarness(true);
    try {
      expect(menu()).not.toBeNull();
      expect(document.activeElement).toBe(menu());

      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await settle();
      expect(menu()).toBeNull();
    } finally {
      await rendered.unmount();
    }
  });
});
