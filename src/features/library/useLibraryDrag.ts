import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { Asset, AssetItem, DesignSheet, Folder, SavedPrompt } from "@/api/client";
import {
  descendantFolderIDs,
  type ApplyPromptOutcome,
  type DragPayload,
  type DragState,
  type LibraryEntryKind,
} from "./libraryTypes";

export type LibraryDragCanvasNode = {
  id: string;
  type: string;
  hasContent: boolean;
  taskLocked: boolean;
};

export type UseLibraryDragOptions = {
  open: boolean;
  folders: Folder[];
  canvasNodes: LibraryDragCanvasNode[];
  getSessionVersion?: () => number;
  onDropProjectAsset: (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onDropLibraryItem: (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onDropPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<ApplyPromptOutcome>;
  onDropDesignSheet?: (
    sheet: DesignSheet,
    nodeID: string | undefined,
    options?: { showNotice?: boolean },
  ) => Promise<"attached" | "rejected_blank">;
  onOrganizeFolder: (folder: Folder, targetFolderID: string) => Promise<void>;
  onOrganizeItem: (kind: LibraryEntryKind, id: string, targetFolderID: string) => Promise<void>;
  onCanvasSuccess: (payload: DragPayload, sessionVersion: number) => void;
  onError: (cause: unknown, sessionVersion: number) => void;
  onOutsideDropWithoutPane: (sessionVersion: number) => void;
  onDesignSheetBlankDrop?: (sessionVersion: number) => void;
};

export interface UseLibraryDragResult {
  readonly drag: DragState | null;
  readonly dropTargetFolderID: string | null;
  beginDrag(payload: DragPayload, event: ReactPointerEvent<HTMLElement>): void;
  cancelDrag(): void;
}

const DRAG_THRESHOLD_PX = 5;
const INTERACTIVE_DRAG_IGNORE = "button:not([data-library-tree-item]),input,select,textarea,a";

function topmostElement(clientX: number, clientY: number, selector: string): HTMLElement | null {
  for (const element of document.elementsFromPoint(clientX, clientY)) {
    const matched = element.closest<HTMLElement>(selector);
    if (matched) return matched;
  }
  return null;
}

function isInsideLibraryModal(clientX: number, clientY: number): boolean {
  const rect = document
    .querySelector<HTMLElement>('[data-testid="library-modal"]')
    ?.getBoundingClientRect();
  if (!rect) return false;
  return (
    clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
  );
}

function resolveDragMode(
  kind: DragPayload["kind"],
  currentMode: DragState["mode"],
  clientX: number,
  clientY: number,
): "organize" | "canvas-drop" {
  if (kind === "project-asset") return "canvas-drop";
  if (kind === "folder") return "organize";
  if (currentMode === "canvas-drop") return "canvas-drop";
  return isInsideLibraryModal(clientX, clientY) ? "organize" : "canvas-drop";
}

function resolveDropFolderID(
  payload: DragPayload,
  clientX: number,
  clientY: number,
  folders: Folder[],
): string | null {
  const targetFolderID =
    topmostElement(clientX, clientY, "[data-drop-folder-id]")?.getAttribute(
      "data-drop-folder-id",
    ) ?? null;
  if (targetFolderID === null) return null;
  if (payload.kind === "folder") {
    if (targetFolderID === payload.folder.id || targetFolderID === (payload.folder.parent_id ?? ""))
      return null;
    return descendantFolderIDs(folders, payload.folder.id).has(targetFolderID)
      ? null
      : targetFolderID;
  }
  if (payload.kind === "library-item") {
    return targetFolderID === (payload.item.folder_id ?? "") ? null : targetFolderID;
  }
  if (payload.kind === "prompt") {
    return targetFolderID === (payload.prompt.folder_id ?? "") ? null : targetFolderID;
  }
  if (payload.kind === "design-sheet") {
    return targetFolderID === (payload.sheet.folder_id ?? "") ? null : targetFolderID;
  }
  return null;
}

function isCanvasDropValid(payload: DragPayload, node: LibraryDragCanvasNode | undefined): boolean {
  if (!node || node.taskLocked) return false;
  if (payload.kind === "project-asset") return node.type === payload.asset.kind && !node.hasContent;
  if (payload.kind === "library-item") return node.type === payload.item.kind && !node.hasContent;
  if (payload.kind === "prompt") return node.type === payload.prompt.node_kind;
  if (payload.kind === "design-sheet") return true;
  return false;
}

export function useLibraryDrag(options: UseLibraryDragOptions): UseLibraryDragResult {
  const [drag, setDrag] = useState<DragState | null>(null);
  const [dropTargetFolderID, setDropTargetFolderID] = useState<string | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const hoveredNodeRef = useRef<HTMLElement | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const clearHoveredNode = useCallback(() => {
    if (!hoveredNodeRef.current) return;
    hoveredNodeRef.current.classList.remove("is-library-drop-valid", "is-library-drop-invalid");
    hoveredNodeRef.current = null;
  }, []);

  const cancelDrag = useCallback(() => {
    dragRef.current = null;
    setDrag(null);
    setDropTargetFolderID(null);
    clearHoveredNode();
    document.body.classList.remove("library-dragging");
  }, [clearHoveredNode]);

  useEffect(() => {
    if (!options.open) {
      cancelDrag();
      return;
    }

    const { move } = createLibraryDragMoveHandler({
      dragRef,
      setDrag,
      optionsRef,
      clearHoveredNode,
      setDropTargetFolderID,
      hoveredNodeRef,
    });

    const { up } = createLibraryDropHandler(dragRef, cancelDrag, optionsRef);

    const cancel = () => cancelDrag();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      cancelDrag();
    };
  }, [cancelDrag, clearHoveredNode, options.open]);

  const beginDrag = useCallback((payload: DragPayload, event: ReactPointerEvent<HTMLElement>) => {
    if (
      event.button !== 0 ||
      (event.target instanceof Element && event.target.closest(INTERACTIVE_DRAG_IGNORE))
    ) {
      return;
    }
    const initialState: DragState = {
      payload,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      active: false,
    };
    dragRef.current = initialState;
    setDrag(initialState);
  }, []);

  return { drag, dropTargetFolderID, beginDrag, cancelDrag };
}

function createLibraryDropHandler(
  dragRef: RefObject<DragState | null>,
  cancelDrag: () => void,
  optionsRef: RefObject<UseLibraryDragOptions>,
) {
  const up = (event: PointerEvent) => {
    const current = dragRef.current;
    if (!current?.active) {
      cancelDrag();
      return;
    }

    const latest = optionsRef.current;
    const sessionVersion = latest.getSessionVersion ? latest.getSessionVersion() : 0;
    const finalMode = resolveDragMode(
      current.payload.kind,
      current.mode,
      event.clientX,
      event.clientY,
    );
    if (finalMode === "organize") {
      const targetFolderID = resolveDropFolderID(
        current.payload,
        event.clientX,
        event.clientY,
        latest.folders,
      );
      cancelDrag();
      if (targetFolderID === null) return;
      let operation: Promise<void>;
      if (current.payload.kind === "folder")
        operation = latest.onOrganizeFolder(current.payload.folder, targetFolderID);
      else if (current.payload.kind === "library-item")
        operation = latest.onOrganizeItem("asset", current.payload.item.id, targetFolderID);
      else if (current.payload.kind === "prompt")
        operation = latest.onOrganizeItem("prompt", current.payload.prompt.id, targetFolderID);
      else if (current.payload.kind === "design-sheet")
        operation = latest.onOrganizeItem("design-sheet", current.payload.sheet.id, targetFolderID);
      else return;
      void operation.catch((cause) => latest.onError(cause, sessionVersion));
      return;
    }

    if (
      current.payload.kind === "project-asset" &&
      isInsideLibraryModal(event.clientX, event.clientY)
    ) {
      cancelDrag();
      return;
    }

    const pane = document.querySelector<HTMLElement>(".react-flow__pane")?.getBoundingClientRect();
    if (
      !pane ||
      event.clientX < pane.left ||
      event.clientX > pane.right ||
      event.clientY < pane.top ||
      event.clientY > pane.bottom
    ) {
      cancelDrag();
      latest.onOutsideDropWithoutPane(sessionVersion);
      return;
    }

    const targetNode = topmostElement(event.clientX, event.clientY, ".react-flow__node[data-id]");
    cancelDrag();
    const point = { x: event.clientX, y: event.clientY };
    const nodeID = targetNode?.dataset.id;
    let operation: Promise<unknown>;
    if (current.payload.kind === "project-asset")
      operation = latest.onDropProjectAsset(current.payload.asset, nodeID, point);
    else if (current.payload.kind === "library-item")
      operation = latest.onDropLibraryItem(current.payload.item, nodeID, point);
    else if (current.payload.kind === "prompt")
      operation = latest.onDropPrompt(current.payload.prompt, nodeID, point);
    else if (current.payload.kind === "design-sheet" && latest.onDropDesignSheet)
      operation = latest.onDropDesignSheet(current.payload.sheet, nodeID, { showNotice: false });
    else return;
    void operation
      .then((result) => {
        if (current.payload.kind === "prompt" && result === "cancelled") return;
        if (current.payload.kind === "design-sheet" && result === "rejected_blank") {
          latest.onDesignSheetBlankDrop?.(sessionVersion);
          return;
        }
        latest.onCanvasSuccess(current.payload, sessionVersion);
      })
      .catch((cause) => latest.onError(cause, sessionVersion));
  };
  return { up };
}

interface CreateLibraryDragMoveHandlerOptions {
  dragRef: RefObject<DragState | null>;
  setDrag: Dispatch<SetStateAction<DragState | null>>;
  optionsRef: RefObject<UseLibraryDragOptions>;
  clearHoveredNode: () => void;
  setDropTargetFolderID: Dispatch<SetStateAction<string | null>>;
  hoveredNodeRef: RefObject<HTMLElement | null>;
}

function createLibraryDragMoveHandler({
  dragRef,
  setDrag,
  optionsRef,
  clearHoveredNode,
  setDropTargetFolderID,
  hoveredNodeRef,
}: CreateLibraryDragMoveHandlerOptions) {
  const move = (event: PointerEvent) => {
    const current = dragRef.current;
    if (!current) return;
    const active =
      current.active ||
      Math.hypot(event.clientX - current.startX, event.clientY - current.startY) >
        DRAG_THRESHOLD_PX;
    if (!active) {
      dragRef.current = { ...current, x: event.clientX, y: event.clientY };
      return;
    }

    const mode = resolveDragMode(current.payload.kind, current.mode, event.clientX, event.clientY);
    const next: DragState = {
      ...current,
      x: event.clientX,
      y: event.clientY,
      active: true,
      mode,
    };
    dragRef.current = next;
    setDrag(next);

    const latest = optionsRef.current;
    if (mode === "organize") {
      clearHoveredNode();
      const nextFolderID = resolveDropFolderID(
        next.payload,
        event.clientX,
        event.clientY,
        latest.folders,
      );
      setDropTargetFolderID((previous) => (previous === nextFolderID ? previous : nextFolderID));
      return;
    }

    // 拖出弹窗到画布时通过 body.library-dragging 开启弹窗指针穿透
    document.body.classList.add("library-dragging");
    setDropTargetFolderID(null);
    if (
      next.payload.kind === "project-asset" &&
      isInsideLibraryModal(event.clientX, event.clientY)
    ) {
      clearHoveredNode();
      return;
    }
    const targetNode = topmostElement(event.clientX, event.clientY, ".react-flow__node[data-id]");
    if (hoveredNodeRef.current !== targetNode) clearHoveredNode();
    if (!targetNode) return;
    const matched = latest.canvasNodes.find((candidate) => candidate.id === targetNode.dataset.id);
    const valid = isCanvasDropValid(next.payload, matched);
    hoveredNodeRef.current = targetNode;
    targetNode.classList.toggle("is-library-drop-valid", valid);
    targetNode.classList.toggle("is-library-drop-invalid", !valid);
  };
  return { move };
}
