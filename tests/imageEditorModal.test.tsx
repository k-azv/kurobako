import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ImageCropModal } from "@/features/image-editor/ImageCropModal";
import { ImageEditorShell } from "@/features/image-editor/ImageEditorShell";
import type { ImageCropCommitPayload } from "@/lib/imageCrop";
import * as mediaOrigin from "@/lib/mediaOrigin";
import {
  click,
  dispatchPointer,
  flushMicrotasks,
  pressKey,
  render,
  waitFor,
} from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

interface MockEnvOptions {
  naturalWidth?: number;
  naturalHeight?: number;
  failFetchCount?: number;
  canvasToBlobNull?: boolean;
}

function createStageRect(width = 864, height = 564): DOMRect {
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

function installMockMediaEnv(options: MockEnvOptions = {}) {
  const naturalWidth = options.naturalWidth ?? 1600;
  const naturalHeight = options.naturalHeight ?? 900;
  let remainingFetchFailures = options.failFetchCount ?? 0;

  const events: string[] = [];
  const fetchCalls: Array<{ url: string; mode: RequestMode | undefined }> = [];
  const createdURLs: string[] = [];
  const revokedURLs: string[] = [];
  const drawImageCalls: number[][] = [];
  const toBlobCalls: Array<{ type: string | undefined; quality: unknown }> = [];
  let objectCounter = 0;

  const originSpy = spyOn(mediaOrigin, "ensureMediaOrigin").mockImplementation(async () => {
    events.push("origin");
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    let url: string;
    if (typeof input === "string") {
      url = input;
    } else if (input instanceof URL) {
      url = input.href;
    } else {
      url = input.url;
    }
    events.push(`fetch:${url}`);
    fetchCalls.push({ url, mode: init?.mode });
    if (remainingFetchFailures > 0) {
      remainingFetchFailures -= 1;
      return new Response("boom", { status: 500 });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }) as typeof fetch;

  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = () => {
    objectCounter += 1;
    const url = `blob:mock-${objectCounter}`;
    createdURLs.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revokedURLs.push(url);
  };

  const originalImage = globalThis.Image;
  class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = naturalWidth;
    naturalHeight = naturalHeight;
    private currentSrc = "";
    get src() {
      return this.currentSrc;
    }
    set src(value: string) {
      this.currentSrc = value;
      if (value) {
        queueMicrotask(() => {
          if (this.currentSrc === value) this.onload?.();
        });
      }
    }
  }
  globalThis.Image = MockImage as unknown as typeof Image;

  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalToBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.getContext = function () {
    return {
      drawImage: (_source: unknown, ...coords: number[]) => {
        drawImageCalls.push(coords);
      },
    } as unknown as CanvasRenderingContext2D;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;

  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    toBlobCalls.push({ type, quality });
    if (options.canvasToBlobNull) {
      callback(null);
      return;
    }
    callback(new Blob([new Uint8Array([9, 8, 7])], { type: type ?? "image/png" }));
  };

  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const originalGetBoundingClientRectDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "getBoundingClientRect",
  );
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.dataset?.testid === "image-editor-stage") {
      return createStageRect(864, 564);
    }
    return originalGetBoundingClientRect.call(this);
  };

  const restore = () => {
    originSpy.mockRestore();
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    globalThis.Image = originalImage;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toBlob = originalToBlob;
    // Restore via delete when inherited so Element.prototype overrides in later tests are not shadowed
    if (originalGetBoundingClientRectDesc) {
      Object.defineProperty(
        HTMLElement.prototype,
        "getBoundingClientRect",
        originalGetBoundingClientRectDesc,
      );
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "getBoundingClientRect");
    }
  };

  return {
    events,
    fetchCalls,
    createdURLs,
    revokedURLs,
    drawImageCalls,
    toBlobCalls,
    restore,
  };
}

let activeRestore: (() => void) | null = null;

beforeEach(() => {
  activeRestore = null;
});

afterEach(() => {
  activeRestore?.();
  activeRestore = null;
});

