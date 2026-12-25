import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, useContext } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createAppQueryClient, queryKeys } from "@/api/queries";
import { SettingsModalActionsContext } from "@/components/shared/settingsModalContext";
import type {
  CanvasOverlaySlotProps,
  DerivedImageEditTarget,
} from "@/components/shared/workspaceContracts";
import { menuPointAnchor } from "@/components/ui/menu";
import { Canvas } from "@/features/canvas/Canvas";
import {
  RECENTLY_CREATED_EDGE_FADE_MS,
  RECENTLY_CREATED_EDGE_HOLD_MS,
} from "@/features/canvas/canvasConnectionFeedback";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import {
  CanvasConnectionVisibilityContext,
  PlaybackSuspensionContext,
} from "@/features/canvas/contexts";
import { canvasStore } from "@/features/canvas/canvasStore";
import { ImageInpaintModal } from "@/features/image-editor/ImageInpaintModal";
import { MediaViewer } from "@/features/media/MediaViewer";
import type { ImageInpaintCommitPayload } from "@/lib/imageInpaint";
import * as mediaOrigin from "@/lib/mediaOrigin";
import { setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import {
  Assets,
  Generation,
  type AssetDerivation,
  type CanvasNode,
  type ImageInpaintModelsResult,
  type ModelSummary,
  type NodeVersion,
} from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import {
  click,
  dispatchPointer,
  flushMicrotasks,
  pressKey,
  render,
  setInput,
  waitFor,
} from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

const MINIMAX_MODEL: ModelSummary = {
  provider_id: "prov-mm",
  provider_name: "MiniMax Official",
  model_id: "MiniMax-H3-Image",
  display_name: "MiniMax H3 Image",
  node_kind: "image",
  binding_display_name: "MiniMax H3 Image",
};

const CUSTOM_MODEL: ModelSummary = {
  provider_id: "prov-relay",
  provider_name: "Relay",
  model_id: "mm-h3-relay",
  display_name: "Relay H3",
  node_kind: "image",
  binding_display_name: "MiniMax Image",
};

function createStageRect(width = 800, height = 400): DOMRect {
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

function requestURLString(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq === 0) return (px - ax) ** 2 + (py - ay) ** 2;
  const ratio = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  return (px - (ax + ratio * abx)) ** 2 + (py - (ay + ratio * aby)) ** 2;
}

function buildMockCanvas2D(
  canvas: HTMLCanvasElement,
  canvasPixels: WeakMap<HTMLCanvasElement, Uint8ClampedArray>,
): CanvasRenderingContext2D {
  const ensureBuffer = (target: HTMLCanvasElement): Uint8ClampedArray => {
    const size = Math.max(0, target.width) * Math.max(0, target.height) * 4;
    let buf = canvasPixels.get(target);
    if (!buf || buf.length !== size) {
      buf = new Uint8ClampedArray(size);
      canvasPixels.set(target, buf);
    }
    return buf;
  };
  let arc: { cx: number; cy: number; radius: number } | null = null;
  let pts: Array<{ px: number; py: number }> = [];
  const ctx = {
    globalCompositeOperation: "source-over",
    fillStyle: "#ffffff",
    strokeStyle: "#ffffff",
    lineWidth: 4,
    lineCap: "round",
    lineJoin: "round",
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "high",
    clearRect() {
      ensureBuffer(canvas).fill(0);
    },
    fillRect() {
      const buf = ensureBuffer(canvas);
      if (ctx.globalCompositeOperation !== "source-in") {
        buf.fill(255);
        return;
      }
      for (let idx = 3; idx < buf.length; idx += 4) {
        if (buf[idx]! <= 0) continue;
        buf[idx - 3] = 255;
        buf[idx - 2] = 40;
        buf[idx - 1] = 40;
        buf[idx] = 140;
      }
    },
    drawImage(src: unknown) {
      const buf = ensureBuffer(canvas);
      if (src instanceof HTMLCanvasElement) {
        const srcBuf = ensureBuffer(src);
        buf.set(srcBuf.subarray(0, Math.min(buf.length, srcBuf.length)));
        return;
      }
      for (let idx = 0; idx < buf.length; idx += 4) {
        buf[idx] = 40;
        buf[idx + 1] = 80;
        buf[idx + 2] = 120;
        buf[idx + 3] = 255;
      }
    },
    beginPath() {
      arc = null;
      pts = [];
    },
    arc(cx: number, cy: number, radius: number) {
      arc = { cx, cy, radius };
    },
    fill() {
      if (!arc) return;
      const buf = ensureBuffer(canvas);
      const radiusSq = arc.radius * arc.radius;
      const erasing = ctx.globalCompositeOperation === "destination-out";
      for (let row = 0; row < canvas.height; row += 1) {
        for (let col = 0; col < canvas.width; col += 1) {
          if ((col + 0.5 - arc.cx) ** 2 + (row + 0.5 - arc.cy) ** 2 > radiusSq) continue;
          const offset = (row * canvas.width + col) * 4;
          if (erasing) buf[offset + 3] = 0;
          else buf.fill(255, offset, offset + 4);
        }
      }
    },
    moveTo(px: number, py: number) {
      pts.push({ px, py });
    },
    lineTo(px: number, py: number) {
      pts.push({ px, py });
    },
    stroke() {
      if (pts.length < 2) return;
      const buf = ensureBuffer(canvas);
      const radiusSq = (ctx.lineWidth / 2) ** 2;
      const erasing = ctx.globalCompositeOperation === "destination-out";
      for (let idx = 1; idx < pts.length; idx += 1) {
        const prev = pts[idx - 1]!;
        const next = pts[idx]!;
        for (let row = 0; row < canvas.height; row += 1) {
          for (let col = 0; col < canvas.width; col += 1) {
            if (pointToSegmentDistSq(col + 0.5, row + 0.5, prev.px, prev.py, next.px, next.py) > radiusSq) continue;
            const offset = (row * canvas.width + col) * 4;
            if (erasing) buf[offset + 3] = 0;
            else buf.fill(255, offset, offset + 4);
          }
        }
      }
    },
    getImageData(_sx: number, _sy: number, sw: number, sh: number) {
      return { width: sw, height: sh, data: ensureBuffer(canvas).slice(0, sw * sh * 4) };
    },
    putImageData(
      imageData: { data: Uint8ClampedArray; width: number; height: number },
      dx: number,
      dy: number,
    ) {
      const buf = ensureBuffer(canvas);
      for (let row = 0; row < imageData.height; row += 1) {
        const dstRow = dy + row;
        if (dstRow < 0 || dstRow >= canvas.height) continue;
        for (let col = 0; col < imageData.width; col += 1) {
          const dstCol = dx + col;
          if (dstCol < 0 || dstCol >= canvas.width) continue;
          const srcOffset = (row * imageData.width + col) * 4;
          const dstOffset = (dstRow * canvas.width + dstCol) * 4;
          buf[dstOffset] = imageData.data[srcOffset]!;
          buf[dstOffset + 1] = imageData.data[srcOffset + 1]!;
          buf[dstOffset + 2] = imageData.data[srcOffset + 2]!;
          buf[dstOffset + 3] = imageData.data[srcOffset + 3]!;
        }
      }
    },
  };
  return ctx as unknown as CanvasRenderingContext2D;
}

interface MockInpaintEnvOptions {
  naturalWidth?: number;
  naturalHeight?: number;
  onGenerate?: (url: URL, init: RequestInit | undefined) => Promise<Response> | Response;
}

function installMockInpaintEnv(options: MockInpaintEnvOptions = {}) {
  const naturalWidth = options.naturalWidth ?? 40;
  const naturalHeight = options.naturalHeight ?? 30;
  const generateCalls: Array<{ form: FormData; signal: AbortSignal | null }> = [];
  const canvasPixels = new WeakMap<HTMLCanvasElement, Uint8ClampedArray>();
  let urlSeq = 0;
  const originSpy = spyOn(mediaOrigin, "ensureMediaOrigin").mockResolvedValue(undefined);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(requestURLString(input));
    if (url.pathname === "/upload/image-inpaint-generate") {
      generateCalls.push({ form: init?.body as FormData, signal: init?.signal ?? null });
      if (options.onGenerate) return options.onGenerate(url, init);
    }
    return new Response(new Uint8Array([137, 80, 78, 71, 1]), {
      status: 200,
      headers: { "Content-Type": "image/png" },
    });
  }) as typeof fetch;

  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = {
    call: async (method: string) =>
      method === "Assets.ImageUploadURL" ? "http://127.0.0.1:41234/upload?token=tok" : undefined,
  };
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = () => `blob:inpaint-mock-${(urlSeq += 1)}`;
  URL.revokeObjectURL = () => {};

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
      if (value) queueMicrotask(() => this.currentSrc === value && this.onload?.());
    }
  }
  globalThis.Image = MockImage as unknown as typeof Image;

  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalToBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) {
    return buildMockCanvas2D(this, canvasPixels);
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toBlob = function (callback, type) {
    callback(new Blob([new Uint8Array([1, 2, 3, 4])], { type: type ?? "image/png" }));
  };

  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const originalGetBoundingClientRectDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "getBoundingClientRect",
  );
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.dataset?.testid === "image-editor-stage" || this.dataset?.testid === "image-inpaint-overlay") {
      return createStageRect(800, 400);
    }
    return originalGetBoundingClientRect.call(this);
  };

  return {
    generateCalls,
    restore: () => {
      originSpy.mockRestore();
      globalThis.fetch = originalFetch;
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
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
    },
  };
}

