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
import { NodeActionBar } from "@/features/canvas/NodeActionBar";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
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
  Nodes,
  type AssetMetadata,
  type CanvasNode,
  type ImageEditModelsResult,
  type ModelSummary,
  type NodeConfig,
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
  makeConfig,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeTaskSummary,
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
  modelsResult?: ImageEditModelsResult;
  metadata?: AssetMetadata | null;
  nodeConfig?: NodeConfig | null;
  sourceHasMetadata?: boolean;
  onClose?: () => void;
  onCommit?: (payload: ImageInpaintCommitPayload) => Promise<void>;
  onOpenSettings?: (section?: string) => void;
}) {
  const queryClient = createAppQueryClient();
  let currentModels = options.modelsResult ?? {
    protected_mode: false,
    models: [MINIMAX_MODEL],
  };
  const modelsSpy = spyOn(Generation, "listImageEditModels").mockImplementation(
    async () => currentModels,
  );
  const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(options.metadata ?? null);
  const configSpy = spyOn(Nodes, "getNodeConfig").mockResolvedValue(
    options.nodeConfig ?? makeConfig({ provider_id: "", model_id: "" }),
  );
  const updateConfigSpy = spyOn(Nodes, "updateNodeConfig").mockResolvedValue(
    {} as Awaited<ReturnType<typeof Nodes.updateNodeConfig>>,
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
          sourceNodeID="node-1"
          sourceAssetID="asset-1"
          sourceHasMetadata={options.sourceHasMetadata}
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
    modelsSpy,
    updateConfigSpy,
    setModels: (next: ImageEditModelsResult) => {
      currentModels = next;
    },
    restore: () => {
      modelsSpy.mockRestore();
      metaSpy.mockRestore();
      configSpy.mockRestore();
      updateConfigSpy.mockRestore();
    },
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
    const brushBtn = modal.view.byRole<HTMLButtonElement>("tab", "画笔 (B)");
    const eraserBtn = modal.view.byRole<HTMLButtonElement>("tab", "橡皮擦 (E)");
    const undoBtn = modal.view.byRole<HTMLButtonElement>("button", "撤销笔画 (Ctrl+Z)");
    const redoBtn = modal.view.byRole<HTMLButtonElement>("button", "重做笔画 (Ctrl+Shift+Z)");
    const clearBtn = modal.view.byRole<HTMLButtonElement>("button", "清空选区");
    const submitBtn = modal.view.byRole<HTMLButtonElement>("button", "生成");
    const promptInput = modal.view.byRole<HTMLTextAreaElement>("textbox", "修改提示词");

    expect(brushBtn.getAttribute("aria-selected")).toBe("true");
    expect(submitBtn.disabled).toBe(true);
    expect(undoBtn.disabled).toBe(true);
    expect(document.querySelector(".image-editor-dialog")?.getAttribute("data-unsaved")).toBe("false");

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
    expect(eraserBtn.getAttribute("aria-selected")).toBe("true");
    await pressKey(stage, "b");
    expect(brushBtn.getAttribute("aria-selected")).toBe("true");
    const beforeBrush = modal.view.byTestID("image-inpaint-brush-size").textContent;
    await pressKey(stage, "]");
    expect(modal.view.byTestID("image-inpaint-brush-size").textContent).not.toBe(beforeBrush);
    await pressKey(stage, "[");
    expect(modal.view.byTestID("image-inpaint-brush-size").textContent).toBe(beforeBrush);

    // 涂抹一笔后仍因空提示词禁用；填入提示词启用；超 4000 Unicode 码点禁用
    await paintCenterStroke(overlay);
    expect(undoBtn.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(true);
    expect(document.querySelector(".image-editor-dialog")?.getAttribute("data-unsaved")).toBe("true");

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
      expect(brushBtn.getAttribute("aria-selected")).toBe("true");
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

  test("guards dirty mask or prompt behind 3-button unsaved confirmation dialog", async () => {
    const env = installMockInpaintEnv({ naturalWidth: 40, naturalHeight: 30 });
    let closeCalls = 0;
    const commits: ImageInpaintCommitPayload[] = [];
    const modal = await renderInpaintModal({
      onClose: () => { closeCalls += 1; },
      onCommit: async (payload) => { commits.push(payload); },
    });
    activeRestore = () => { modal.restore(); env.restore(); };

    const overlay = modal.view.byTestID("image-inpaint-overlay");
    const promptInput = modal.view.byRole<HTMLTextAreaElement>("textbox", "修改提示词");
    const cancelBtn = modal.view.byRole<HTMLButtonElement>("button", "取消");

    // 仅输入提示词（无蒙版）点击取消 -> 弹 3 键确认，主动作禁用，继续编辑保留文本
    await setInput(promptInput, "把草地换成雪地");
    await click(cancelBtn);
    expect(closeCalls).toBe(0);
    await waitFor(() => Boolean(modal.view.queryTestID("image-inpaint-unsaved-dialog")), "unsaved dialog for prompt");
    expect(modal.view.byTestID<HTMLButtonElement>("image-inpaint-unsaved-commit").disabled).toBe(true);
    await click(modal.view.byTestID("image-inpaint-unsaved-keep"));
    await waitFor(() => modal.view.queryTestID("image-inpaint-unsaved-dialog") === null, "unsaved dialog kept");
    expect(promptInput.value).toBe("把草地换成雪地");

    // 涂抹蒙版后点取消 -> 确认弹窗主动作启用并可提交，再次取消点放弃修改关闭
    await paintCenterStroke(overlay);
    await click(cancelBtn);
    await waitFor(() => Boolean(modal.view.queryTestID("image-inpaint-unsaved-dialog")), "unsaved dialog for mask+prompt");
    expect(modal.view.byTestID<HTMLButtonElement>("image-inpaint-unsaved-commit").disabled).toBe(false);
    await click(modal.view.byTestID("image-inpaint-unsaved-commit"));
    await waitFor(() => commits.length === 1, "committed from unsaved dialog");
    expect(commits[0]?.prompt).toBe("把草地换成雪地");

    await click(cancelBtn);
    await waitFor(() => Boolean(modal.view.queryTestID("image-inpaint-unsaved-dialog")), "unsaved dialog reopened");
    await click(modal.view.byTestID("image-inpaint-unsaved-discard"));
    expect(closeCalls).toBe(1);
  });

  test("renders shared ModelPicker across empty, protected, single, and multi-model states with four-step fallback and keyboard isolation", async () => {
    const env = installMockInpaintEnv();
    const openedSections: Array<string | undefined> = [];
    let closeCalls = 0;
    const modal = await renderInpaintModal({
      modelsResult: { protected_mode: false, models: [] },
      nodeConfig: { provider_id: "prov-relay", model_id: "mm-h3-relay" } as NodeConfig,
      onClose: () => { closeCalls += 1; },
      onOpenSettings: (section) => openedSections.push(section),
    });
    activeRestore = () => { modal.restore(); env.restore(); };

    const modelTrigger = () => modal.view.byTestID("image-inpaint-model-select");
    const refreshModels = async (next: ImageEditModelsResult) => {
      modal.setModels(next);
      await act(async () => { await modal.queryClient.invalidateQueries({ queryKey: queryKeys.providers.all }); });
    };

    await waitFor(
      () => Boolean(modal.view.queryTestID("image-inpaint-model-notice")),
      "empty guidance notice",
    );
    expect(modal.modelsSpy).toHaveBeenCalledWith(2);
    expect(modal.view.byTestID("image-inpaint-model-notice").textContent).toContain(
      "请启用至少支持 2 张参考图的图片模型",
    );
    expect(modal.view.byTestID("image-inpaint-model-notice").textContent).not.toContain("MiniMax");
    await click(modelTrigger());
    await waitFor(() => Boolean(modal.view.queryTestID("model-picker-popover")), "empty popover open");
    expect(modal.view.byTestID("model-picker-popover").textContent).toContain("还没有可用的模型");
    await click(modal.view.byTestID("model-picker-manage-providers"));
    expect(openedSections).toEqual(["providers"]);
    await waitFor(() => modal.view.queryTestID("model-picker-popover") === null, "popover closed after handoff");

    await refreshModels({ protected_mode: true, models: [] });
    await waitFor(() => modal.view.queryTestID("image-inpaint-model-notice")?.textContent?.includes("只读保护态") ?? false, "protected notice");
    expect(modelTrigger().dataset.modelStatus).toBe("unavailable");
    expect(modelTrigger().textContent).toContain("只读保护");
    await click(modelTrigger());
    await waitFor(() => Boolean(modal.view.queryTestID("model-picker-manage-providers")), "protected provider button");
    await pressKey(modal.view.byTestID("model-picker-popover"), "Escape");
    await waitFor(() => modal.view.queryTestID("model-picker-popover") === null, "Escape closes only popover");
    expect(closeCalls).toBe(0);

    await refreshModels({ protected_mode: false, models: [MINIMAX_MODEL] });
    await waitFor(() => modal.view.queryTestID("image-inpaint-model-notice") === null && (modelTrigger().textContent?.includes("MiniMax H3 Image") ?? false), "single model picker");
    expect(modal.view.queryTestID("image-inpaint-model-readout")).toBeNull();
    expect(modelTrigger().dataset.modelStatus).toBeUndefined();

    // Node Config matches Relay H3 before first compatible model
    await refreshModels({ protected_mode: false, models: [MINIMAX_MODEL, CUSTOM_MODEL] });
    await waitFor(() => modelTrigger().textContent?.includes("Relay H3") ?? false, "node config fallback selected");
    const brushBtn = modal.view.byRole<HTMLButtonElement>("tab", "画笔 (B)");
    await act(async () => {
      modelTrigger().focus();
      modelTrigger().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    expect(document.activeElement).not.toBe(modal.view.byTestID("image-editor-stage"));
    await waitFor(() => Boolean(modal.view.queryRole("option", /MiniMax H3 Image/)), "multi-model option visible");
    await pressKey(document.querySelector<HTMLInputElement>('[aria-label="搜索模型"]')!, "e");
    expect(brushBtn.getAttribute("aria-selected")).toBe("true");
    await click(modal.view.byRole("option", /MiniMax H3 Image/));
    await flushMicrotasks(2);
    expect(modelTrigger().textContent).toContain("MiniMax H3 Image");
    expect(modal.updateConfigSpy).not.toHaveBeenCalled();
  });

  test("commits guide payload, locks cancel/close/Escape while submitting, and retains mask and prompt on preflight errors", async () => {
    const env = installMockInpaintEnv();
    let closeCalls = 0;
    const commits: ImageInpaintCommitPayload[] = [];
    let mode: "hang" | "rate_limited" = "hang";
    let resolveCommit!: () => void;
    const modal = await renderInpaintModal({
      onClose: () => {
        closeCalls += 1;
      },
      onCommit: (payload) => {
        commits.push(payload);
        if (mode === "rate_limited") {
          return Promise.reject(new Error('kurobako_err:{"code":"rate_limited"}'));
        }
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
    const submitBtn = modal.view.byRole<HTMLButtonElement>("button", "生成");
    const closeBtn = modal.view.byRole<HTMLButtonElement>("button", "关闭编辑器");

    await paintCenterStroke(overlay);
    await setInput(promptInput, "把背景换成海边");
    await click(submitBtn);

    await waitFor(() => commits.length === 1, "commit started");
    expect(commits[0]).toMatchObject({
      providerID: "prov-mm",
      modelID: "MiniMax-H3-Image",
      prompt: "把背景换成海边",
    });
    expect(commits[0]!.guideBlob).toBeInstanceOf(Blob);
    expect(modal.view.byRole<HTMLButtonElement>("button", "取消").disabled).toBe(true);
    expect(closeBtn.disabled).toBe(true);
    expect(submitBtn.getAttribute("aria-busy")).toBe("true");
    await pressKey(modal.view.byRole("dialog"), "Escape");
    expect(closeCalls).toBe(0);

    await act(async () => {
      resolveCommit();
    });
    await waitFor(() => !closeBtn.disabled, "commit settled");

    mode = "rate_limited";
    await click(modal.view.byRole("button", "生成"));
    await waitFor(() => Boolean(modal.view.queryRole("alert")), "rate limited alert");
    expect(modal.view.byRole("alert").textContent).toBe("请求过于频繁，请稍后重试");
    expect(promptInput.value).toBe("把背景换成海边");
    expect(modal.view.byRole<HTMLButtonElement>("button", "生成").disabled).toBe(false);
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
  onMetadata: noop, onReplace: noop, onExport: noop, onSaveLibrary: noop,
  onSavePrompt: noop, onEditText: noop, onRename: noop, onCopyNodes: noop,
  onPasteAtPoint: noop, onDeleteNodes: noop, onDeleteSelection: noop,
  onExportSelection: noop, onDisconnect: noop,
};

const sampleInpaintPayload = (): ImageInpaintCommitPayload => ({
  providerID: "prov-mm",
  modelID: "MiniMax-H3-Image",
  prompt: "把杯子换成一束花",
  guideBlob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" }),
});

describe("Image inpaint dual entries and canvas orchestration", () => {
  test("exposes inpaint in NodeActionBar Edit dropdown (exempt from taskLocked) and keeps derived context menu source-info only", async () => {
    const inpaintedIDs: string[] = [];
    const imageRecord = makeCanvasNode({
      node: makeNode({ id: "img-1", type: "image", current_asset_id: "asset-img-1", media: imagePreview("原图", { has_metadata: false, has_derivation: true }) }),
    });
    const imageFlowNode: CanvasFlowNode = {
      id: "img-1",
      type: "image",
      position: { x: 120, y: 120 },
      selected: true,
      data: {
        name: "原图",
        currentAssetID: "asset-img-1",
        media: imageRecord.node.media!,
        taskLocked: true,
        layoutWidth: 224,
        layoutHeight: 126,
        revision: 0,
        versionCount: 0,
        selectedVersionID: "",
      },
    } as CanvasFlowNode;
    const barView = await render(
      <NodeActionBar
        node={imageFlowNode}
        anchor={{
          nodeID: "img-1",
          type: "image",
          x: 120,
          y: 120,
          width: 224,
          height: 126,
          right: 344,
          bottom: 246,
          centerX: 232,
          centerY: 183,
          nameTop: 97,
          bottomHudInset: 72,
        }}
        configurationNode={null}
        exportBusy={false}
        onPreview={noop}
        onExport={noop}
        onOpenImageEdit={(mode, nodeID) => {
          if (mode === "inpaint") inpaintedIDs.push(nodeID);
        }}
        onTrimVideo={noop}
        onSpeedVideo={noop}
        onMuxAudio={noop}
        onOverlayText={noop}
        onWatermarkVideo={noop}
        onFadeAudio={noop}
        onExtractFrame={noop}
        getVideoTimeMs={() => 0}
      />,
    );
    await click(barView.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(barView.queryTestID("node-action-bar-inpaint")),
      "inpaint item visible",
    );
    const inpaintItem = barView.byTestID("node-action-bar-inpaint");
    expect(inpaintItem.textContent).toContain("局部重绘");
    expect(inpaintItem.hasAttribute("data-disabled")).toBe(false);
    await click(inpaintItem);
    expect(inpaintedIDs).toEqual(["img-1"]);
    await barView.unmount();

    const menuView = await render(
      <CanvasContextMenu
        {...noopMenuCallbacks}
        record={imageRecord}
        menu={{ kind: "node", anchor: menuPointAnchor(20, 20), returnFocus: null, nodeID: "img-1", selectedIDs: ["img-1"], taskLocked: true }}
      />,
    );
    expect(menuView.queryTestID("node-context-inpaint")).toBeNull();
    expect(menuView.queryTestID("node-context-save-prompt")).toBeNull();
    expect(menuView.byTestID("node-context-metadata").textContent).toContain("来源信息");
    await menuView.unmount();
  });

  test("exposes MediaViewer inpaint orb and stage menu for canvas image versions and hides them for library items", async () => {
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
    await click(viewerView.byTestID("viewer-edit-button"));
    await waitFor(
      () => Boolean(viewerView.queryTestID("viewer-edit-inpaint")),
      "edit dropdown open",
    );
    const inpaintItem = viewerView.byTestID("viewer-edit-inpaint");
    expect(inpaintItem.hasAttribute("data-disabled")).toBe(false);
    await click(inpaintItem);
    expect(inpaintTargets).toHaveLength(1);
    expect(inpaintTargets[0]).toMatchObject({
      mode: "inpaint",
      sourceNodeID: "node-src",
      sourceAssetID: "asset-v1",
      media: v1.media!,
    });
    await act(async () => {
      viewerView
        .byTestID("media-viewer-stage")
        .dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 40,
            clientY: 40,
          }),
        );
    });
    await waitFor(() => Boolean(viewerView.queryTestID("viewer-stage-edit")), "stage menu open");
    const editSubTrigger = viewerView.byTestID("viewer-stage-edit");
    await act(async () => {
      editSubTrigger.focus();
    });
    await pressKey(editSubTrigger, "ArrowRight");
    await waitFor(
      () => Boolean(viewerView.queryTestID("viewer-stage-inpaint")),
      "stage submenu open",
    );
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
    expect(libView.queryTestID("viewer-edit-button")).toBeNull();
    await libView.unmount();
  });

  test("switches cleanly from MediaViewer to ImageInpaintModal, submits inpaint task, echoes hidden edge when linked, and focuses notice", async () => {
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
    ];
    const uploads: Array<{ url: URL; form: FormData }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(requestURLString(input));
      if (url.pathname === "/upload/image-inpaint-task") {
        uploads.push({ url, form: init?.body as FormData });
        const created = makeCanvasNode({
          node: makeNode({
            id: "inpaint-1",
            type: "image",
            name: "分镜二 局部重绘",
            name_is_auto: true,
            type_locked: true,
            current_asset_id: "",
            node_references: [
              {
                source_node_id: "src-1",
                source_type: "image",
                current_asset_id: "asset-src-1",
                media: sourceMedia,
              },
            ],
          }),
          x: 360,
          y: 100,
          width: 224,
          height: 224,
        });
        nodes.push(structuredClone(created));
        return new Response(
          JSON.stringify({
            node: created,
            source_node_id: "src-1",
            task: makeTaskSummary({ id: "task-inpaint-1", node_id: "inpaint-1" }),
            linked_edge: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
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
        if (method === "Generation.ListImageEditModels") {
          return { protected_mode: false, models: [MINIMAX_MODEL] };
        }
        if (method === "Assets.GetAssetMetadata") return null;
        if (method === "Nodes.GetNodeConfig") return null;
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
        taskView={deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] })}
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
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-button")), "viewer opened");
    await click(view.byTestID("viewer-edit-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-inpaint")), "edit menu open");
    await click(view.byTestID("viewer-edit-inpaint"));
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
    expect(uploads[0]!.url.pathname).toBe("/upload/image-inpaint-task");
    expect(uploads[0]!.form.get("prompt")).toBe("把杯子换成一束花");
    expect(uploads[0]!.form.get("provider_id")).toBe("prov-mm");
    expect(uploads[0]!.form.get("model_id")).toBe("MiniMax-H3-Image");
    expect(uploads[0]!.form.get("guide")).toBeInstanceOf(File);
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
