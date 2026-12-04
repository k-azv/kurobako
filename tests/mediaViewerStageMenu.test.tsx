import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useRef, useState } from "react";
import type { Root } from "react-dom/client";

let stageMenu: typeof import("@/features/media/MediaViewerStageMenu");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  stageMenu = await import("@/features/media/MediaViewerStageMenu");
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function Harness({
  metadataAvailable = true,
  metadataOpen = false,
  exportBusy = false,
}: {
  metadataAvailable?: boolean;
  metadataOpen?: boolean;
  exportBusy?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<stageMenu.ViewerStageMenuState | null>(null);
  const [open, setOpen] = useState(metadataOpen);
  const [exported, setExported] = useState(0);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-testid="stage-trigger"
        onClick={() =>
          setMenu({
            anchor: { kind: "point", x: 20, y: 24 },
            returnFocus: trigger.current,
          })
        }
      >
        舞台
      </button>
      <span data-testid="metadata-state">{String(open)}</span>
      <span data-testid="export-count">{exported}</span>
      {menu ? (
        <stageMenu.MediaViewerStageMenu
          menu={menu}
          metadataAvailable={metadataAvailable}
          metadataOpen={open}
          exportBusy={exportBusy}
          onClose={() => setMenu(null)}
          onExport={() => setExported((current) => current + 1)}
          onToggleMetadata={() => setOpen((current) => !current)}
        />
      ) : null}
    </>
  );
}

async function renderHarness(props: {
  metadataAvailable?: boolean;
  metadataOpen?: boolean;
  exportBusy?: boolean;
}) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  let root: Root | undefined = createRoot(container);
  await act(async () => {
    root!.render(<Harness {...props} />);
  });
  return {
    unmount: async () => {
      await act(async () => root?.unmount());
      root = undefined;
      container.remove();
    },
  };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function byTestID(testID: string) {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

async function openMenu() {
  await act(async () => {
    byTestID("stage-trigger")!.click();
  });
  await settle();
}

describe("media viewer stage menu", () => {
  test("shows export first and metadata when available", async () => {
    const rendered = await renderHarness({});
    try {
      await openMenu();
      expect(byTestID("viewer-stage-menu")).not.toBeNull();
      expect(document.activeElement).toBe(byTestID("viewer-stage-export"));
      expect(
        Array.from(
          byTestID("viewer-stage-menu")!.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).map((item) => item.dataset.testid),
      ).toEqual(["viewer-stage-export", "viewer-stage-metadata"]);
      expect(
        byTestID("viewer-stage-menu")!.querySelectorAll('[role="separator"]').length,
      ).toBe(0);
      expect(byTestID("viewer-stage-metadata")!.textContent).toContain("显示生成信息");
    } finally {
      await rendered.unmount();
    }
  });

  test("restores the stage focus after Escape", async () => {
    const rendered = await renderHarness({});
    try {
      await openMenu();
      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await settle();
      expect(byTestID("viewer-stage-menu")).toBeNull();
      expect(document.activeElement).toBe(byTestID("stage-trigger"));
    } finally {
      await rendered.unmount();
    }
  });

  test("omits metadata when the footer condition is unavailable", async () => {
    const rendered = await renderHarness({ metadataAvailable: false });
    try {
      await openMenu();
      expect(byTestID("viewer-stage-metadata")).toBeNull();
      expect(byTestID("viewer-stage-export")).not.toBeNull();
    } finally {
      await rendered.unmount();
    }
  });

  test("closes before toggling metadata or exporting", async () => {
    const rendered = await renderHarness({});
    try {
      await openMenu();
      await act(async () => {
        byTestID("viewer-stage-metadata")!.click();
      });
      await settle();
      expect(byTestID("viewer-stage-menu")).toBeNull();
      expect(byTestID("metadata-state")!.textContent).toBe("true");

      await openMenu();
      await act(async () => {
        byTestID("viewer-stage-export")!.click();
      });
      await settle();
      expect(byTestID("viewer-stage-menu")).toBeNull();
      expect(byTestID("export-count")!.textContent).toBe("1");
    } finally {
      await rendered.unmount();
    }
  });

  test("disables export while a save is already in flight", async () => {
    const rendered = await renderHarness({ exportBusy: true });
    try {
      await openMenu();
      const item = byTestID("viewer-stage-export")!;
      expect(item.textContent).toContain("正在保存");
      expect(item.hasAttribute("data-disabled")).toBe(true);
      await act(async () => item.click());
      await settle();
      expect(byTestID("export-count")!.textContent).toBe("0");
    } finally {
      await rendered.unmount();
    }
  });
});