let activeRestore: (() => void) | null = null;

beforeEach(() => {
  activeRestore = null;
  setLocaleForTest("zh-Hans");
});

afterEach(() => {
  activeRestore?.();
  activeRestore = null;
});

async function renderInpaintModal(options: {
  modelsResult?: ImageInpaintModelsResult;
  onClose?: () => void;
  onCommit?: (payload: ImageInpaintCommitPayload) => Promise<void>;
  onOpenSettings?: (section?: string) => void;
}) {
  const queryClient = createAppQueryClient();
  let currentModels = options.modelsResult ?? {
    protected_mode: false,
    models: [MINIMAX_MODEL],
  };
  const modelsSpy = spyOn(Generation, "listImageInpaintModels").mockImplementation(
    async () => currentModels,
  );
  const view = await render(
    <QueryClientProvider client={queryClient}>
      <SettingsModalActionsContext
        value={{
          openForOwner: (_owner, opts) => options.onOpenSettings?.(opts?.section),
          closeForOwner: () => {},
          releaseOwner: () => {},
        }}
      >
        <ImageInpaintModal
          open
          projectID="proj-1"
          sourceNodeID="node-1"
          sourceAssetID="asset-1"
          sourceURL="http://127.0.0.1:41234/media/source.png"
          sourceName="原图.png"
          onClose={options.onClose ?? (() => {})}
          onCommit={options.onCommit ?? (async () => {})}
        />
      </SettingsModalActionsContext>
    </QueryClientProvider>,
  );
  await waitFor(
    () => Boolean(view.queryTestID("image-inpaint-overlay")),
    "inpaint overlay ready",
  );
  return {
    view,
    queryClient,
    setModels: (next: ImageInpaintModelsResult) => {
      currentModels = next;
    },
    restore: () => modelsSpy.mockRestore(),
  };
}

