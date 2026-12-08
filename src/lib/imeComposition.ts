import type { EditorView } from "@tiptap/pm/view";

export interface ImeCompositionOptions {
  onStart: () => void;
  onSettle: () => void;
}

type CompositionPhase = "idle" | "composing" | "settling";

export function flushEditorDomObserver(view: EditorView): void {
  const internals = view as unknown as {
    isDestroyed?: boolean;
    docView: unknown;
    domObserver?: { forceFlush: () => void; flush: () => void };
  };
  if (internals.isDestroyed || !internals.docView || !internals.domObserver) return;
  internals.domObserver.forceFlush();
  internals.domObserver.flush();
}

/** compositionend 后延后一微任务再结算以等待 ProseMirror 同步 DOM；仅 settling 态允许同步 flushPending */
export class ImeComposition {
  private readonly view: EditorView;
  private readonly options: ImeCompositionOptions;
  private phase: CompositionPhase = "idle";
  private settleVersion = 0;
  private detachListeners = () => {};

  constructor(view: EditorView, options: ImeCompositionOptions) {
    this.view = view;
    this.options = options;
  }

  get isActive(): boolean {
    return this.phase !== "idle" || (this.view.composing && this.view.hasFocus());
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

  dispose(): void {
    this.settleVersion += 1;
    this.phase = "idle";
    this.detachListeners();
    this.detachListeners = () => {};
  }

  private finish(): void {
    if (this.phase === "idle") return;
    flushEditorDomObserver(this.view);
    this.phase = "idle";
    this.options.onSettle();
  }
}
