import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, useRef } from "react";
import {
  useCanvasBubbleShortcuts,
  useCanvasWindowShortcuts,
} from "@/features/canvas/canvasShortcuts";
import { ImageAnnotateModal } from "@/features/image-editor/ImageAnnotateModal";
import type { ImageAnnotateCommitPayload } from "@/lib/imageAnnotate";
import * as mediaOrigin from "@/lib/mediaOrigin";
import {
  click,
  dispatchPointer,
  flushMicrotasks,
  pressKey,
  render,
  setInput,
  waitFor,
} from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const require = createRequire(import.meta.url);
const { prepareCssForTestDom } = require("../scripts/check-style-gates.mjs") as {
  prepareCssForTestDom: (source: string) => string;
};

interface MockEnvOptions {
  naturalWidth?: number;
  naturalHeight?: number;
}

function createRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function installMockAnnotateEnv(options: MockEnvOptions = {}) {
  const naturalWidth = options.naturalWidth ?? 1600;
  const naturalHeight = options.naturalHeight ?? 900;
  // 1600x900 适应 864x564 (padding 32 -> 800x500) -> scale = 0.5, offsetX = 32, offsetY = 57
  const toBlobCalls: Array<{ type: string | undefined; quality: unknown }> = [];
  const originSpy = spyOn(mediaOrigin, "ensureMediaOrigin").mockResolvedValue(undefined);

  const tokensCss = readFileSync(join(import.meta.dir, "../src/styles/tokens.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = prepareCssForTestDom(tokensCss);
  document.head.appendChild(styleEl);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "content-type": "image/png" },
    })) as typeof fetch;

  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let objCount = 0;
  URL.createObjectURL = () => `blob:annotate-${++objCount}`;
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
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      rect: () => {},
      clip: () => {},
      moveTo: () => {},
      lineTo: () => {},
      quadraticCurveTo: () => {},
      closePath: () => {},
      ellipse: () => {},
      strokeRect: () => {},
      stroke: () => {},
      fill: () => {},
      fillText: () => {},
      drawImage: () => {},
      measureText: (text: string) => ({ width: text.length * 10 }),
      strokeStyle: "",
      fillStyle: "",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      font: "",
      textBaseline: "top",
    } as unknown as CanvasRenderingContext2D;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;

  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    toBlobCalls.push({ type, quality });
    callback(new Blob([new Uint8Array([9, 8, 7])], { type: type ?? "image/png" }));
  };

  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const originalGetBoundingClientRectDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "getBoundingClientRect",
  );
  const originalSvgGetBoundingClientRect = SVGElement.prototype.getBoundingClientRect;
  const originalSvgGetBoundingClientRectDesc = Object.getOwnPropertyDescriptor(
    SVGElement.prototype,
    "getBoundingClientRect",
  );
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.dataset?.testid === "image-editor-stage") {
      return createRect(0, 0, 864, 564);
    }
    return originalGetBoundingClientRect.call(this);
  };
  SVGElement.prototype.getBoundingClientRect = function () {
    if (this.dataset?.testid === "image-annotate-svg") {
      return createRect(32, 57, 800, 450);
    }
    return originalSvgGetBoundingClientRect.call(this);
  };

  return {
    toBlobCalls,
    restore: () => {
      styleEl.remove();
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
      if (originalSvgGetBoundingClientRectDesc) {
        Object.defineProperty(
          SVGElement.prototype,
          "getBoundingClientRect",
          originalSvgGetBoundingClientRectDesc,
        );
      } else {
        Reflect.deleteProperty(SVGElement.prototype, "getBoundingClientRect");
      }
    },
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

describe("ImageAnnotateModal", () => {
  test("renders dual-bar tools, enforces bounds, switches tools via shortcuts, and closes silently when empty", async () => {
    const env = installMockAnnotateEnv();
    activeRestore = env.restore;

    let closeCount = 0;
    const view = await render(
      <ImageAnnotateModal
        open
        sourceURL="http://127.0.0.1:43210/media/board.png"
        sourceMimeType="image/png"
        sourceName="board.png"
        onClose={() => {
          closeCount += 1;
        }}
        onCommit={async () => {}}
      />,
    );

    await waitFor(() => Boolean(view.queryTestID("image-annotate-svg")), "annotate ready");
    expect(view.queryTestID("image-annotate-count")).toBeNull();
    const confirmBtn = view.byRole<HTMLButtonElement>("button", "保存");
    expect(confirmBtn.disabled).toBe(true);
    expect(view.byTestID("image-editor-zoom").textContent).toBe("50%");

    // 零批注时取消静默关闭
    await click(view.byRole("button", "取消"));
    expect(closeCount).toBe(1);

    // 快捷键切换工具，文字工具切换字号语义及纯图形档位模式
    const readSizeLabels = () =>
      Array.from(document.querySelectorAll('[data-testid^="image-annotate-size-"]')).map((el) =>
        el.getAttribute("aria-label"),
      );
    const readSizeModes = () =>
      Array.from(document.querySelectorAll('[data-testid^="image-annotate-size-"]')).map((el) =>
        el.getAttribute("data-size-mode"),
      );
    const stage = view.byTestID("image-editor-stage");
    expect(readSizeLabels()).toEqual(["细", "中", "粗"]);
    expect(readSizeModes()).toEqual(["stroke", "stroke", "stroke"]);
    await pressKey(stage, "t");
    expect(view.byRole("button", "文字 (T)").getAttribute("aria-pressed")).toBe("true");
    expect(view.queryRole("tablist", "字号")).not.toBeNull();
    expect(readSizeLabels()).toEqual(["小", "中", "大"]);
    expect(readSizeModes()).toEqual(["font", "font", "font"]);

    await pressKey(stage, "r");
    expect(view.byRole("button", "矩形 (R)").getAttribute("aria-pressed")).toBe("true");
    expect(view.queryRole("tablist", "线宽")).not.toBeNull();
    expect(readSizeLabels()).toEqual(["细", "中", "粗"]);
    expect(readSizeModes()).toEqual(["stroke", "stroke", "stroke"]);

    // 画幅外起笔不启动绘制
    const svg = view.byTestID("image-annotate-svg");
    await dispatchPointer(svg, "pointerdown", { clientX: 5, clientY: 5, pointerId: 1 });
    await dispatchPointer(svg, "pointermove", { clientX: 120, clientY: 120, pointerId: 1 });
    await dispatchPointer(svg, "pointerup", { clientX: 120, clientY: 120, pointerId: 1 });
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(0);
    expect(confirmBtn.disabled).toBe(true);

    // 画幅内拖拽矩形（Shift 锁正方形）
    await dispatchPointer(svg, "pointerdown", { clientX: 100, clientY: 120, pointerId: 2 });
    await dispatchPointer(svg, "pointermove", {
      clientX: 240,
      clientY: 220,
      shiftKey: true,
      pointerId: 2,
    });
    await dispatchPointer(svg, "pointerup", {
      clientX: 240,
      clientY: 220,
      shiftKey: true,
      pointerId: 2,
    });
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(1);
    expect(confirmBtn.disabled).toBe(false);
    const rectEl = svg.querySelector("rect[data-annotation-id]");
    expect(rectEl).not.toBeNull();
    expect(Number.parseFloat(rectEl!.getAttribute("width")!)).toBeCloseTo(
      Number.parseFloat(rectEl!.getAttribute("height")!),
      1,
    );
  });

  test("supports selection, drag move, synced style updates, delete, and local undo/redo/clear without leaking to window", async () => {
    const env = installMockAnnotateEnv();
    activeRestore = env.restore;

    const leakedKeys: string[] = [];
    const onWindowKey = (event: KeyboardEvent) => {
      leakedKeys.push(event.key);
    };
    window.addEventListener("keydown", onWindowKey);

    try {
      const view = await render(
        <ImageAnnotateModal
          open
          sourceURL="http://127.0.0.1:43210/media/edit.png"
          sourceMimeType="image/png"
          sourceName="edit.png"
          onClose={() => {}}
          onCommit={async () => {}}
        />,
      );

      await waitFor(() => Boolean(view.queryTestID("image-annotate-svg")), "annotate ready");
      const stage = view.byTestID("image-editor-stage");
      const svg = view.byTestID("image-annotate-svg");

      // 用默认红色画矩形
      await pressKey(stage, "r");
      await dispatchPointer(svg, "pointerdown", { clientX: 132, clientY: 157, pointerId: 3 });
      await dispatchPointer(svg, "pointermove", { clientX: 232, clientY: 257, pointerId: 3 });
      await dispatchPointer(svg, "pointerup", { clientX: 232, clientY: 257, pointerId: 3 });
      expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(1);

      // 切选择工具并点击命中矩形
      await pressKey(stage, "v");
      await dispatchPointer(svg, "pointerdown", { clientX: 180, clientY: 200, pointerId: 4 });
      await dispatchPointer(svg, "pointerup", { clientX: 180, clientY: 200, pointerId: 4 });
      expect(view.byRole("radio", "红色").getAttribute("aria-checked")).toBe("true");
      expect(view.byRole("radio", "红色").getAttribute("tabindex")).toBe("0");
      expect(view.byRole("radio", "蓝色").getAttribute("tabindex")).toBe("-1");
      expect(svg.querySelector("[data-selected='true']")).not.toBeNull();

      // 方向键在 radiogroup 内切色并移动焦点，再点击蓝色 -> 局部撤销还原 -> 重做
      await pressKey(view.byRole("radio", "红色"), "ArrowRight");
      expect(view.byRole("radio", "琥珀黄").getAttribute("aria-checked")).toBe("true");
      await click(view.byRole("radio", "蓝色"));
      expect(
        svg.querySelector("rect[data-annotation-id]")?.getAttribute("data-annotate-color"),
      ).toBe("blue");
      await pressKey(stage, "z", { ctrlKey: true });
      expect(
        svg.querySelector("rect[data-annotation-id]")?.getAttribute("data-annotate-color"),
      ).toBe("amber");
      await pressKey(stage, "z", { ctrlKey: true });
      expect(
        svg.querySelector("rect[data-annotation-id]")?.getAttribute("data-annotate-color"),
      ).toBe("red");
      await pressKey(stage, "z", { ctrlKey: true, shiftKey: true });
      await pressKey(stage, "z", { ctrlKey: true, shiftKey: true });
      expect(
        svg.querySelector("rect[data-annotation-id]")?.getAttribute("data-annotate-color"),
      ).toBe("blue");

      // 拖拽移动矩形（舞台位移 +50, +30 -> 图片位移 +100, +60）
      const beforeX = Number.parseFloat(
        svg.querySelector("rect[data-annotation-id]")!.getAttribute("x")!,
      );
      await dispatchPointer(svg, "pointerdown", { clientX: 180, clientY: 200, pointerId: 5 });
      await dispatchPointer(svg, "pointermove", { clientX: 230, clientY: 230, pointerId: 5 });
      await dispatchPointer(svg, "pointerup", { clientX: 230, clientY: 230, pointerId: 5 });
      const movedX = Number.parseFloat(
        svg.querySelector("rect[data-annotation-id]")!.getAttribute("x")!,
      );
      expect(movedX).toBeCloseTo(beforeX + 100, 1);

      // 撤销移动保留 future，再把矩形拖离后原位拖回松手不得压栈或清空 future
      await pressKey(stage, "z", { ctrlKey: true });
      expect(
        Number.parseFloat(svg.querySelector("rect[data-annotation-id]")!.getAttribute("x")!),
      ).toBeCloseTo(beforeX, 1);
      await dispatchPointer(svg, "pointerdown", { clientX: 180, clientY: 200, pointerId: 6 });
      await dispatchPointer(svg, "pointermove", { clientX: 220, clientY: 240, pointerId: 6 });
      await dispatchPointer(svg, "pointermove", { clientX: 180, clientY: 200, pointerId: 6 });
      await dispatchPointer(svg, "pointerup", { clientX: 180, clientY: 200, pointerId: 6 });
      await pressKey(stage, "z", { ctrlKey: true, shiftKey: true });
      expect(
        Number.parseFloat(svg.querySelector("rect[data-annotation-id]")!.getAttribute("x")!),
      ).toBeCloseTo(movedX, 1);

      // Delete 删除 + Ctrl+Z 恢复 + 清空单步压栈 + Ctrl+Z 恢复
      await pressKey(stage, "Delete");
      expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(0);
      await pressKey(stage, "z", { ctrlKey: true });
      expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(1);
      await click(view.byRole("button", "清空"));
      expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(0);
      await pressKey(stage, "z", { ctrlKey: true });
      expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(1);
      expect(leakedKeys).toEqual([]);
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });

  test("isolates inline textarea shortcuts and Chinese IME composition, and supports double-click text re-edit", async () => {
    const env = installMockAnnotateEnv();
    activeRestore = env.restore;

    const view = await render(
      <ImageAnnotateModal
        open
        sourceURL="http://127.0.0.1:43210/media/text.png"
        sourceMimeType="image/png"
        sourceName="text.png"
        onClose={() => {}}
        onCommit={async () => {}}
      />,
    );

    await waitFor(() => Boolean(view.queryTestID("image-annotate-svg")), "annotate ready");
    const stage = view.byTestID("image-editor-stage");
    const svg = view.byTestID("image-annotate-svg");

    await pressKey(stage, "t");
    await dispatchPointer(svg, "pointerdown", { clientX: 200, clientY: 200, pointerId: 6 });
    await dispatchPointer(svg, "pointerup", { clientX: 200, clientY: 200, pointerId: 6 });
    const textarea = await waitForTextInput(view);

    // 字符快捷键、Space、Delete、Ctrl+Z 持焦期间不切工具也不关输入框
    await pressKey(textarea, "r");
    await pressKey(textarea, " ", { code: "Space" });
    await pressKey(textarea, "Delete");
    await pressKey(textarea, "z", { ctrlKey: true });
    expect(view.byRole("button", "文字 (T)").getAttribute("aria-pressed")).toBe("true");
    expect(stage.dataset.panMode).toBe("idle");

    // IME 组合态下按 Enter/Ctrl+Enter/Escape 不误提交不关闭输入框
    await setInput(textarea, "修改眼神");
    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    await pressKey(textarea, "Enter", { ctrlKey: true, isComposing: true });
    await pressKey(textarea, "Escape", { keyCode: 229 });
    expect(view.queryTestID("image-annotate-text-input")).not.toBeNull();
    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });

    // 非 IME Ctrl+Enter 提交文字并归还焦点至舞台
    await pressKey(textarea, "Enter", { ctrlKey: true });
    expect(view.queryTestID("image-annotate-text-input")).toBeNull();
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(1);
    expect(document.activeElement).toBe(stage);

    // 选择工具下双击文字进入原地重编辑并更新内容
    await pressKey(stage, "v");
    const textNode = svg.querySelector("[data-annotation-id]")!;
    await act(async () => {
      textNode.dispatchEvent(
        new MouseEvent("dblclick", {
          bubbles: true,
          cancelable: true,
          clientX: 215,
          clientY: 215,
        }),
      );
    });
    const reEditBox = await waitForTextInput(view);
    expect(reEditBox.value).toBe("修改眼神");
    await setInput(reEditBox, "  调整高光   甲\n第二行");
    await pressKey(reEditBox, "Escape");
    expect(view.queryTestID("image-annotate-text-input")).toBeNull();
    const svgTextLines = Array.from(svg.querySelectorAll("text"));
    expect(svgTextLines.map((node) => node.textContent)).toEqual(["  调整高光   甲", "第二行"]);
    for (const lineEl of svgTextLines) {
      expect(lineEl.getAttribute("xml:space")).toBe("preserve");
      expect(lineEl.classList.contains("image-annotate-text")).toBe(true);
    }
  });

  test("enforces layered Escape priority (pan -> text -> gesture -> selection -> discard confirm) and commits pending text", async () => {
    const env = installMockAnnotateEnv();
    activeRestore = env.restore;

    let closeCount = 0;
    const commits: ImageAnnotateCommitPayload[] = [];
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    let callCount = 0;

    const view = await render(
      <ImageAnnotateModal
        open
        sourceURL="http://127.0.0.1:43210/media/flow.jpeg"
        sourceMimeType="image/jpeg"
        sourceName="flow.jpeg"
        onClose={() => {
          closeCount += 1;
        }}
        onCommit={(payload) => {
          commits.push(payload);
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

    await waitFor(() => Boolean(view.queryTestID("image-annotate-svg")), "annotate ready");
    const stage = view.byTestID("image-editor-stage");
    const svg = view.byTestID("image-annotate-svg");

    // 1. 绘制箭头和画笔（故意反序：先箭头后画笔）
    await pressKey(stage, "a");
    await dispatchPointer(svg, "pointerdown", { clientX: 100, clientY: 120, pointerId: 10 });
    await dispatchPointer(svg, "pointermove", { clientX: 260, clientY: 200, pointerId: 10 });
    await dispatchPointer(svg, "pointerup", { clientX: 260, clientY: 200, pointerId: 10 });

    await pressKey(stage, "b");
    await dispatchPointer(svg, "pointerdown", { clientX: 300, clientY: 150, pointerId: 11 });
    await dispatchPointer(svg, "pointermove", { clientX: 340, clientY: 190, pointerId: 11 });
    await dispatchPointer(svg, "pointerup", { clientX: 340, clientY: 190, pointerId: 11 });
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(2);

    // 2. 进行中绘制手势按 Escape 取消（零入栈）
    await dispatchPointer(svg, "pointerdown", { clientX: 400, clientY: 200, pointerId: 12 });
    await dispatchPointer(svg, "pointermove", { clientX: 480, clientY: 260, pointerId: 12 });
    await pressKey(stage, "Escape");
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(2);
    await dispatchPointer(svg, "pointerup", { clientX: 480, clientY: 260, pointerId: 12 });
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(2);

    // 3. 选中箭头后，先测试 Space 平移中按 Escape 仅取消平移而不清选中
    await pressKey(stage, "v");
    await dispatchPointer(svg, "pointerdown", { clientX: 180, clientY: 160, pointerId: 13 });
    await dispatchPointer(svg, "pointerup", { clientX: 180, clientY: 160, pointerId: 13 });
    expect(svg.querySelector("[data-selected='true']")).not.toBeNull();

    const checkerboard = stage.querySelector<HTMLElement>(".image-editor-checkerboard")!;
    const originLeft = Number.parseFloat(checkerboard.style.left);
    await pressKey(stage, " ", { code: "Space" });
    await dispatchPointer(stage, "pointerdown", { clientX: 200, clientY: 200, pointerId: 14 });
    await dispatchPointer(stage, "pointermove", { clientX: 280, clientY: 240, pointerId: 14 });
    await pressKey(stage, "Escape");
    expect(Number.parseFloat(checkerboard.style.left)).toBeCloseTo(originLeft, 1);
    expect(svg.querySelector("[data-selected='true']")).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }));
    });

    // 4. 再按 Escape 清除选中
    await pressKey(stage, "Escape");
    expect(svg.querySelector("[data-selected='true']")).toBeNull();
    expect(closeCount).toBe(0);

    // 5. 再按 Escape 弹共享 3 键未保存确认框；在确认框内按 Escape 仅关闭确认框
    await pressKey(stage, "Escape");
    await waitFor(() => Boolean(view.queryTestID("image-annotate-unsaved-dialog")), "discard dialog open");
    await pressKey(view.byTestID("image-annotate-unsaved-keep"), "Escape");
    await waitFor(() => view.queryTestID("image-annotate-unsaved-dialog") === null, "discard dialog closed");
    expect(closeCount).toBe(0);

    // 6. 开启活跃非空文字输入框，不失焦直接点击「确认批注」-> 自动结算并按固定顺序导出 JPEG
    await pressKey(stage, "t");
    await dispatchPointer(svg, "pointerdown", { clientX: 400, clientY: 300, pointerId: 15 });
    await dispatchPointer(svg, "pointerup", { clientX: 400, clientY: 300, pointerId: 15 });
    const textarea = await waitForTextInput(view);
    await setInput(textarea, "收紧构图");

    const confirmBtn = view.byRole<HTMLButtonElement>("button", "保存");
    expect(confirmBtn.disabled).toBe(false);
    await click(confirmBtn);
    await waitFor(() => commits.length === 1, "first commit started");
    expect(confirmBtn.getAttribute("aria-busy")).toBe("true");
    // 提交中防重入禁关
    await click(confirmBtn);
    await pressKey(stage, "Escape");
    await flushMicrotasks();
    expect(commits).toHaveLength(1);
    expect(closeCount).toBe(0);
    expect(commits[0]?.mimeType).toBe("image/jpeg");
    expect(commits[0]?.fileName).toBe("flow-annotate.jpg");
    expect(env.toBlobCalls[0]).toEqual({ type: "image/jpeg", quality: 0.95 });
    expect(commits[0]?.params).toEqual({
      source_width: 1600,
      source_height: 900,
    });

    // 失败原位报错并保态供重试
    await act(async () => {
      rejectFirst(new Error("disk full"));
    });
    await waitFor(() => Boolean(view.queryRole("alert")), "commit alert");
    expect(view.byRole("alert").textContent).toContain("保存批注图片失败");
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(3);
    expect(closeCount).toBe(0);

    await click(confirmBtn);
    await waitFor(() => commits.length === 2, "second commit started");
    await act(async () => {
      resolveSecond();
    });
    await waitFor(() => confirmBtn.getAttribute("aria-busy") !== "true", "commit finished");

    // 再次点击取消 -> 弹出共享 3 键未保存确认框 -> 主动作键可直接提交批注
    await click(view.byRole("button", "取消"));
    await waitFor(() => Boolean(view.queryTestID("image-annotate-unsaved-dialog")), "discard dialog open");
    await click(view.byTestID("image-annotate-unsaved-commit"));
    await waitFor(() => commits.length === 3, "third commit started from unsaved dialog");
    await act(async () => {
      resolveSecond();
    });
    await waitFor(() => confirmBtn.getAttribute("aria-busy") !== "true", "third commit finished");

    // 再次点击取消 -> 弹出共享 3 键未保存确认框 -> 点击「放弃修改」关闭
    await click(view.byRole("button", "取消"));
    await waitFor(() => Boolean(view.queryTestID("image-annotate-unsaved-dialog")), "discard dialog open");
    await click(view.byTestID("image-annotate-unsaved-discard"));
    expect(closeCount).toBe(1);
  });

  test("handles local undo/redo when canvas shortcut hooks are mounted before the modal", async () => {
    const env = installMockAnnotateEnv();
    activeRestore = env.restore;
    let projectUndoCalls = 0;
    let projectRedoCalls = 0;

    function CanvasShortcutsHost() {
      const searchComposingRef = useRef(false);
      const nodesRef = useRef([]);
      useCanvasWindowShortcuts({
        cancelActiveResize: () => false,
        cancelActiveRewire: () => false,
        cancelMinimapDrag: () => false,
        handleVersionDragKeyDown: () => false,
        isConnectionDragging: () => false,
        hasCanvasLayer: () => false,
        hasSelection: () => false,
        isSearchOpen: () => false,
        searchComposingRef,
        openSearch: () => {},
        closeSearch: () => {},
        closeCanvasLayer: () => {},
        setConfigurationNode: () => {},
        setExpandedVersionNodeID: () => {},
        undo: async () => {
          projectUndoCalls += 1;
          return true;
        },
        redo: async () => {
          projectRedoCalls += 1;
          return true;
        },
      });
      useCanvasBubbleShortcuts({
        nodesRef,
        edges: [],
        isEdgeInteractive: () => true,
        isGestureActive: () => false,
        onRemoveSelection: () => {},
        onCopy: () => {},
        onDuplicate: () => {},
        onGroup: () => {},
        onUngroup: () => {},
        onUndo: () => {
          projectUndoCalls += 1;
        },
        onRedo: () => {
          projectRedoCalls += 1;
        },
      });
      return null;
    }

    const view = await render(
      <>
        <CanvasShortcutsHost />
        <ImageAnnotateModal
          open
          sourceURL="http://127.0.0.1:43210/media/canvas-order.png"
          sourceMimeType="image/png"
          sourceName="canvas-order.png"
          onClose={() => {}}
          onCommit={async () => {}}
        />
      </>,
    );
    await waitFor(
      () => Boolean(view.queryTestID("image-annotate-svg")),
      "annotate svg mounted over canvas shortcuts",
    );
    const stage = view.byTestID("image-editor-stage");
    const svg = view.byTestID("image-annotate-svg");

    await dispatchPointer(svg, "pointerdown", { clientX: 120, clientY: 120, pointerId: 21 });
    await dispatchPointer(svg, "pointermove", { clientX: 200, clientY: 150, pointerId: 21 });
    await dispatchPointer(svg, "pointerup", { clientX: 200, clientY: 150, pointerId: 21 });
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(1);

    await pressKey(stage, "z", { ctrlKey: true });
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(0);
    await pressKey(stage, "z", { ctrlKey: true, shiftKey: true });
    expect(svg.querySelectorAll("[data-annotation-id]")).toHaveLength(1);
    expect(projectUndoCalls).toBe(0);
    expect(projectRedoCalls).toBe(0);
  });
});

async function waitForTextInput(
  view: Awaited<ReturnType<typeof render>>,
): Promise<HTMLTextAreaElement> {
  await waitFor(
    () => Boolean(view.queryTestID("image-annotate-text-input")),
    "inline text input mounted",
  );
  return view.byTestID<HTMLTextAreaElement>("image-annotate-text-input");
}