describe("ImageEditorShell and ImageCropModal", () => {
  test("ensures media origin before CORS fetch, retries failed load, and revokes ObjectURL on unmount", async () => {
    const env = installMockMediaEnv({ failFetchCount: 1 });
    activeRestore = env.restore;

    const view = await render(
      <ImageCropModal
        open
        sourceURL="http://127.0.0.1:43210/media/shot.png"
        sourceMimeType="image/png"
        sourceName="shot.png"
        onClose={() => {}}
        onCommit={async () => {}}
      />,
    );

    await waitFor(() => Boolean(view.queryRole("alert")), "load error alert");
    expect(env.events).toEqual(["origin", "fetch:http://127.0.0.1:43210/media/shot.png"]);
    expect(env.fetchCalls[0]?.mode).toBe("cors");
    expect(view.byRole("alert").textContent).toContain("加载待编辑图片失败");

    await click(view.byRole("button", "重试"));
    await waitFor(() => Boolean(view.queryTestID("image-crop-dimensions")), "loaded dimensions");
    expect(env.events).toEqual([
      "origin",
      "fetch:http://127.0.0.1:43210/media/shot.png",
      "origin",
      "fetch:http://127.0.0.1:43210/media/shot.png",
    ]);
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("1600 × 900");
    expect(env.createdURLs).toHaveLength(1);

    await view.unmount();
    expect(env.revokedURLs).toEqual(env.createdURLs);
  });

  test("supports preset switching, pointer drag with capture/cancel safety, zoom/pan, and reset", async () => {
    const env = installMockMediaEnv({ naturalWidth: 1600, naturalHeight: 900 });
    activeRestore = env.restore;

    const view = await render(
      <ImageCropModal
        open
        sourceURL="http://127.0.0.1:43210/media/scene.png"
        sourceMimeType="image/png"
        sourceName="scene.png"
        onClose={() => {}}
        onCommit={async () => {}}
      />,
    );

    await waitFor(() => Boolean(view.queryTestID("image-crop-dimensions")), "crop ready");
    // 1600×900 适应 864×564（32px 边距 -> 可用 800×500）缩放比 50%
    expect(view.byTestID("image-editor-zoom").textContent).toBe("50%");

    await click(view.byTestID("image-crop-aspect-select"));
    await waitFor(
      () => Boolean(view.queryTestID("image-crop-aspect-option-1:1")),
      "aspect option visible",
    );
    await click(view.byTestID("image-crop-aspect-option-1:1"));
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("900 × 900");

    // 切到 100% 再按适应画幅恢复 50%
    await click(view.byRole("button", "100%"));
    expect(view.byTestID("image-editor-zoom").textContent).toBe("100%");
    await click(view.byRole("button", "适应画幅"));
    expect(view.byTestID("image-editor-zoom").textContent).toBe("50%");

    // 放大一次
    await click(view.byRole("button", "放大"));
    expect(view.byTestID("image-editor-zoom").textContent).toBe("63%");
    await click(view.byRole("button", "适应画幅"));
    expect(view.byTestID("image-editor-zoom").textContent).toBe("50%");

    // 拖动右下角手柄（0.5 缩放比下移动 -100px 舞台像素 = -200px 图片像素）
    const seHandle = view.byRole("button", "右下角裁剪手柄");
    await dispatchPointer(seHandle, "pointerdown", { clientX: 657, clientY: 507, pointerId: 7 });
    await dispatchPointer(seHandle, "pointermove", { clientX: 557, clientY: 407, pointerId: 7 });
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("700 × 700");
    await dispatchPointer(seHandle, "pointercancel", { pointerId: 7 });

    // 按住 Space 进入抓手平移模式并释放
    const stage = view.byTestID("image-editor-stage");
    await pressKey(window, " ", { code: "Space" });
    expect(stage.dataset.panMode).toBe("ready");
    await dispatchPointer(stage, "pointerdown", { clientX: 200, clientY: 200, button: 0, pointerId: 9 });
    expect(stage.dataset.panMode).toBe("panning");
    await dispatchPointer(stage, "pointermove", { clientX: 240, clientY: 215, pointerId: 9 });
    await dispatchPointer(stage, "pointerup", { pointerId: 9 });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }));
    });
    expect(stage.dataset.panMode).toBe("idle");

    // 重置恢复全幅自由选区并复原视图缩放
    await click(view.byTestID("image-crop-reset"));
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("1600 × 900");
    expect(view.byTestID("image-crop-aspect-select").textContent).toContain("自由");
  });

  test("commits full-frame JPEG/PNG crops, prevents re-entry, and keeps selection on failure", async () => {
    const env = installMockMediaEnv({ naturalWidth: 800, naturalHeight: 600 });
    activeRestore = env.restore;

    const committed: ImageCropCommitPayload[] = [];
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    let callCount = 0;
    const onClose = () => {
      closed += 1;
    };
    let closed = 0;

    const view = await render(
      <ImageCropModal
        open
        sourceURL="http://127.0.0.1:43210/media/photo.jpeg"
        sourceMimeType="image/jpeg"
        sourceName="photo.jpeg"
        onClose={onClose}
        onCommit={(payload) => {
          committed.push(payload);
          callCount += 1;
          if (callCount === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectFirst = reject;
            });
          }
          return new Promise<void>((resolve) => {
            resolveSecond = resolve;
          });
        }}
      />,
    );

    await waitFor(() => Boolean(view.queryTestID("image-crop-dimensions")), "crop ready");
    // 先切 1:1 产生非全幅裁剪框，验证失败后裁剪框完整保留
    await click(view.byTestID("image-crop-aspect-select"));
    await waitFor(
      () => Boolean(view.queryTestID("image-crop-aspect-option-1:1")),
      "aspect option visible before commit",
    );
    await click(view.byTestID("image-crop-aspect-option-1:1"));
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("600 × 600");

    const confirmBtn = view.byRole("button", "保存");
    await click(confirmBtn);
    await waitFor(() => committed.length === 1, "first commit started");
    expect(confirmBtn.getAttribute("aria-busy")).toBe("true");
    // 防重入：提交期间重复点击与按 Escape 均不触发二次提交或关闭
    await click(confirmBtn);
    await pressKey(view.byRole("dialog"), "Escape");
    await flushMicrotasks();
    expect(committed).toHaveLength(1);
    expect(closed).toBe(0);

    // 验证 JPEG 输出格式与裁剪参数
    expect(env.toBlobCalls[0]).toEqual({ type: "image/jpeg", quality: 0.95 });
    expect(committed[0]?.mimeType).toBe("image/jpeg");
    expect(committed[0]?.fileName).toBe("photo-crop.jpg");
    expect(committed[0]?.params).toEqual({
      x: 100,
      y: 0,
      width: 600,
      height: 600,
      source_width: 800,
      source_height: 600,
      aspect_ratio: "1:1",
    });

    // 模拟提交失败 -> 原位报错并保留 600 × 600 裁剪框
    await act(async () => {
      rejectFirst(new Error("network down"));
    });
    await waitFor(() => Boolean(view.queryRole("alert")), "commit error alert");
    expect(view.byRole("alert").textContent).toContain("保存裁剪图片失败");
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("600 × 600");
    expect(closed).toBe(0);

    // 重试成功
    await click(confirmBtn);
    await waitFor(() => committed.length === 2, "second commit started");
    await act(async () => {
      resolveSecond();
    });
    await waitFor(() => confirmBtn.getAttribute("aria-busy") !== "true", "commit settled");

    // 切为 PNG 源验证全幅未改动允许直接提交且导出 lossless PNG
    await view.rerender(
      <ImageCropModal
        open
        sourceURL="http://127.0.0.1:43210/media/sticker.gif"
        sourceMimeType="image/gif"
        sourceName="sticker.gif"
        onClose={onClose}
        onCommit={async (payload) => {
          committed.push(payload);
        }}
      />,
    );
    await waitFor(() => view.queryTestID("image-crop-dimensions")?.textContent === "800 × 600", "gif reloaded");
    await click(view.byRole("button", "保存"));
    await waitFor(() => committed.length === 3, "gif crop committed");
    expect(committed[2]?.mimeType).toBe("image/png");
    expect(committed[2]?.fileName).toBe("sticker-crop.png");
    expect(env.toBlobCalls[2]).toEqual({ type: "image/png", quality: undefined });
  });

  test("closes silently on Escape and Cancel while isolating underlying window keydown listeners", async () => {
    const env = installMockMediaEnv();
    activeRestore = env.restore;

    let closeCount = 0;
    const underlyingEvents: string[] = [];
    const onWindowKey = (event: KeyboardEvent) => {
      underlyingEvents.push(event.key);
    };
    window.addEventListener("keydown", onWindowKey);

    try {
      const view = await render(
        <ImageCropModal
          open
          sourceURL="http://127.0.0.1:43210/media/a.png"
          sourceMimeType="image/png"
          sourceName="a.png"
          onClose={() => {
            closeCount += 1;
          }}
          onCommit={async () => {}}
        />,
      );

      await waitFor(() => Boolean(view.queryTestID("image-crop-dimensions")), "modal ready");
      const dialog = view.byRole("dialog");
      // 底层快捷键不应被穿透
      await pressKey(dialog, "Delete");
      await pressKey(dialog, "z", { ctrlKey: true });
      expect(underlyingEvents).toEqual([]);

      await pressKey(dialog, "Escape");
      expect(closeCount).toBe(1);

      await click(view.byRole("button", "取消"));
      expect(closeCount).toBe(2);
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });

  test("guards modified crop selection behind 3-button unsaved confirmation dialog", async () => {
    const env = installMockMediaEnv({ naturalWidth: 1200, naturalHeight: 800 });
    activeRestore = env.restore;

    let closeCount = 0;
    const committed: ImageCropCommitPayload[] = [];
    const view = await render(
      <ImageCropModal
        open
        sourceURL="http://127.0.0.1:43210/media/dirty.png"
        sourceMimeType="image/png"
        sourceName="dirty.png"
        onClose={() => {
          closeCount += 1;
        }}
        onCommit={async (payload) => {
          committed.push(payload);
        }}
      />,
    );

    await waitFor(() => view.queryTestID("image-crop-dimensions")?.textContent === "1200 × 800", "crop ready");
    expect(document.querySelector(".image-editor-dialog")?.getAttribute("data-unsaved")).toBe("false");
    // 切换比例预设使选区变脏 -> 点击取消弹 3 键确认框
    await click(view.byTestID("image-crop-aspect-select"));
    await waitFor(
      () => Boolean(view.queryTestID("image-crop-aspect-option-1:1")),
      "aspect option 1:1 visible",
    );
    await click(view.byTestID("image-crop-aspect-option-1:1"));
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("800 × 800");
    expect(document.querySelector(".image-editor-dialog")?.getAttribute("data-unsaved")).toBe("true");

    await click(view.byRole("button", "取消"));
    expect(closeCount).toBe(0);
    await waitFor(() => Boolean(view.queryTestID("image-crop-unsaved-dialog")), "crop unsaved dialog open");

    // 继续编辑保留选区
    await click(view.byTestID("image-crop-unsaved-keep"));
    await waitFor(() => view.queryTestID("image-crop-unsaved-dialog") === null, "crop unsaved dialog closed");
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("800 × 800");

    // 按 Escape 弹确认框 -> 主动作提交裁剪
    await pressKey(view.byTestID("image-editor-stage"), "Escape");
    await waitFor(() => Boolean(view.queryTestID("image-crop-unsaved-dialog")), "crop unsaved dialog on Escape");
    await click(view.byTestID("image-crop-unsaved-commit"));
    await waitFor(() => committed.length === 1, "crop committed from unsaved dialog");
    expect(committed[0]?.params.aspect_ratio).toBe("1:1");

    // 点击取消 -> 放弃修改直接关闭
    await click(view.byRole("button", "取消"));
    await waitFor(() => Boolean(view.queryTestID("image-crop-unsaved-dialog")), "crop unsaved dialog reopened");
    await click(view.byTestID("image-crop-unsaved-discard"));
    expect(closeCount).toBe(1);
  });

  test("focuses stage on open, returns focus after pointer toolbar clicks and stage pointerdown, and keeps Space working for keyboard-focused buttons", async () => {
    const env = installMockMediaEnv({ naturalWidth: 1600, naturalHeight: 900 });
    activeRestore = env.restore;

    let closeCount = 0;
    const view = await render(
      <ImageCropModal
        open
        sourceURL="http://127.0.0.1:43210/media/focus-pan.png"
        sourceMimeType="image/png"
        sourceName="focus-pan.png"
        onClose={() => {
          closeCount += 1;
        }}
        onCommit={async () => {}}
      />,
    );

    await waitFor(() => Boolean(view.queryTestID("image-crop-dimensions")), "modal ready");
    const stage = view.byTestID("image-editor-stage");
    const closeBtn = view.byRole("button", "关闭编辑器");
    const checkerboard = stage.querySelector<HTMLElement>(".image-editor-checkerboard");
    expect(checkerboard).not.toBeNull();

    // 1. 初始焦点落在舞台容器而非关闭按钮，直接按住 Space 并左键拖动可真实平移且不关闭弹窗
    expect(document.activeElement).toBe(stage);
    expect(document.activeElement).not.toBe(closeBtn);
    const initialLeft = Number.parseFloat(checkerboard!.style.left);
    const initialTop = Number.parseFloat(checkerboard!.style.top);
    await pressKey(stage, " ", { code: "Space" });
    expect(stage.dataset.panMode).toBe("ready");
    await dispatchPointer(stage, "pointerdown", {
      clientX: 220,
      clientY: 220,
      button: 0,
      pointerId: 11,
    });
    expect(stage.dataset.panMode).toBe("panning");
    await dispatchPointer(stage, "pointermove", { clientX: 290, clientY: 255, pointerId: 11 });
    await dispatchPointer(stage, "pointerup", { pointerId: 11 });
    expect(Number.parseFloat(checkerboard!.style.left)).toBeCloseTo(initialLeft + 70, 1);
    expect(Number.parseFloat(checkerboard!.style.top)).toBeCloseTo(initialTop + 35, 1);
    let spaceKeyUpPrevented = false;
    await act(async () => {
      const event = new KeyboardEvent("keyup", {
        key: " ",
        code: "Space",
        bubbles: true,
        cancelable: true,
      });
      stage.dispatchEvent(event);
      spaceKeyUpPrevented = event.defaultPrevented;
    });
    expect(spaceKeyUpPrevented).toBe(true);
    expect(stage.dataset.panMode).toBe("idle");
    expect(closeCount).toBe(0);

    // 2. 指针点击（detail: 1）放大与比例预设按钮后焦点归还舞台，按/松 Space 不二次触发按钮
    const pointerClick = async (target: Element) => {
      await act(async () => {
        target.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
        );
      });
    };
    const zoomInBtn = view.byRole("button", "放大");
    const resetBtn = view.byTestID("image-crop-reset");
    await act(async () => {
      zoomInBtn.focus();
    });
    await pointerClick(zoomInBtn);
    expect(view.byTestID("image-editor-zoom").textContent).toBe("63%");
    expect(document.activeElement).toBe(stage);
    await pressKey(stage, " ", { code: "Space" });
    expect(stage.dataset.panMode).toBe("ready");
    await act(async () => {
      stage.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }));
    });
    expect(stage.dataset.panMode).toBe("idle");
    expect(view.byTestID("image-editor-zoom").textContent).toBe("63%");

    await act(async () => {
      resetBtn.focus();
    });
    await pointerClick(resetBtn);
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("1600 × 900");
    expect(document.activeElement).toBe(stage);
    await pressKey(stage, " ", { code: "Space" });
    expect(stage.dataset.panMode).toBe("ready");
    await act(async () => {
      stage.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }));
    });
    expect(stage.dataset.panMode).toBe("idle");
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("1600 × 900");

    // 3. 纯键盘聚焦工具栏按钮按 Space（detail: 0）仍放行给按钮，不误入平移态
    await act(async () => {
      zoomInBtn.focus();
    });
    let keydownPrevented = false;
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: " ",
        code: "Space",
        bubbles: true,
        cancelable: true,
      });
      zoomInBtn.dispatchEvent(event);
      keydownPrevented = event.defaultPrevented;
    });
    expect(keydownPrevented).toBe(false);
    expect(stage.dataset.panMode).toBe("idle");
    await click(zoomInBtn);
    expect(view.byTestID("image-editor-zoom").textContent).toBe("63%");
    expect(document.activeElement).toBe(zoomInBtn);

    // 4. 按钮持焦时在裁剪框或舞台空白处 pointerdown 会归还焦点至舞台
    const selection = view.byTestID("image-crop-selection");
    await dispatchPointer(selection, "pointerdown", { clientX: 432, clientY: 282, pointerId: 12 });
    await dispatchPointer(selection, "pointerup", { pointerId: 12 });
    expect(document.activeElement).toBe(stage);

    await act(async () => {
      zoomInBtn.focus();
    });
    expect(document.activeElement).toBe(zoomInBtn);
    await dispatchPointer(stage, "pointerdown", { clientX: 10, clientY: 10, pointerId: 13 });
    await dispatchPointer(stage, "pointerup", { pointerId: 13 });
    expect(document.activeElement).toBe(stage);
  });

  test("renders optional top toolbar, restores viewport on Escape during Space/middle pan without firing onEscapeDismiss, and yields to nested dialog", async () => {
    const env = installMockMediaEnv({ naturalWidth: 1600, naturalHeight: 900 });
    activeRestore = env.restore;

    let escapeDismissCount = 0;
    let closeCount = 0;
    let nestedCloseCount = 0;

    const renderShell = () => (
      <ImageEditorShell
        open
        title="Shell test"
        sourceURL="http://127.0.0.1:43210/media/pan-escape.png"
        hasUnsavedChanges={false}
        onClose={() => {
          closeCount += 1;
        }}
        onEscapeDismiss={() => {
          escapeDismissCount += 1;
        }}
        renderTopToolbar={(toolbar) => (
          <div data-testid="custom-top-toolbar">{toolbar.ready ? "ready" : "loading"}</div>
        )}
      />
    );

    const view = await render(renderShell());

    await waitFor(
      () => view.queryTestID("custom-top-toolbar")?.textContent === "ready",
      "top toolbar ready",
    );
    const stage = view.byTestID("image-editor-stage");
    const checkerboard = stage.querySelector<HTMLElement>(".image-editor-checkerboard")!;
    const releaseCalls: number[] = [];
    stage.releasePointerCapture = (pointerId: number) => {
      releaseCalls.push(pointerId);
    };

    const startLeft = Number.parseFloat(checkerboard.style.left);
    const startTop = Number.parseFloat(checkerboard.style.top);

    // 1. Space 平移中途按 Escape -> 恢复起拖视口、释放 capture、消费事件且不触发 onEscapeDismiss
    await pressKey(stage, " ", { code: "Space" });
    await dispatchPointer(stage, "pointerdown", {
      clientX: 200,
      clientY: 200,
      button: 0,
      pointerId: 21,
    });
    await dispatchPointer(stage, "pointermove", { clientX: 290, clientY: 260, pointerId: 21 });
    expect(Number.parseFloat(checkerboard.style.left)).toBeCloseTo(startLeft + 90, 1);
    expect(stage.dataset.panMode).toBe("panning");

    let escPrevented = false;
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      stage.dispatchEvent(event);
      escPrevented = event.defaultPrevented;
    });
    expect(escPrevented).toBe(true);
    expect(stage.dataset.panMode).toBe("ready");
    expect(Number.parseFloat(checkerboard.style.left)).toBeCloseTo(startLeft, 1);
    expect(Number.parseFloat(checkerboard.style.top)).toBeCloseTo(startTop, 1);
    expect(releaseCalls).toContain(21);
    expect(escapeDismissCount).toBe(0);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }));
    });

    // 2. 中键平移中途按 Escape -> 同样恢复并释放
    await dispatchPointer(stage, "pointerdown", {
      clientX: 300,
      clientY: 240,
      button: 1,
      pointerId: 22,
    });
    await dispatchPointer(stage, "pointermove", { clientX: 240, clientY: 190, pointerId: 22 });
    expect(Number.parseFloat(checkerboard.style.left)).toBeCloseTo(startLeft - 60, 1);
    await pressKey(window, "Escape");
    expect(stage.dataset.panMode).toBe("idle");
    expect(Number.parseFloat(checkerboard.style.left)).toBeCloseTo(startLeft, 1);
    expect(Number.parseFloat(checkerboard.style.top)).toBeCloseTo(startTop, 1);
    expect(releaseCalls).toContain(22);
    expect(escapeDismissCount).toBe(0);

    // 3. 空闲态按 Escape 触发 onEscapeDismiss 而非直接 onClose
    await pressKey(stage, "Escape");
    expect(escapeDismissCount).toBe(1);
    expect(closeCount).toBe(0);

    // 4. 嵌套弹窗打开期间壳体放行 Space/Escape，不误吞确认框事件
    await view.rerender(
      <>
        {renderShell()}
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) nestedCloseCount += 1;
          }}
        >
          <DialogContent size="compact">
            <DialogTitle>Nested confirm</DialogTitle>
            <button type="button" onClick={() => (nestedCloseCount += 1)}>
              Keep
            </button>
          </DialogContent>
        </Dialog>
      </>,
    );
    const nestedBtn = view.byRole("button", "Keep");
    await pressKey(nestedBtn, "Escape");
    expect(nestedCloseCount).toBe(1);
    expect(escapeDismissCount).toBe(1);

    // 嵌套弹窗持焦时按 Space 也不被壳体拦截
    let spacePrevented = false;
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: " ",
        code: "Space",
        bubbles: true,
        cancelable: true,
      });
      nestedBtn.dispatchEvent(event);
      spacePrevented = event.defaultPrevented;
    });
    expect(spacePrevented).toBe(false);
  });
});