async function paintCenterStroke(overlay: HTMLElement, pointerId = 1) {
  await dispatchPointer(overlay, "pointerdown", { clientX: 400, clientY: 200, pointerId });
  await dispatchPointer(overlay, "pointermove", { clientX: 420, clientY: 200, pointerId });
  await dispatchPointer(overlay, "pointerup", { clientX: 420, clientY: 200, pointerId });
}

describe("ImageInpaintModal core controls and cancel boundaries", () => {
  test("supports brush/eraser shortcuts, brush stepping, local undo/redo, clear, Space cursor hiding, prompt focus isolation, and 4000-rune submit guard", async () => {
    const env = installMockInpaintEnv({ naturalWidth: 40, naturalHeight: 30 });
    const modal = await renderInpaintModal({});
    activeRestore = () => {
      modal.restore();
      env.restore();
    };

    const overlay = modal.view.byTestID("image-inpaint-overlay");
    const stage = modal.view.byTestID("image-editor-stage");
    const brushBtn = modal.view.byRole<HTMLButtonElement>("button", "画笔");
    const eraserBtn = modal.view.byRole<HTMLButtonElement>("button", "橡皮擦");
    const undoBtn = modal.view.byRole<HTMLButtonElement>("button", "撤销笔画");
    const redoBtn = modal.view.byRole<HTMLButtonElement>("button", "重做笔画");
    const clearBtn = modal.view.byRole<HTMLButtonElement>("button", "清空选区");
    const submitBtn = modal.view.byRole<HTMLButtonElement>("button", "开始重绘");
    const promptInput = modal.view.byRole<HTMLTextAreaElement>("textbox", "修改提示词");

    expect(brushBtn.getAttribute("aria-pressed")).toBe("true");
    expect(submitBtn.disabled).toBe(true);
    expect(undoBtn.disabled).toBe(true);

    // 悬停显示圆形笔刷光标，按住 Space 自动隐藏
    await dispatchPointer(overlay, "pointermove", { clientX: 400, clientY: 200 });
    expect(modal.view.queryTestID("image-inpaint-brush-cursor")).not.toBeNull();
    await pressKey(stage, " ", { code: "Space" });
    expect(modal.view.queryTestID("image-inpaint-brush-cursor")).toBeNull();
    await act(async () => {
      stage.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }));
    });

    // B/E 切换画笔橡皮擦与 [ / ] 调整笔刷读数
    await pressKey(stage, "e");
    expect(eraserBtn.getAttribute("aria-pressed")).toBe("true");
    await pressKey(stage, "b");
    expect(brushBtn.getAttribute("aria-pressed")).toBe("true");
    const beforeBrush = modal.view.byTestID("image-inpaint-brush-size").textContent;
    await pressKey(stage, "]");
    expect(modal.view.byTestID("image-inpaint-brush-size").textContent).not.toBe(beforeBrush);
    await pressKey(stage, "[");
    expect(modal.view.byTestID("image-inpaint-brush-size").textContent).toBe(beforeBrush);

    // 涂抹一笔后仍因空提示词禁用；填入提示词启用；超 4000 Unicode 码点禁用
    await paintCenterStroke(overlay);
    expect(undoBtn.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(true);

    await setInput(promptInput, "把杯子换成🌸");
    expect(submitBtn.disabled).toBe(false);

    // 焦点位于提示词输入框时放行原生按键并隔离底层画布快捷键
    const leakedKeys: string[] = [];
    const onWindowKey = (event: KeyboardEvent) => {
      leakedKeys.push(event.key);
    };
    window.addEventListener("keydown", onWindowKey);
    try {
      await act(async () => {
        promptInput.focus();
      });
      await pressKey(promptInput, "e");
      await pressKey(promptInput, "z", { ctrlKey: true });
      await pressKey(promptInput, " ");
      expect(brushBtn.getAttribute("aria-pressed")).toBe("true");
      expect(undoBtn.disabled).toBe(false);
      expect(leakedKeys).toEqual([]);
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }

    // 超 4000 个 emoji/字符禁用提交
    await setInput(promptInput, "🌸".repeat(4001));
    expect(submitBtn.disabled).toBe(true);
    await setInput(promptInput, "换成花束");
    expect(submitBtn.disabled).toBe(false);

    // 本地撤销 / 重做 / 清空
    await pressKey(stage, "z", { ctrlKey: true });
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(true);
    await pressKey(stage, "z", { ctrlKey: true, shiftKey: true });
    expect(redoBtn.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(false);
    await pressKey(stage, "z", { ctrlKey: true });
    await pressKey(stage, "y", { ctrlKey: true });
    expect(submitBtn.disabled).toBe(false);
    await click(clearBtn);
    expect(submitBtn.disabled).toBe(true);
  });

  test("shows notice banner for empty/protected model states, opens provider settings, auto-refreshes, and supports multi-model switching", async () => {
    const env = installMockInpaintEnv();
    const openedSections: Array<string | undefined> = [];
    const modal = await renderInpaintModal({
      modelsResult: { protected_mode: false, models: [] },
      onOpenSettings: (section) => openedSections.push(section),
    });
    activeRestore = () => {
      modal.restore();
      env.restore();
    };

    await waitFor(
      () => Boolean(modal.view.queryTestID("image-inpaint-model-notice")),
      "no models notice shown",
    );
    expect(modal.view.byTestID("image-inpaint-model-notice").textContent).toContain(
      "MiniMax-H3-Image",
    );
    await click(modal.view.byTestID("image-inpaint-manage-providers"));
    expect(openedSections).toEqual(["providers"]);

    // 刷新为只读保护态
    modal.setModels({ protected_mode: true, models: [] });
    await act(async () => {
      await modal.queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
    });
    await waitFor(
      () =>
        modal.view
          .queryTestID("image-inpaint-model-notice")
          ?.textContent?.includes("只读保护态") ?? false,
      "protected mode notice shown",
    );

    // 刷新为多模型 -> 提示横幅消失、默认选中 MiniMax-H3-Image 且可切换
    modal.setModels({ protected_mode: false, models: [MINIMAX_MODEL, CUSTOM_MODEL] });
    await act(async () => {
      await modal.queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
    });
    await waitFor(
      () => modal.view.queryTestID("image-inpaint-model-notice") === null,
      "notice cleared after models enabled",
    );
    const modelTrigger = modal.view.byTestID("image-inpaint-model-select");
    expect(modelTrigger.textContent).toContain("MiniMax H3 Image");
    await act(async () => {
      modelTrigger.focus();
      modelTrigger.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
      );
    });
    expect(document.activeElement).not.toBe(modal.view.byTestID("image-editor-stage"));
    await waitFor(
      () => Boolean(modal.view.queryRole("option", /Relay H3/)),
      "multi-model option visible",
    );
    await click(modal.view.byRole("option", /Relay H3/));
    await flushMicrotasks(2);
    expect(modelTrigger.textContent).toContain("Relay H3");
  });

  test("enforces generating abort cutoff without committing, locks committing cancel/close, and retains mask and prompt on provider errors", async () => {
    let resolvePendingGenerate!: (res: Response) => void;
    let generateMode: "hang" | "rate_limited" | "ok" = "hang";
    const env = installMockInpaintEnv({
      onGenerate: () => {
        if (generateMode === "hang") {
          return new Promise<Response>((resolve) => {
            resolvePendingGenerate = resolve;
          });
        }
        if (generateMode === "rate_limited") {
          return new Response('kurobako_err:{"code":"rate_limited"}', {
            status: 429,
            headers: { "Content-Type": "text/plain" },
          });
        }
        return new Response(new Uint8Array([137, 80, 78, 71, 1]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      },
    });
    let closeCalls = 0;
    let commitCalls = 0;
    let resolveCommit!: () => void;
    const modal = await renderInpaintModal({
      onClose: () => {
        closeCalls += 1;
      },
      onCommit: () => {
        commitCalls += 1;
        return new Promise<void>((resolve) => {
          resolveCommit = resolve;
        });
      },
    });
    activeRestore = () => {
      modal.restore();
      env.restore();
    };

    const overlay = modal.view.byTestID("image-inpaint-overlay");
    const promptInput = modal.view.byRole<HTMLTextAreaElement>("textbox", "修改提示词");
    const submitBtn = modal.view.byRole<HTMLButtonElement>("button", "开始重绘");
    const closeBtn = modal.view.byRole<HTMLButtonElement>("button", "关闭编辑器");

    await paintCenterStroke(overlay);
    await setInput(promptInput, "把背景换成海边");
    await click(submitBtn);

    // generating 阶段：锁 ×、Escape、提示词、涂抹；取消按钮切为「取消重绘」
    await waitFor(() => env.generateCalls.length === 1, "generation started");
    expect(closeBtn.disabled).toBe(true);
    expect(promptInput.disabled).toBe(true);
    expect(submitBtn.getAttribute("aria-busy")).toBe("true");
    await pressKey(modal.view.byRole("dialog"), "Escape");
    expect(closeCalls).toBe(0);

    const cancelActiveBtn = modal.view.byRole<HTMLButtonElement>("button", "取消重绘");
    expect(cancelActiveBtn.disabled).toBe(false);
    await click(cancelActiveBtn);
    expect(env.generateCalls[0]?.signal?.aborted).toBe(true);

    // 响应边界即使返回 200 也绝不进入合成或落盘，保留蒙版与提示词
    await act(async () => {
      resolvePendingGenerate(
        new Response(new Uint8Array([137, 80, 78, 71, 1]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        }),
      );
    });
    await flushMicrotasks(4);
    expect(commitCalls).toBe(0);
    expect(promptInput.value).toBe("把背景换成海边");
    expect(modal.view.byRole<HTMLButtonElement>("button", "开始重绘").disabled).toBe(false);
    expect(closeBtn.disabled).toBe(false);

    // 供应商错误码原位本地化提示，保留蒙版与提示词
    generateMode = "rate_limited";
    await click(modal.view.byRole("button", "开始重绘"));
    await waitFor(() => Boolean(modal.view.queryRole("alert")), "rate limited alert");
    expect(modal.view.byRole("alert").textContent).toBe("请求过于频繁，请稍后重试");
    expect(promptInput.value).toBe("把背景换成海边");
    expect(modal.view.byRole<HTMLButtonElement>("button", "开始重绘").disabled).toBe(false);

    // committing 阶段：禁用取消、× 与 Escape 直至落盘结算
    generateMode = "ok";
    await click(modal.view.byRole("button", "开始重绘"));
    await waitFor(() => commitCalls === 1, "commit started");
    expect(modal.view.byRole<HTMLButtonElement>("button", "取消").disabled).toBe(true);
    expect(closeBtn.disabled).toBe(true);
    await pressKey(modal.view.byRole("dialog"), "Escape");
    expect(closeCalls).toBe(0);
    await act(async () => {
      resolveCommit();
    });
    await waitFor(() => !closeBtn.disabled, "commit settled");
  });
});

