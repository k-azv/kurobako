import { isUndoRedoShortcut, isUndoShortcut } from "@/lib/uiTargets";

export interface CanvasShortcutKeyEvent {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
}

type FactValue = boolean | (() => boolean);

export interface CanvasCaptureShortcutFacts {
  readonly keyEvent: CanvasShortcutKeyEvent;
  readonly hasBlockingOverlay: FactValue;
  readonly insideBlockingOverlayTextEntry: FactValue;
  readonly hasOpenEscapeLayer: FactValue;
  readonly insideConfigurationDock: FactValue;
  readonly hasContextMenu: FactValue;
  readonly hasCanvasLayer: FactValue;
}

export interface CanvasBubbleShortcutFacts {
  readonly keyEvent: CanvasShortcutKeyEvent;
  readonly hasBlockingOverlay: FactValue;
  readonly insideBlockingOverlayTextEntry: FactValue;
  readonly isTextEntryTarget: FactValue;
  readonly insideConfigurationDock: FactValue;
  readonly hasSelection: FactValue;
}

export type CanvasCaptureAction =
  | "close_context_menu"
  | "close_canvas_layer"
  | "cancel_pending_configuration_click";

export type CanvasBubbleAction = "undo" | "delete_selection";

type ShortcutDecision<Action extends string> =
  | { readonly kind: "delegate_to_editor" }
  | { readonly kind: "block_penetration" }
  | { readonly kind: "execute_canvas_action"; readonly action: Action };

export type CanvasCaptureShortcutDecision = ShortcutDecision<CanvasCaptureAction>;
export type CanvasBubbleShortcutDecision = ShortcutDecision<CanvasBubbleAction>;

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
  if (facts.keyEvent.key === "Escape" && !facts.keyEvent.defaultPrevented) {
    if (readFact(facts.hasOpenEscapeLayer) || readFact(facts.insideConfigurationDock)) {
      return { kind: "delegate_to_editor" };
    }
    if (readFact(facts.hasContextMenu)) {
      return { kind: "execute_canvas_action", action: "close_context_menu" };
    }
    if (readFact(facts.hasCanvasLayer)) {
      return { kind: "execute_canvas_action", action: "close_canvas_layer" };
    }
    return {
      kind: "execute_canvas_action",
      action: "cancel_pending_configuration_click",
    };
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
  const deletesSelection = facts.keyEvent.key === "Delete" || facts.keyEvent.key === "Backspace";
  if (!undo && !deletesSelection) return { kind: "delegate_to_editor" };
  if (isolation === "not_undo_redo" && readFact(facts.hasBlockingOverlay)) {
    return { kind: "delegate_to_editor" };
  }
  if (readFact(facts.isTextEntryTarget) || readFact(facts.insideConfigurationDock)) {
    return { kind: "delegate_to_editor" };
  }
  if (undo) {
    return { kind: "execute_canvas_action", action: "undo" };
  }
  if (readFact(facts.hasSelection)) {
    return { kind: "execute_canvas_action", action: "delete_selection" };
  }
  return { kind: "delegate_to_editor" };
}
