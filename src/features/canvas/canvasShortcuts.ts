import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Edge } from "@xyflow/react";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import {
  blocksCanvasSpaceShortcut,
  blocksCanvasToolShortcut,
  hasBlockingOverlay,
  hasNonCollapsedTextSelection,
  hasOpenEscapeLayer,
  isCanvasSearchShortcut,
  isCopyShortcut,
  isDuplicateShortcut,
  isInsideCanvasSearch,
  isInsideConfigurationDock,
  isInsideNodeActionBar,
  isInsideNodeNameEditor,
  isRedoShortcut,
  isTextEntryTarget,
  isUndoRedoShortcut,
  isUndoShortcut,
} from "@/lib/uiTargets";
import { filterInteractiveSelectedEdges } from "./canvasConnectionVisibility";
import { memberIDsForGroup, selectionMatchesFullGroup } from "./canvasGroupGeometry";
import { canvasStore } from "./canvasStore";
import type { CanvasToolMode } from "./canvasToolMode";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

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

function isGroupShortcut(
  event: Pick<CanvasShortcutKeyEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  return Boolean(
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "g",
  );
}

function isUngroupShortcut(
  event: Pick<CanvasShortcutKeyEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  return Boolean(
    (event.ctrlKey || event.metaKey) &&
    event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "g",
  );
}

export interface CanvasBubbleShortcutFacts {
  readonly keyEvent: CanvasShortcutKeyEvent;
  readonly hasBlockingOverlay: FactValue;
  readonly insideBlockingOverlayTextEntry: FactValue;
  readonly isTextEntryTarget: FactValue;
  readonly insideConfigurationDock: FactValue;
  readonly insideNodeActionBar?: FactValue;
  readonly insideSearchBar: FactValue;
  readonly insideNodeNameEditor: FactValue;
  readonly isGestureActive: FactValue;
  readonly hasNonCollapsedTextSelection: FactValue;
  readonly hasNodeSelection: FactValue;
  readonly hasSelection: FactValue;
  readonly hasGroupSelection?: FactValue;
  readonly canUngroupSelection?: FactValue;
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

type CanvasBubbleAction =
  | "undo"
  | "redo"
  | "copy_selection"
  | "duplicate_selection"
  | "group_selection"
  | "ungroup_selection"
  | "delete_selection";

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

function isSpacePanKey(keyEvent: CanvasShortcutKeyEvent): boolean {
  return (
    (keyEvent.key === " " || keyEvent.key === "Spacebar") &&
    !keyEvent.ctrlKey &&
    !keyEvent.metaKey &&
    !keyEvent.altKey
  );
}

type ActiveResizeShortcutAction = "cancel" | "undo" | "redo" | "activate_space_pan";

interface ActiveResizeShortcutFacts {
  readonly keyEvent: CanvasShortcutKeyEvent;
  readonly hasBlockingOverlay: FactValue;
  readonly hasOpenEscapeLayer: FactValue;
  readonly isTextEntryTarget: FactValue;
  readonly isSearchComposing: FactValue;
}

function decideActiveResizeShortcut(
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
    isSpacePanKey(keyEvent) &&
    !readFact(facts.hasBlockingOverlay) &&
    !readFact(facts.hasOpenEscapeLayer) &&
    !readFact(facts.isTextEntryTarget)
  ) {
    return "activate_space_pan";
  }
  return null;
}

type ActiveRewireShortcutAction = "cancel" | "activate_space_pan";

interface ActiveRewireShortcutFacts {
  readonly keyEvent: CanvasShortcutKeyEvent;
  readonly hasBlockingOverlay: FactValue;
  readonly hasOpenEscapeLayer: FactValue;
}