const imagePreview = (name: string, overrides: Partial<ReturnType<typeof makeMediaPreview>> = {}) =>
  makeMediaPreview({
    name,
    media_url: `/media/${encodeURIComponent(name)}.png`,
    mime_type: "image/png",
    size_bytes: 2048,
    width: 1280,
    height: 720,
    has_metadata: false,
    has_derivation: false,
    ...overrides,
  });

const noop = () => {};
const noopMenuCallbacks = {
  onClose: noop, onAdd: noop, onImportLocal: noop, onFitView: noop, onPreview: noop,
  extractFrame: { onExtractFrame: noop, getVideoTimeMs: () => 0 },
  onCrop: noop, onAnnotate: noop, onAngle: noop, onMetadata: noop, onReplace: noop, onExport: noop, onSaveLibrary: noop,
  onSavePrompt: noop, onEditText: noop, onRename: noop, onCopyNodes: noop,
  onPasteAtPoint: noop, onDeleteNodes: noop, onDeleteSelection: noop,
  onExportSelection: noop, onDisconnect: noop,
};

const sampleInpaintPayload = (): ImageInpaintCommitPayload => ({
  blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" }),
  fileName: "shot-inpaint.png",
  mimeType: "image/png",
  params: {
    prompt: "把杯子换成一束花",
    provider_id: "prov-mm", provider_name: "MiniMax Official",
    model_id: "MiniMax-H3-Image", model_display_name: "MiniMax H3 Image",
    resolution: "1K", source_width: 800, source_height: 800,
    mask_bounds: { x: 100, y: 80, width: 200, height: 160 }, mask_coverage: 0.05,
  },
});

