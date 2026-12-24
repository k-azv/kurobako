import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { ImageCropModal } from "@/features/image-editor/ImageCropModal";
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
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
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

    await click(view.byRole("button", "1:1"));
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
    await click(view.byRole("button", "重置"));
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("1600 × 900");
    expect(view.byRole("button", "自由").getAttribute("aria-pressed")).toBe("true");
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
    await click(view.byRole("button", "1:1"));
    expect(view.byTestID("image-crop-dimensions").textContent).toBe("600 × 600");

    const confirmBtn = view.byRole("button", "确认裁剪");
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
    await click(view.byRole("button", "确认裁剪"));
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
});