function decideActiveRewireShortcut(
  facts: ActiveRewireShortcutFacts,
): ActiveRewireShortcutAction | null {
  if (facts.keyEvent.key === "Escape") return "cancel";
  if (
    isSpacePanKey(facts.keyEvent) &&
    !readFact(facts.hasBlockingOverlay) &&
    !readFact(facts.hasOpenEscapeLayer)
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
  const copy = isCopyShortcut(facts.keyEvent);
  const duplicate = isDuplicateShortcut(facts.keyEvent);
  const group = isGroupShortcut(facts.keyEvent);
  const ungroup = isUngroupShortcut(facts.keyEvent);
  const deletesSelection = facts.keyEvent.key === "Delete" || facts.keyEvent.key === "Backspace";
  if (!undo && !redo && !copy && !duplicate && !group && !ungroup && !deletesSelection) {
    return { kind: "delegate_to_editor" };
  }
  if (
    (undo || redo || copy || duplicate || group || ungroup) &&
    isImeComposingKeyEvent(facts.keyEvent)
  ) {
    return { kind: "delegate_to_editor" };
  }
  if (isolation === "not_undo_redo" && readFact(facts.hasBlockingOverlay)) {
    return { kind: "delegate_to_editor" };
  }
  if (readFact(facts.isTextEntryTarget) || readFact(facts.insideSearchBar)) {
    return { kind: "delegate_to_editor" };
  }
  if (copy) {
    const hasCopyTarget =
      readFact(facts.hasNodeSelection) ||
      (facts.hasGroupSelection !== undefined && readFact(facts.hasGroupSelection));
    if (
      readFact(facts.insideNodeNameEditor) ||
      readFact(facts.isGestureActive) ||
      readFact(facts.hasNonCollapsedTextSelection) ||
      !hasCopyTarget
    ) {
      return { kind: "delegate_to_editor" };
    }
    return { kind: "execute_canvas_action", action: "copy_selection" };
  }
  if (
    readFact(facts.insideConfigurationDock) ||
    (facts.insideNodeActionBar !== undefined && readFact(facts.insideNodeActionBar))
  ) {
    return { kind: "delegate_to_editor" };
  }
  if (group) {
    if (
      readFact(facts.insideNodeNameEditor) ||
      readFact(facts.isGestureActive) ||
      !readFact(facts.hasNodeSelection)
    ) {
      return { kind: "delegate_to_editor" };
    }
    return { kind: "execute_canvas_action", action: "group_selection" };
  }
  if (ungroup) {
    if (
      readFact(facts.insideNodeNameEditor) ||
      readFact(facts.isGestureActive) ||
      !facts.canUngroupSelection ||
      !readFact(facts.canUngroupSelection)
    ) {
      return { kind: "delegate_to_editor" };
    }
    return { kind: "execute_canvas_action", action: "ungroup_selection" };
  }
  if (duplicate) {
    const hasDuplicateTarget =
      readFact(facts.hasNodeSelection) ||
      (facts.hasGroupSelection !== undefined && readFact(facts.hasGroupSelection));
    if (
      readFact(facts.insideNodeNameEditor) ||
      readFact(facts.isGestureActive) ||
      !hasDuplicateTarget
    ) {
      return { kind: "delegate_to_editor" };
    }
    return { kind: "execute_canvas_action", action: "duplicate_selection" };
  }
  if (undo) {
    return { kind: "execute_canvas_action", action: "undo" };
  }
  if (redo) {
    return { kind: "execute_canvas_action", action: "redo" };
  }
  if (
    readFact(facts.hasSelection) ||
    (facts.hasGroupSelection !== undefined && readFact(facts.hasGroupSelection))
  ) {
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

export interface UseCanvasWindowShortcutsOptions {
  readonly cancelActiveResize: () => boolean;
  readonly cancelActiveRewire: () => boolean;
  readonly cancelMinimapDrag: () => boolean;
  readonly handleVersionDragKeyDown: (event: KeyboardEvent) => boolean;
  readonly isConnectionDragging: () => boolean;
  readonly hasCanvasLayer: () => boolean;
  readonly hasSelection: () => boolean;
  readonly isSearchOpen: () => boolean;
  readonly searchComposingRef: RefObject<boolean>;
  readonly openSearch: () => void;
  readonly closeSearch: () => void;
  readonly closeCanvasLayer: () => void;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  readonly undo: () => Promise<boolean>;
  readonly redo: () => Promise<boolean>;
}

function handleResizeShortcut(
  event: KeyboardEvent,
  options: UseCanvasWindowShortcutsOptions,
): boolean {
  const resizeAction = decideActiveResizeShortcut({
    keyEvent: event,
    hasBlockingOverlay: () => hasBlockingOverlay(),
    hasOpenEscapeLayer: () => hasOpenEscapeLayer(event.target),
    isTextEntryTarget: () => isTextEntryTarget(event.target),
    isSearchComposing: () => options.searchComposingRef.current,
  });
  if (!resizeAction || !options.cancelActiveResize()) return false;
  event.preventDefault();
  event.stopPropagation();
  if (resizeAction === "undo") void options.undo().catch(() => {});
  else if (resizeAction === "redo") void options.redo().catch(() => {});
  else if (resizeAction === "activate_space_pan") {
    canvasStore.getState().setSpacePanActive(true);
  }
  return true;
}

function handleRewireShortcut(
  event: KeyboardEvent,
  options: UseCanvasWindowShortcutsOptions,
): boolean {
  const rewireAction = decideActiveRewireShortcut({
    keyEvent: event,
    hasBlockingOverlay: () => hasBlockingOverlay(),
    hasOpenEscapeLayer: () => hasOpenEscapeLayer(event.target),
  });
  if (!rewireAction || !options.cancelActiveRewire()) return false;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  if (rewireAction === "activate_space_pan") {
    canvasStore.getState().setSpacePanActive(true);
  }
  return true;
}

export function useCanvasWindowShortcuts(options: UseCanvasWindowShortcutsOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const current = optionsRef.current;
      if (handleResizeShortcut(event, current)) return;
      if (handleRewireShortcut(event, current)) return;
      if (event.key === "Escape" && current.cancelMinimapDrag()) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (current.handleVersionDragKeyDown(event)) return;
      if (event.key === "Escape" && current.isConnectionDragging()) return;
      const decision = decideCanvasCaptureShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        insideBlockingOverlayTextEntry: () =>
          isTextEntryTarget(event.target) && hasBlockingOverlay(event.target),
        hasOpenEscapeLayer: () => hasOpenEscapeLayer(event.target),
        insideConfigurationDock: () => isInsideConfigurationDock(event.target),
        insideNodeNameEditor: () => isInsideNodeNameEditor(event.target),
        hasCanvasLayer: current.hasCanvasLayer,
        isConnectionDragging: current.isConnectionDragging,
        isTextEntryTarget: () => isTextEntryTarget(event.target),
        insideSearchBar: () => isInsideCanvasSearch(event.target),
        isSearchOpen: current.isSearchOpen,
        isSearchComposing: () => current.searchComposingRef.current,
      });
      if (decision.kind === "block_penetration") {
        event.preventDefault();
        event.stopPropagation();
        // 仅阻断向下传播与画布冒泡监听，保留同级 window 捕获阶段弹窗（如 ImageAnnotateModal）的局部撤销/重做
        return;
      }
      if (decision.kind === "execute_canvas_action") {
        event.preventDefault();
        event.stopPropagation();
        if (decision.action === "close_canvas_layer") {
          current.closeCanvasLayer();
        } else if (decision.action === "open_search") {
          current.openSearch();
        } else {
          current.closeSearch();
        }
        return;
      }
      if (
        event.key === "Escape" &&
        isImeComposingKeyEvent(event, current.searchComposingRef.current)
      ) {
        return;
      }
      const toolDecision = decideCanvasToolShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        blocksToolKey: () => blocksCanvasToolShortcut(event.target),
        blocksSpaceKey: () => blocksCanvasSpaceShortcut(event.target),
        hasOpenEscapeLayer: () => hasOpenEscapeLayer(event.target),
        hasCanvasLayer: current.hasCanvasLayer,
        hasSelection: current.hasSelection,
        toolMode: canvasStore.getState().toolMode,
        spacePanActive: canvasStore.getState().spacePanActive,
      });
      if (toolDecision.kind === "delegate_to_editor") return;
      event.preventDefault();
      event.stopPropagation();
      if (toolDecision.action === "set_select") canvasStore.getState().setToolMode("select");
      else if (toolDecision.action === "set_hand") canvasStore.getState().setToolMode("hand");
      else if (toolDecision.action === "activate_space_pan") {
        canvasStore.getState().setSpacePanActive(true);
      } else {
        canvasStore.getState().clearSelection();
        current.setExpandedVersionNodeID(null);
        current.setConfigurationNode(null);
      }
    };
    const releaseSpacePan = () => {
      const state = canvasStore.getState();
      if (state.spacePanActive) state.setSpacePanActive(false);
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === " " || event.key === "Spacebar") releaseSpacePan();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", releaseSpacePan);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("blur", releaseSpacePan);
    };
  }, []);
}