describe("Image inpaint dual entries, canvas orchestration, and source info drawer", () => {
  test("places context menu inpaint right below crop, exempts taskLocked, hides on ineligible nodes, and hides save-prompt for derived nodes", async () => {
    const inpaintedIDs: string[] = [];
    const imageRecord = makeCanvasNode({
      node: makeNode({ id: "img-1", type: "image", current_asset_id: "asset-img-1", media: imagePreview("原图", { has_metadata: false, has_derivation: true }) }),
    });
    const view = await render(
      <CanvasContextMenu
        {...noopMenuCallbacks}
        onInpaint={(nodeID) => inpaintedIDs.push(nodeID)}
        record={imageRecord}
        menu={{ kind: "node", anchor: menuPointAnchor(20, 20), returnFocus: null, nodeID: "img-1", selectedIDs: ["img-1"], taskLocked: true }}
      />,
    );
    const cropItem = view.byTestID("node-context-crop");
    const annotateItem = view.byTestID("node-context-annotate");
    const inpaintItem = view.byTestID("node-context-inpaint");
    expect(cropItem.nextElementSibling).toBe(annotateItem);
    expect(annotateItem.nextElementSibling).toBe(inpaintItem);
    expect(inpaintItem.textContent).toContain("局部重绘");
    expect(inpaintItem.hasAttribute("data-disabled")).toBe(false);
    expect(view.queryTestID("node-context-save-prompt")).toBeNull();
    expect(view.byTestID("node-context-metadata").textContent).toContain("来源信息");
    await click(inpaintItem);
    expect(inpaintedIDs).toEqual(["img-1"]);
    await view.unmount();

    for (const ineligible of [
      makeCanvasNode({ node: makeNode({ id: "empty-img", type: "image", media: undefined }) }),
      makeCanvasNode({ node: makeNode({ id: "vid-1", type: "video", media: imagePreview("v") }) }),
      makeCanvasNode({ node: makeNode({ id: "aud-1", type: "audio", media: imagePreview("a") }) }),
      makeCanvasNode({ node: makeNode({ id: "txt-1", type: "text", media: undefined }) }),
    ]) {
      const otherView = await render(
        <CanvasContextMenu
          {...noopMenuCallbacks}
          onInpaint={(nodeID) => inpaintedIDs.push(nodeID)}
          record={ineligible}
          menu={{ kind: "node", anchor: menuPointAnchor(20, 20), returnFocus: null, nodeID: ineligible.node.id, selectedIDs: [ineligible.node.id], taskLocked: false }}
        />,
      );
      expect(otherView.queryTestID("node-context-inpaint")).toBeNull();
      await otherView.unmount();
    }
  });

  test("exposes MediaViewer inpaint orb and stage menu for canvas image versions and renders image_inpaint source info with model snapshot fallback", async () => {
    const inpaintTargets: DerivedImageEditTarget[] = [];
    const v1: NodeVersion = makeVersion({ id: "v1", version_number: 1, output_asset_id: "asset-v1", created_at: 1, media: imagePreview("版本1") });
    const v2: NodeVersion = makeVersion({ id: "v2", version_number: 2, output_asset_id: "asset-v2", created_at: 2, media: imagePreview("版本2") });
    const viewerView = await render(
      <MediaViewer
        value={{ nodeID: "node-src", source: "project-asset", assetID: "asset-v1", versionID: "v1", selectedVersionID: "v2", versions: [v1, v2], kind: "image", media: v1.media!, taskLocked: true }}
        close={noop} exportMedia={noop} exportState={{ status: "idle" }}
        onEditImage={(target) => {
          if (target.mode === "inpaint") inpaintTargets.push(target);
        }}
      />,
    );
    const cropOrb = viewerView.byTestID("viewer-crop-button");
    const annotateOrb = viewerView.byTestID("viewer-annotate-button");
    const inpaintOrb = viewerView.byTestID<HTMLButtonElement>("viewer-inpaint-button");
    expect(cropOrb.nextElementSibling).toBe(annotateOrb);
    expect(annotateOrb.nextElementSibling).toBe(inpaintOrb);
    expect(inpaintOrb.disabled).toBe(false);
    await click(inpaintOrb);
    expect(inpaintTargets).toEqual([
      { mode: "inpaint", sourceNodeID: "node-src", sourceAssetID: "asset-v1", media: v1.media! },
    ]);
    await act(async () => {
      viewerView.byTestID("media-viewer-stage").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
    });
    await flushMicrotasks(2);
    await click(viewerView.byTestID("viewer-stage-inpaint"));
    expect(inpaintTargets).toHaveLength(2);
    await viewerView.unmount();

    const libView = await render(
      <MediaViewer
        value={{ source: "library-item", blobID: "blob-1", kind: "image", media: imagePreview("库素材") }}
        close={noop} exportMedia={noop} exportState={{ status: "idle" }}
        onEditImage={(target) => {
          if (target.mode === "inpaint") inpaintTargets.push(target);
        }}
      />,
    );
    expect(libView.queryTestID("viewer-inpaint-button")).toBeNull();
    await libView.unmount();

    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    let currentDerivation: AssetDerivation = {
      asset_id: "asset-inpaint", project_id: "proj-1", operation: "image_inpaint", created_at: 10,
      params_json: JSON.stringify({
        prompt: "把杯子换成一束白花", provider_id: "prov-mm", provider_name: "MiniMax Official",
        model_id: "MiniMax-H3-Image", model_display_name: "MiniMax H3 Image", resolution: "2K",
        source_width: 1280, source_height: 720, mask_bounds: { x: 120, y: 80, width: 240, height: 180 }, mask_coverage: 0.047,
      }),
      inputs: [{ slot_index: 0, role: "source", kind: "image", name: "原图素材.png", input_asset_id: "asset-origin", input_blob_id: "blob-origin", removed: false }],
    };
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockImplementation(async () => currentDerivation);
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-origin": imagePreview("原图素材", { media_url: "/media/origin.png" }),
    });
    try {
      const infoView = await render(
        <MediaViewer
          value={{ nodeID: "node-inpaint", source: "project-asset", assetID: "asset-inpaint", kind: "image", metadataOpen: true, media: imagePreview("重绘结果", { has_metadata: false, has_derivation: true }) }}
          close={noop} exportMedia={noop} exportState={{ status: "idle" }}
          onApplyVersionConfig={async () => ({ status: "applied", message: "" })} onEditImage={noop}
        />,
      );
      await waitFor(() => Boolean(infoView.queryTestID("viewer-derivation-prompt")), "inpaint source info loaded");
      const panel = infoView.byTestID("viewer-metadata-panel");
      expect(infoView.byTestID("viewer-derivation-operation").textContent).toContain("局部重绘");
      expect(infoView.byTestID("viewer-derivation-prompt").textContent).toBe("把杯子换成一束白花");
      expect(infoView.byTestID("viewer-parameter-model").textContent).toContain("MiniMax H3 Image · MiniMax Official");
      expect(infoView.byTestID("viewer-parameter-output_size").textContent).toContain("1280×720");
      expect(infoView.byTestID("viewer-parameter-mask_bounds").textContent).toContain("240×180");
      expect(infoView.byTestID("viewer-parameter-mask_coverage").textContent).toContain("4.7%");
      expect(infoView.queryTestID("viewer-apply-config")).toBeNull();
      expect(infoView.queryTestID("viewer-copy-prompt")).toBeNull();
      expect(infoView.queryTestID("viewer-metadata-prompt")).toBeNull();
      expect(panel.querySelector(".viewer-stage-chrome")).toBeNull();
      expect(infoView.byTestID("media-viewer").querySelector(".viewer-inspector-slot")?.contains(document.querySelector(".viewer-stage-chrome"))).toBe(false);
      await infoView.unmount();

      currentDerivation = {
        ...currentDerivation,
        params_json: JSON.stringify({
          prompt: "补全边缘", provider_id: "prov-mm", provider_name: "", model_id: "custom-h3-id",
          model_display_name: "", resolution: "1K", source_width: 640, source_height: 480,
          mask_bounds: { x: 0, y: 0, width: 64, height: 64 }, mask_coverage: 0.013,
        }),
        inputs: [{ slot_index: 0, role: "source", kind: "image", name: "已删除原图.png", input_asset_id: "", input_blob_id: "", removed: true }],
      };
      const fallbackView = await render(
        <MediaViewer
          value={{ nodeID: "node-inpaint-2", source: "project-asset", assetID: "asset-inpaint", kind: "image", metadataOpen: true, media: imagePreview("重绘结果2", { has_metadata: false, has_derivation: true }) }}
          close={noop} exportMedia={noop} exportState={{ status: "idle" }}
        />,
      );
      await waitFor(() => Boolean(fallbackView.queryTestID("metadata-input-removed-0")), "removed source placeholder shown");
      expect(fallbackView.byTestID("viewer-parameter-model").textContent).toContain("custom-h3-id");
      expect(fallbackView.byTestID("metadata-input-removed-0").textContent).toContain("已移除");
      await fallbackView.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });

  test("switches cleanly from MediaViewer to ImageInpaintModal, commits with source_width/source_height placement, echoes hidden edges, and focuses from notice", async () => {
    const clock = installFakeClock(150);
    const project = makeProject({ id: "proj-inpaint", viewport: { x: 0, y: 0, zoom: 1 } });
    const sourceMedia = imagePreview("原图", { width: 800, height: 800 });
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({
          id: "src-1",
          type: "image",
          name: "分镜二",
          media: sourceMedia,
          current_asset_id: "asset-src-1",
          node_references: [],
        }),
        x: 100,
        y: 100,
        width: 224,
        height: 224,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "blocker-1",
          type: "image",
          name: "占位",
          media: imagePreview("占位", { width: 224, height: 224 }),
          current_asset_id: "asset-blocker",
        }),
        x: 360,
        y: 100,
        width: 224,
        height: 224,
      }),
    ];
    const uploads: URL[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(requestURLString(input));
      if (url.pathname === "/upload/derived-image-node") {
        uploads.push(url);
        const created = makeCanvasNode({
          node: makeNode({
            id: "inpaint-1",
            type: "image",
            name: "分镜二 局部重绘",
            name_is_auto: true,
            type_locked: true,
            current_asset_id: "asset-inpaint-1",
            node_references: [
              {
                source_node_id: "src-1",
                source_type: "image",
                current_asset_id: "asset-src-1",
                media: sourceMedia,
              },
            ],
            media: imagePreview("局部重绘", {
              width: 800,
              height: 800,
              has_metadata: false,
              has_derivation: true,
            }),
          }),
          x: Number(url.searchParams.get("x")),
          y: Number(url.searchParams.get("y")),
          width: 224,
          height: 224,
        });
        nodes.push(structuredClone(created));
        return new Response(JSON.stringify({ node: created, source_node_id: "src-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }) as typeof fetch;

    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method) => {
        if (method === "Assets.ImageUploadURL") return "http://127.0.0.1:41234/upload";
        if (method === "Generation.ListImageInpaintModels") {
          return { protected_mode: false, models: [MINIMAX_MODEL] };
        }
        if (method === "Projects.GetCanvas") {
          return { project: structuredClone(project), nodes: structuredClone(nodes) };
        }
        return undefined;
      },
    });
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = backend.mygo;
    registerCleanup(() => {
      globalThis.fetch = originalFetch;
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    let slot: CanvasOverlaySlotProps | null = null;
    let visibilityApi: React.ContextType<typeof CanvasConnectionVisibilityContext> | null = null;
    let playbackSuspended = false;
    const Probe = () => {
      visibilityApi = useContext(CanvasConnectionVisibilityContext);
      playbackSuspended = useContext(PlaybackSuspensionContext).suspended;
      return null;
    };
    const view = await render(
      <Canvas
        projectID={project.id}
        viewport={project.viewport}
        taskView={deriveProjectTaskView([], new Set())}
        pendingTaskActions={{}}
        taskActionErrors={{}}
        taskActionNotices={{}}
        onTaskAction={() => {}}
        onDismissTaskActionError={() => {}}
        onMove={() => {}}
        onNodeProjectionChange={() => {}}
        onCanvasReadStateChange={() => {}}
        onFocusNode={() => {}}
        renderOverlays={(nextSlot) => {
          slot = nextSlot;
          return (
            <>
              {nextSlot.viewer ? (
                <MediaViewer
                  value={nextSlot.viewer}
                  close={() => nextSlot.setViewer(null)}
                  exportMedia={nextSlot.exportViewerMedia}
                  exportState={nextSlot.exportState}
                  onEditImage={nextSlot.openImageEditFromViewer}
                />
              ) : null}
              {nextSlot.imageEditTarget?.mode === "inpaint" ? (
                <ImageInpaintModal
                  open
                  projectID={nextSlot.projectID}
                  sourceNodeID={nextSlot.imageEditTarget.sourceNodeID}
                  sourceAssetID={nextSlot.imageEditTarget.sourceAssetID}
                  sourceURL={nextSlot.imageEditTarget.media.media_url}
                  sourceName={nextSlot.imageEditTarget.media.name}
                  onClose={nextSlot.closeImageEdit}
                  onCommit={(payload) =>
                    nextSlot.commitImageEdit({
                      ...nextSlot.imageEditTarget!,
                      mode: "inpaint",
                      payload,
                    })
                  }
                />
              ) : null}
            </>
          );
        }}
      >
        <Probe />
      </Canvas>,
    );
    await waitFor(
      () => Boolean(slot) && Boolean(visibilityApi) && Boolean(document.querySelector('[data-id="src-1"]')),
      "canvas ready for inpaint",
    );

    await act(async () => {
      slot!.setConfigurationNode("src-1");
      visibilityApi!.setMode("hidden");
      slot!.setViewer({
        nodeID: "src-1",
        source: "project-asset",
        assetID: "asset-src-1",
        kind: "image",
        media: sourceMedia,
      });
    });
    await waitFor(() => Boolean(view.queryTestID("viewer-inpaint-button")), "viewer opened");
    await click(view.byTestID("viewer-inpaint-button"));
    await waitFor(
      () => view.queryTestID("media-viewer") === null && Boolean(view.queryTestID("image-editor-stage")),
      "switched to inpaint modal",
    );
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(playbackSuspended).toBe(true);

    await act(async () => {
      await slot!.commitImageEdit({
        ...slot!.imageEditTarget!,
        mode: "inpaint",
        payload: sampleInpaintPayload(),
      });
    });
    await flushMicrotasks(3);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.searchParams.get("operation")).toBe("image_inpaint");
    expect(Number(uploads[0]!.searchParams.get("x"))).toBe(360);
    expect(Number(uploads[0]!.searchParams.get("y"))).toBe(348);
    expect(slot!.imageEditTarget).toBeNull();
    expect(slot!.configurationNode).toBeNull();
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["inpaint-1"]);
    expect(visibilityApi!.store.getState().recentlyCreatedEdges.get("src-1->inpaint-1")).toEqual({
      stage: "holding",
    });
    await clock.advance(RECENTLY_CREATED_EDGE_HOLD_MS);
    expect(visibilityApi!.store.getState().recentlyCreatedEdges.get("src-1->inpaint-1")).toEqual({
      stage: "fading",
    });
    await clock.advance(RECENTLY_CREATED_EDGE_FADE_MS + 10);
    expect(visibilityApi!.store.getState().recentlyCreatedEdges.get("src-1->inpaint-1")).toBeUndefined();
    const notice = view.byTestID("canvas-notice");
    expect(notice.textContent).toBe("已创建局部重绘节点「分镜二 局部重绘」");
    await click(notice);
    await flushMicrotasks(2);
    expect(slot!.configurationNode).toBeNull();
  });
});
