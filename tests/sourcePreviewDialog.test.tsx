import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { MediaPreview } from "@/api/client";
import { SourcePreviewDialog } from "@/features/media/SourcePreviewDialog";
import { click, dispatchPointer, render, waitFor } from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function createRect(width: number, height: number): DOMRect {
  return {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("SourcePreviewDialog", () => {
  const restores: Array<() => void> = [];

  afterEach(() => {
    while (restores.length > 0) {
      restores.pop()?.();
    }
  });

  test("supports shared wheel zoom, left-drag pan, fit icon button, and 100% actual size for image sources", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalRectDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "getBoundingClientRect",
    );
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.dataset.testid === "source-preview-stage") {
        return createRect(864, 564);
      }
      return originalRect.call(this);
    };
    restores.push(() => {
      if (originalRectDesc) {
        Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", originalRectDesc);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "getBoundingClientRect");
      }
    });

    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    restores.push(() => trigger.remove());

    const media: MediaPreview = {
      media_url: "http://127.0.0.1:43210/media/ref.png",
      thumbnail_url: "",
      mime_type: "image/png",
      name: "参考图.png",
      size_bytes: 2048,
      width: 1600,
      height: 900,
      fps: 0,
      duration_ms: 0,
      has_metadata: false,
      has_derivation: false,
    };

    const view = await render(
      <SourcePreviewDialog
        preview={{
          input: {
            slot_index: 0,
            role: "reference",
            kind: "image",
            input_asset_id: "asset-src-1",
            name: "参考图.png",
            removed: false,
          },
          name: "参考图.png",
          trigger,
        }}
        media={media}
        onClose={() => {}}
      />,
    );

    const stage = view.byTestID("source-preview-stage");
    const img = stage.querySelector("img");
    expect(img).not.toBeNull();
    Object.defineProperty(img!, "naturalWidth", { configurable: true, value: 1600 });
    Object.defineProperty(img!, "naturalHeight", { configurable: true, value: 900 });
    await act(async () => {
      img!.dispatchEvent(new Event("load"));
    });

    await waitFor(
      () => view.byTestID("source-preview-zoom").textContent === "50%",
      "initial fit zoom 50%",
    );

    // 适应画幅按钮仅用图标 + aria-label，不渲染“适配”文字
    const fitButton = view.byRole("button", "适应画幅");
    expect(fitButton.textContent?.trim()).toBe("");

    // 100% 按钮切至实际像素，放大后支持左键拖拽平移，点击适应画幅复位
    await click(view.byRole("button", "100%"));
    expect(view.byTestID("source-preview-zoom").textContent).toBe("100%");
    expect(stage.dataset.panMode).toBe("ready");

    const beforeLeft = Number.parseFloat(img!.style.left);
    await dispatchPointer(stage, "pointerdown", {
      clientX: 240,
      clientY: 200,
      button: 0,
      pointerId: 3,
    });
    expect(stage.dataset.panMode).toBe("panning");
    await dispatchPointer(stage, "pointermove", {
      clientX: 290,
      clientY: 230,
      pointerId: 3,
    });
    await dispatchPointer(stage, "pointerup", { pointerId: 3 });
    expect(Number.parseFloat(img!.style.left)).toBeCloseTo(beforeLeft + 50, 1);

    // 滚轮以指针为锚点缩放
    await act(async () => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 432,
          clientY: 282,
          deltaY: -120,
        }),
      );
    });
    expect(view.byTestID("source-preview-zoom").textContent).toBe("112%");

    await click(fitButton);
    expect(view.byTestID("source-preview-zoom").textContent).toBe("50%");

    await view.unmount();
  });

  test("renders padded darkroom alert when historical input media is missing", async () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    restores.push(() => trigger.remove());

    const view = await render(
      <SourcePreviewDialog
        preview={{
          input: {
            slot_index: 0,
            role: "reference",
            kind: "image",
            input_asset_id: "asset-missing",
            name: "已删除素材.png",
            removed: true,
          },
          name: "已删除素材.png",
          trigger,
        }}
        media={undefined}
        onClose={() => {}}
      />,
    );

    const dialog = view.byTestID("source-preview");
    const header = dialog.querySelector("header");
    expect(header?.className).toContain("border-b");

    const alert = dialog.querySelector<HTMLElement>('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("素材不存在或已被删除");
    expect(alert?.className).toContain("px-6");
    expect(alert?.className).toContain("py-10");

    await view.unmount();
  });
});
