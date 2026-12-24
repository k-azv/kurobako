import { describe, expect, test } from "bun:test";
import { useRef, useState } from "react";
import {
  MediaViewerStageMenu,
  type ViewerStageMenuState,
} from "@/features/media/MediaViewer";
import { useLocale } from "@/lib/i18n";
import { cleanupDom, click, flushMicrotasks, pressKey, render } from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function Harness({
  metadataAvailable = true,
  exportBusy = false,
}: {
  metadataAvailable?: boolean;
  exportBusy?: boolean;
}) {
  const { messages } = useLocale();
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<ViewerStageMenuState | null>(null);
  const [open, setOpen] = useState(false);
  const [exported, setExported] = useState(0);
  const anchor = { kind: "point" as const, x: 20, y: 24 };
  const infoMenuLabel = open
    ? messages.viewerActionHideMetadata()
    : messages.viewerActionShowMetadata();
  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-testid="stage-trigger"
        onClick={() => setMenu({ anchor, returnFocus: trigger.current })}
      >
        舞台
      </button>
      <span data-testid="metadata-state">{String(open)}</span>
      <span data-testid="export-count">{exported}</span>
      {menu ? (
        <MediaViewerStageMenu
          menu={menu}
          metadataAvailable={metadataAvailable}
          infoMenuLabel={infoMenuLabel}
          exportBusy={exportBusy}
          onClose={() => setMenu(null)}
          onExport={() => setExported((cur) => cur + 1)}
          onToggleMetadata={() => setOpen((cur) => !cur)}
        />
      ) : null}
    </>
  );
}

async function openMenu(props: Parameters<typeof Harness>[0] = {}) {
  await cleanupDom();
  const view = await render(<Harness {...props} />);
  await click(view.byTestID("stage-trigger"));
  await flushMicrotasks(2);
  return view;
}

describe("MediaViewerStageMenu", () => {
  test("shows export first and metadata when available, and restores focus on Escape", async () => {
    const view = await openMenu();
    const menu = view.byTestID("viewer-stage-menu");
    expect(document.activeElement).toBe(view.byTestID("viewer-stage-export"));
    const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(
      (item) => item.dataset.testid,
    );
    expect(items).toEqual(["viewer-stage-export", "viewer-stage-metadata"]);
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(0);
    expect(view.byTestID("viewer-stage-metadata").textContent).toContain("显示生成信息");

    await pressKey(document.activeElement!, "Escape");
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-stage-menu")).toBeNull();
    expect(document.activeElement).toBe(view.byTestID("stage-trigger"));
  });

  test("omits metadata when unavailable and closes before toggling metadata or exporting", async () => {
    const unavailable = await openMenu({ metadataAvailable: false });
    expect(unavailable.queryTestID("viewer-stage-metadata")).toBeNull();
    expect(unavailable.queryTestID("viewer-stage-export")).not.toBeNull();

    const view = await openMenu();
    await click(view.byTestID("viewer-stage-metadata"));
    await flushMicrotasks();
    expect(view.queryTestID("viewer-stage-menu")).toBeNull();
    expect(view.byTestID("metadata-state").textContent).toBe("true");

    await click(view.byTestID("stage-trigger"));
    await flushMicrotasks(2);
    await click(view.byTestID("viewer-stage-export"));
    await flushMicrotasks();
    expect(view.queryTestID("viewer-stage-menu")).toBeNull();
    expect(view.byTestID("export-count").textContent).toBe("1");
  });

  test("disables export while a save is already in flight", async () => {
    const view = await openMenu({ exportBusy: true });
    const item = view.byTestID("viewer-stage-export");
    expect(item.textContent).toContain("正在保存");
    expect(item.hasAttribute("data-disabled")).toBe(true);
    await click(item);
    await flushMicrotasks();
    expect(view.byTestID("export-count").textContent).toBe("0");
  });
});