export interface UseCanvasBubbleShortcutsOptions {
  readonly nodesRef: RefObject<CanvasFlowNode[]>;
  readonly edges: Edge[];
  readonly isEdgeInteractive: (edge: Edge) => boolean;
  readonly isGestureActive: () => boolean;
  readonly onRemoveSelection: () => void;
  readonly onCopy: () => void;
  readonly onDuplicate: () => void;
  readonly onGroup: () => void;
  readonly onUngroup: () => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
}

export function useCanvasBubbleShortcuts(options: UseCanvasBubbleShortcutsOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const current = optionsRef.current;
      const decision = decideCanvasBubbleShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        insideBlockingOverlayTextEntry: () =>
          isTextEntryTarget(event.target) && hasBlockingOverlay(event.target),
        isTextEntryTarget: () => isTextEntryTarget(event.target),
        insideConfigurationDock: () => isInsideConfigurationDock(event.target),
        insideNodeActionBar: () => isInsideNodeActionBar(event.target),
        insideSearchBar: () => isInsideCanvasSearch(event.target),
        insideNodeNameEditor: () => isInsideNodeNameEditor(event.target),
        isGestureActive: current.isGestureActive,
        hasNonCollapsedTextSelection,
        hasNodeSelection: () => current.nodesRef.current.some((node) => node.selected),
        hasGroupSelection: () => {
          const state = canvasStore.getState();
          return (
            state.selectedGroupID !== null &&
            memberIDsForGroup(state.selectedGroupID, state.records, state.activeLayoutOverlays)
              .length > 0
          );
        },
        hasSelection: () =>
          current.nodesRef.current.some((node) => node.selected) ||
          filterInteractiveSelectedEdges(current.edges, current.isEdgeInteractive).length > 0,
        canUngroupSelection: () => {
          const state = canvasStore.getState();
          if (state.selectedGroupID) return true;
          const selectedIDs = current.nodesRef.current
            .filter((node) => node.selected)
            .map((node) => node.id);
          return (
            selectionMatchesFullGroup(selectedIDs, state.records, state.activeLayoutOverlays) !==
            null
          );
        },
      });
      if (decision.kind === "delegate_to_editor") return;
      event.preventDefault();
      if (decision.kind === "block_penetration") {
        event.stopPropagation();
        return;
      }
      switch (decision.action) {
        case "undo":
          current.onUndo();
          return;
        case "redo":
          current.onRedo();
          return;
        case "copy_selection":
          current.onCopy();
          return;
        case "duplicate_selection":
          current.onDuplicate();
          return;
        case "group_selection":
          current.onGroup();
          return;
        case "ungroup_selection":
          current.onUngroup();
          return;
        case "delete_selection":
          current.onRemoveSelection();
          return;
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
}
