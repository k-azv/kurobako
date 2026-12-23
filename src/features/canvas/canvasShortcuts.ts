import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import {
  isCanvasSearchShortcut,
  isRedoShortcut,
  isUndoRedoShortcut,
  isUndoShortcut,
} from "@/lib/uiTargets";
import type { CanvasToolMode } from "./canvasToolMode";

export interface CanvasShortcutKeyEvent {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
}

type FactValue = boolean | (() => boolean);

export interface CanvasCaptureShortcutFacts {
  readonly keyEvent: CanvasShortcutKeyEvent;
  readonly hasBlockingOverlay: FactValue;
  readonly insideBlockingOverlayTextEntry: FactValue;
  readonly hasOpenEscapeLayer: FactValue;
  readonly insideConfigurationDock: FactValue;
  readonly insideNodeNameEditor: FactValue;
  readonly hasCanvasLayer: FactValue;
  readonly isConnectionDragging: FactValue;
  readonly isTextEntryTarget: FactValue;
  readonly insideSearchBar: FactValue;
  readonly isSearchOpen: FactValue;
  readonly isSearchComposing: FactValue;
}

export interface CanvasBubbleShortcutFacts {
  readonly keyEvent: CanvasShortcutKeyEvent;
  readonly hasBlockingOverlay: FactValue;
  readonly insideBlockingOverlayTextEntry: FactValue;
  readonly isTextEntryTarget: FactValue;
  readonly insideConfigurationDock: FactValue;
  readonly insideSearchBar: FactValue;
  readonly hasSelection: FactValue;
}

export interface CanvasToolShortcutFacts {
  readonly keyEvent: CanvasShortcutKeyEvent;
  readonly hasBlockingOverlay: FactValue;
  readonly blocksToolKey: FactValue;
  readonly blocksSpaceKey: FactValue;
  readonly hasOpenEscapeLayer: FactValue;
  readonly hasCanvasLayer: FactValue;
  readonly hasSelection: FactValue;
  readonly toolMode: CanvasToolMode;
  readonly spacePanActive: boolean;
}

type CanvasCaptureAction = "close_canvas_layer" | "open_search" | "close_search";

type CanvasBubbleAction = "undo" | "redo" | "delete_selection";

type CanvasToolAction = "set_select" | "set_hand" | "activate_space_pan" | "clear_selection";

type ShortcutDecision<Action extends string> =
  | { readonly kind: "delegate_to_editor" }
  | { readonly kind: "block_penetration" }
  | { readonly kind: "execute_canvas_action"; readonly action: Action };

type ToolShortcutDecision =
  | { readonly kind: "delegate_to_editor" }
  | { readonly kind: "execute_canvas_tool_action"; readonly action: CanvasToolAction };

export type CanvasCaptureShortcutDecision = ShortcutDecision<CanvasCaptureAction>;
export type CanvasBubbleShortcutDecision = ShortcutDecision<CanvasBubbleAction>;
export type CanvasToolShortcutDecision = ToolShortcutDecision;

type OverlayUndoIsolation =
  | "not_undo_redo"
  | "no_blocking_overlay"
  | "delegate_to_editor"
  | "block_penetration";

function readFact(value: FactValue): boolean {
  return typeof value === "function" ? value() : value;
}

function decideOverlayUndoIsolation(
  keyEvent: CanvasShortcutKeyEvent,
  hasBlockingOverlay: FactValue,
  insideBlockingOverlayTextEntry: FactValue,
): OverlayUndoIsolation {
  if (!isUndoRedoShortcut(keyEvent)) return "not_undo_redo";
  if (!readFact(hasBlockingOverlay)) return "no_blocking_overlay";
  if (readFact(insideBlockingOverlayTextEntry)) return "delegate_to_editor";
  return "block_penetration";
}

type ActiveResizeShortcutAction = "cancel" | "undo" | "redo" | "activate_space_pan";

