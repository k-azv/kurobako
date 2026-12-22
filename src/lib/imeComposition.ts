import type { EditorView } from "@tiptap/pm/view";

export interface ImeCompositionOptions {
  onStart: () => void;
  onSettle: () => void;
}

type CompositionPhase = "idle" | "composing" | "settling";

function flushEditorDomObserver(view: EditorView): void {
  const internals = view as unknown as {
    isDestroyed?: boolean;
    docView: unknown;
    domObserver?: { forceFlush: () => void; flush: () => void };
  };
  if (internals.isDestroyed || !internals.docView || !internals.domObserver) return;
  internals.domObserver.forceFlush();
  internals.domObserver.flush();
}

export interface ImeComposingKeyEventState {
  readonly isComposing?: boolean;
  readonly keyCode?: number;
}

/**
 * 判断键盘事件是否处于 IME 组合态：原生 `isComposing`、WebKitGTK/Chromium 组合期
 * 遗留 `keyCode === 229` 或调用方跟踪的组合状态任一为真。缺少该守卫时，WebKitGTK
 * 中文输入法选词候选期间按 Enter/Escape/Ctrl+F 会触发画布搜索跳转、关闭搜索栏或
 * 误触快捷键；守卫测试：tests/canvasSearch.test.tsx、tests/canvasShortcuts.test.ts、
 * tests/textEditor.test.tsx。
 */
export function isImeComposingKeyEvent(
  event: ImeComposingKeyEventState,
  composition?: ImeComposition | boolean | null,
): boolean {
  return (
    event.isComposing === true ||
    event.keyCode === 229 ||
    (typeof composition === "boolean" ? composition : composition?.isComposing === true)
  );
}

/** compositionend 后延后一微任务再结算以等待 ProseMirror 同步 DOM；仅 settling 态允许同步 flushPending */
export class ImeComposition {
  private readonly view: EditorView;
  private readonly options: ImeCompositionOptions;
  private phase: CompositionPhase = "idle";
  private settleVersion = 0;
  private detachListeners = () => {};
  private waiters: Array<() => void> = [];

  constructor(view: EditorView, options: ImeCompositionOptions) {
    this.view = view;
    this.options = options;
  }

  get isActive(): boolean {
    return this.phase !== "idle" || (this.view.composing && this.view.hasFocus());
  }

  get isComposing(): boolean {
    return this.phase === "composing";
  }

  // idle 立即可结算；settling 同步冲刷以保证最终文本先回写；composing 延后至 compositionend 或 cancel/dispose 解除等待
  waitForSettle(): Promise<void> {
    if (this.phase === "idle") return Promise.resolve();
    if (this.phase === "settling") {
      this.flushPending();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  attach(): () => void {
    const root = this.view.dom;
    const handleStart = () => {
      if (this.phase === "idle") this.options.onStart();
      this.phase = "composing";
      this.settleVersion += 1;
    };
    const handleEnd = () => {
      if (this.phase === "idle") return;
      this.phase = "settling";
      const version = ++this.settleVersion;
      queueMicrotask(() => {
        if (version !== this.settleVersion || this.phase !== "settling") return;
        this.finish();
      });
    };
    const handleBlur = () => {
      if (this.phase === "settling") {
        this.flushPending();
      }
    };
    root.addEventListener("compositionstart", handleStart);
    root.addEventListener("compositionend", handleEnd);
    root.addEventListener("blur", handleBlur);
    this.detachListeners = () => {
      root.removeEventListener("compositionstart", handleStart);
      root.removeEventListener("compositionend", handleEnd);
      root.removeEventListener("blur", handleBlur);
    };
    return this.detachListeners;
  }

  flushPending(): void {
    if (this.phase !== "settling") return;
    this.settleVersion += 1;
    this.finish();
  }

  cancel(): void {
    if (this.phase === "idle") return;
    this.settleVersion += 1;
    this.phase = "idle";
    this.resolveWaiters();
  }

  dispose(): void {
    this.settleVersion += 1;
    this.phase = "idle";
    this.resolveWaiters();
    this.detachListeners();
    this.detachListeners = () => {};
  }

  private finish(): void {
    if (this.phase === "idle") return;
    flushEditorDomObserver(this.view);
    this.phase = "idle";
    this.options.onSettle();
    this.resolveWaiters();
  }

  private resolveWaiters(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }
}