export interface ActiveResizeShortcutFacts {
  readonly keyEvent: CanvasShortcutKeyEvent;
  readonly hasBlockingOverlay: FactValue;
  readonly hasOpenEscapeLayer: FactValue;
  readonly isTextEntryTarget: FactValue;
  readonly isSearchComposing: FactValue;
}

export function decideActiveResizeShortcut(
  facts: ActiveResizeShortcutFacts,
): ActiveResizeShortcutAction | null {
  const { keyEvent } = facts;
  if (keyEvent.key === "Escape") return "cancel";
  if (
    (isUndoShortcut(keyEvent) || isRedoShortcut(keyEvent)) &&
    !isImeComposingKeyEvent(keyEvent, readFact(facts.isSearchComposing)) &&
    !readFact(facts.hasBlockingOverlay)
  ) {
    return isUndoShortcut(keyEvent) ? "undo" : "redo";
  }
  if (
    (keyEvent.key === " " || keyEvent.key === "Spacebar") &&
    !keyEvent.ctrlKey &&
    !keyEvent.metaKey &&
    !keyEvent.altKey &&
    !readFact(facts.hasBlockingOverlay) &&
    !readFact(facts.hasOpenEscapeLayer) &&
    !readFact(facts.isTextEntryTarget)
  ) {
    return "activate_space_pan";
  }
  return null;
}

export function decideCanvasCaptureShortcut(
  facts: CanvasCaptureShortcutFacts,
): CanvasCaptureShortcutDecision {
  const isolation = decideOverlayUndoIsolation(
    facts.keyEvent,
    facts.hasBlockingOverlay,
    facts.insideBlockingOverlayTextEntry,
  );
  if (isolation === "delegate_to_editor") return { kind: "delegate_to_editor" };
  if (isolation === "block_penetration") return { kind: "block_penetration" };
  if (isCanvasSearchShortcut(facts.keyEvent)) {
    if (facts.keyEvent.defaultPrevented || isImeComposingKeyEvent(facts.keyEvent)) {
      return { kind: "delegate_to_editor" };
    }
    if (
      readFact(facts.isConnectionDragging) ||
      readFact(facts.hasBlockingOverlay) ||
      readFact(facts.hasOpenEscapeLayer) ||
      readFact(facts.insideNodeNameEditor) ||
      (readFact(facts.isTextEntryTarget) && !readFact(facts.insideSearchBar))
    ) {
      return { kind: "delegate_to_editor" };
    }
    return { kind: "execute_canvas_action", action: "open_search" };
  }
  if (facts.keyEvent.key === "Escape") {
    if (
      facts.keyEvent.defaultPrevented ||
      isImeComposingKeyEvent(facts.keyEvent) ||
      readFact(facts.isSearchComposing)
    ) {
      return { kind: "delegate_to_editor" };
    }
    if (readFact(facts.hasOpenEscapeLayer) || readFact(facts.insideNodeNameEditor)) {
      return { kind: "delegate_to_editor" };
    }
    if (readFact(facts.insideSearchBar) && readFact(facts.isSearchOpen)) {
      return { kind: "execute_canvas_action", action: "close_search" };
    }
    if (readFact(facts.insideConfigurationDock)) {
      return { kind: "delegate_to_editor" };
    }
    if (readFact(facts.hasCanvasLayer)) {
      return { kind: "execute_canvas_action", action: "close_canvas_layer" };
    }
    if (readFact(facts.isSearchOpen)) {
      return { kind: "execute_canvas_action", action: "close_search" };
    }
    return { kind: "delegate_to_editor" };
  }
  return { kind: "delegate_to_editor" };
}

export function decideCanvasBubbleShortcut(
  facts: CanvasBubbleShortcutFacts,
): CanvasBubbleShortcutDecision {
  const isolation = decideOverlayUndoIsolation(
    facts.keyEvent,
    facts.hasBlockingOverlay,
    facts.insideBlockingOverlayTextEntry,
  );
  if (isolation === "block_penetration") return { kind: "block_penetration" };
  if (isolation === "delegate_to_editor") return { kind: "delegate_to_editor" };
  if (facts.keyEvent.defaultPrevented) return { kind: "delegate_to_editor" };
  const undo = isUndoShortcut(facts.keyEvent);
  const redo = isRedoShortcut(facts.keyEvent);
  const deletesSelection = facts.keyEvent.key === "Delete" || facts.keyEvent.key === "Backspace";
  if (!undo && !redo && !deletesSelection) return { kind: "delegate_to_editor" };
  if ((undo || redo) && isImeComposingKeyEvent(facts.keyEvent)) {
    return { kind: "delegate_to_editor" };
  }
  if (isolation === "not_undo_redo" && readFact(facts.hasBlockingOverlay)) {
    return { kind: "delegate_to_editor" };
  }
  if (
    readFact(facts.isTextEntryTarget) ||
    readFact(facts.insideConfigurationDock) ||
    readFact(facts.insideSearchBar)
  ) {
    return { kind: "delegate_to_editor" };
  }
  if (undo) {
    return { kind: "execute_canvas_action", action: "undo" };
  }
  if (redo) {
    return { kind: "execute_canvas_action", action: "redo" };
  }
  if (readFact(facts.hasSelection)) {
    return { kind: "execute_canvas_action", action: "delete_selection" };
  }
  return { kind: "delegate_to_editor" };
}

export function decideCanvasToolShortcut(
  facts: CanvasToolShortcutFacts,
): CanvasToolShortcutDecision {
  const { keyEvent } = facts;
  const delegate = { kind: "delegate_to_editor" } as const;

  if (keyEvent.key === "Escape") {
    if (
      keyEvent.defaultPrevented ||
      readFact(facts.hasBlockingOverlay) ||
      readFact(facts.blocksToolKey) ||
      readFact(facts.hasOpenEscapeLayer) ||
      readFact(facts.hasCanvasLayer)
    ) {
      return delegate;
    }
    if (readFact(facts.hasSelection)) {
      return facts.spacePanActive
        ? delegate
        : { kind: "execute_canvas_tool_action", action: "clear_selection" };
    }
    if (facts.toolMode === "hand" || facts.spacePanActive) {
      return { kind: "execute_canvas_tool_action", action: "set_select" };
    }
    return delegate;
  }

  if (keyEvent.key === " " || keyEvent.key === "Spacebar") {
    if (
      keyEvent.defaultPrevented ||
      readFact(facts.hasBlockingOverlay) ||
      readFact(facts.hasOpenEscapeLayer) ||
      readFact(facts.blocksSpaceKey) ||
      readFact(facts.blocksToolKey) ||
      facts.toolMode === "hand" ||
      facts.spacePanActive
    ) {
      return delegate;
    }
    return { kind: "execute_canvas_tool_action", action: "activate_space_pan" };
  }

  if (!keyEvent.ctrlKey && !keyEvent.metaKey && !keyEvent.altKey) {
    const key = keyEvent.key.toLowerCase();
    if (key !== "v" && key !== "h") return delegate;
    if (
      keyEvent.defaultPrevented ||
      readFact(facts.hasBlockingOverlay) ||
      readFact(facts.hasOpenEscapeLayer) ||
      readFact(facts.blocksToolKey)
    ) {
      return delegate;
    }
    return {
      kind: "execute_canvas_tool_action",
      action: key === "v" ? "set_select" : "set_hand",
    };
  }

  return delegate;
}

export function normalizeCanvasShiftWheel(event: WheelEvent): void {
  const target = event.target;
  if (
    !event.shiftKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.defaultPrevented ||
    !(target instanceof Element) ||
    !target.closest(".react-flow__renderer") ||
    target.closest(".nowheel")
  ) {
    return;
  }

  // React Flow replaces deltaX with deltaY when Shift is held on Linux.
  // WebKitGTK can already deliver the movement on deltaX.
  const deltaX = event.deltaX || event.deltaY;
  if (!deltaX) return;

  event.preventDefault();
  event.stopPropagation();
  target.dispatchEvent(
    new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX: event.clientX,
      clientY: event.clientY,
      deltaMode: event.deltaMode,
      deltaX,
    }),
  );
}
