import type {
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
  RefObject,
  SetStateAction,
} from "react";
import type { Edge } from "@xyflow/react";
import type { CanvasNode } from "@/api/client";
import {
  ClipboardPaste,
  Copy,
  Crop,
  Download,
  FileText,
  Info,
  Layers3,
  Library,
  Pencil,
  PencilLine,
  Scan,
  Trash2,
  Unplug,
  Upload,
  type IconComponent,
} from "@/components/ui/icons";
import {
  ContextMenu,
  MenuItem,
  MenuSeparator,
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
  type MenuFocusReturn,
} from "@/components/ui/menu";
import { nodeKinds, type NodeKind } from "@/components/nodeKinds";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { collectDesignSheetItemsFromNodes } from "@/components/shared/designSheetDraft";
import { canEditDerivedImageSource } from "@/components/shared/workspaceContracts";
import { activeLocale, activeMessages, useLocale } from "@/lib/i18n";
import { hasTaskLockedNode, type ProjectTaskView } from "@/lib/taskState";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { resolveCanvasGroupColor, type CanvasGroupColorKey } from "./canvasGroupColors";
import { renderGroupContextMenuItems, renderGroupMembershipMenuItem } from "./CanvasGroupMenu";
import {
  hasGroupedNode,
  memberIDsForGroup,
  selectionMatchesFullGroup,
  type CanvasGroupProjection,
} from "./canvasGroupGeometry";
import { canvasStore } from "./canvasStore";
import { filterInteractiveSelectedEdges } from "./canvasConnectionVisibility";
import { visibleCanvasCenter } from "./projectAssetPlacement";

export type SelectionMenuEdge = Pick<Edge, "id" | "source" | "target">;

export interface SelectionMenuTargets {
  readonly nodeIDs: string[];
  readonly edges: SelectionMenuEdge[];
}

export function collectSelectionMenuTargets(
  selectedNodes: readonly { readonly id: string }[],
  edges: readonly Edge[],
  isEdgeInteractive: (edge: Edge) => boolean,
): SelectionMenuTargets {
  const nodeIDs = selectedNodes.map((node) => node.id);
  const selectedNodeIDs = new Set(nodeIDs);
  return {
    nodeIDs,
    edges: filterInteractiveSelectedEdges(edges, isEdgeInteractive)
      .filter((edge) => !selectedNodeIDs.has(edge.source) && !selectedNodeIDs.has(edge.target))
      .map(({ id, source, target }) => ({ id, source, target })),
  };
}

export function selectionHasExportableNode(
  nodeIDs: readonly string[],
  nodes: readonly CanvasFlowNode[],
  getTextBody: (nodeID: string) => string | undefined,
): boolean {
  const byID = new Map(nodes.map((node) => [node.id, node]));
  for (const nodeID of nodeIDs) {
    const node = byID.get(nodeID);
    if (!node) continue;
    if (node.type === "text") {
      const knownBody = getTextBody(nodeID);
      if (knownBody !== undefined) {
        if (knownBody.trim() !== "") return true;
      } else if (node.data.currentAssetID) {
        return true;
      }
      continue;
    }
    if (node.data.media && node.data.currentAssetID) return true;
  }
  return false;
}

export function selectionMenuDeleteLabel(targets: SelectionMenuTargets): string {
  const messages = activeMessages();
  const counts: string[] = [];
  if (targets.nodeIDs.length)
    counts.push(messages.canvasSelectionNodeCount(targets.nodeIDs.length));
  if (targets.edges.length) counts.push(messages.canvasSelectionEdgeCount(targets.edges.length));
  const localeTag = activeLocale();
  const items = new Intl.ListFormat(localeTag, {
    type: "conjunction",
    style: localeTag.toLowerCase().startsWith("zh") ? "narrow" : "long",
  }).format(counts);
  return messages.canvasMenuDeleteSelection(items);
}

type CanvasMenuBase = {
  anchor: MenuAnchor;
  returnFocus: Element | null;
  fallbackFocus?: Element | null;
};

export type CanvasMenu =
  | (CanvasMenuBase & {
      kind: "pane";
      clientX: number;
      clientY: number;
    })
  | (CanvasMenuBase & {
      kind: "node";
      nodeID: string;
      selectedIDs: string[];
      taskLocked: boolean;
      fullGroupID?: string | null;
      hasGroupedMember?: boolean;
    })
  | (CanvasMenuBase & {
      kind: "edge";
      edgeID: string;
      source: string;
      target: string;
    })
  | (CanvasMenuBase & {
      kind: "selection";
      nodeIDs: string[];
      edges: SelectionMenuEdge[];
      taskLocked: boolean;
      canExport: boolean;
      canSaveDesignSheet?: boolean;
      fullGroupID?: string | null;
      hasGroupedMember?: boolean;
    })
  | (CanvasMenuBase & {
      kind: "group";
      groupID: string;
      groupColor: CanvasGroupColorKey;
      memberIDs: string[];
      taskLocked: boolean;
      canExport: boolean;
    });

export interface CreatePaneMenuHandlerProps extends CreateSelectionMenuHandlerProps {
  nodesRef: RefObject<CanvasFlowNode[]>;
}

export function createPaneMenuHandler({
  setMenu,
  selectionMenu,
  canvas,
  nodesRef,
}: CreatePaneMenuHandlerProps): (event: MouseEvent | ReactMouseEvent<Element, MouseEvent>) => void {
  return (event) => {
    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
    if (shouldPreserveNativeContextMenu(nativeEvent)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    const selectedNodes = nodesRef.current.filter((node) => node.selected);
    if (selectedNodes.length >= 2) {
      const frame = canvas.current?.querySelector<HTMLElement>(
        '[data-testid="canvas-multi-selection"]',
      );
      const rect = frame?.getBoundingClientRect();
      if (
        rect &&
        rect.width > 0 &&
        rect.height > 0 &&
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      ) {
        setMenu(
          selectionMenu(
            selectedNodes,
            menuPointAnchor(event.clientX, event.clientY),
            frame ?? canvas.current,
          ),
        );
        return;
      }
    }
    setMenu({
      kind: "pane",
      anchor: menuPointAnchor(event.clientX, event.clientY),
      returnFocus: canvas.current,
      fallbackFocus: canvas.current,
      clientX: event.clientX,
      clientY: event.clientY,
    });
  };
}

export interface CreateSelectionMenuHandlerProps {
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  selectionMenu: (
    selectedNodes: readonly { id: string }[],
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ) => CanvasMenu;
  canvas: RefObject<HTMLDivElement | null>;
}

export function createSelectionMenuHandler({
  setMenu,
  selectionMenu,
  canvas,
}: CreateSelectionMenuHandlerProps): (
  event: ReactMouseEvent<Element, MouseEvent>,
  selectedNodes: CanvasFlowNode[],
) => void {
  return (event, selectedNodes) => {
    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
    if (shouldPreserveNativeContextMenu(nativeEvent)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setMenu(
      selectionMenu(
        selectedNodes,
        menuPointAnchor(event.clientX, event.clientY),
        event.currentTarget instanceof Element ? event.currentTarget : canvas.current,
      ),
    );
  };
}

export function createEdgeMenuHandler(
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>,
  edgeElement: (edgeID: string) => SVGGElement | null,
  canvas: RefObject<HTMLDivElement | null>,
  isEdgeInteractive: (edge: Edge) => boolean,
): (event: ReactMouseEvent<Element, MouseEvent>, edge: Edge) => void {
  return (event, edge) => {
    if (!isEdgeInteractive(edge)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
    if (shouldPreserveNativeContextMenu(nativeEvent)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setMenu({
      kind: "edge",
      anchor: menuPointAnchor(event.clientX, event.clientY),
      returnFocus: edgeElement(edge.id),
      fallbackFocus: canvas.current,
      edgeID: edge.id,
      source: edge.source,
      target: edge.target,
    });
  };
}

export interface CreateNodeMenuHandlerProps {
  nodesRef: RefObject<CanvasFlowNode[]>;
  replaceNodes: (update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  nodeElement: (nodeID: string) => HTMLElement | null;
  canvas: RefObject<HTMLDivElement | null>;
  selectionMenu: CreateSelectionMenuHandlerProps["selectionMenu"];
}

function groupMembershipState(nodeIDs: readonly string[]): {
  fullGroupID: string | null;
  hasGroupedMember: boolean;
} {
  const storeState = canvasStore.getState();
  return {
    fullGroupID: selectionMatchesFullGroup(
      nodeIDs,
      storeState.records,
      storeState.activeLayoutOverlays,
    ),
    hasGroupedMember: hasGroupedNode(nodeIDs, storeState.records, storeState.activeLayoutOverlays),
  };
}

export function createNodeMenuHandler({
  nodesRef,
  replaceNodes,
  setMenu,
  nodeElement,
  canvas,
  selectionMenu,
}: CreateNodeMenuHandlerProps): (
  event: ReactMouseEvent<Element, MouseEvent>,
  node: CanvasFlowNode,
) => void {
  return (event, node) => {
    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
    if (shouldPreserveNativeContextMenu(nativeEvent)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const selectedNodes = nodesRef.current.filter((value) => value.selected);
    if (node.selected && selectedNodes.length >= 2) {
      setMenu(
        selectionMenu(
          selectedNodes,
          menuPointAnchor(event.clientX, event.clientY),
          nodeElement(node.id) ?? canvas.current,
        ),
      );
      return;
    }
    if (!nodesRef.current.find((value) => value.id === node.id)?.selected) {
      replaceNodes((current) =>
        current.map((value) => ({
          ...value,
          selected: value.id === node.id,
        })),
      );
    }
    setMenu({
      kind: "node",
      anchor: menuPointAnchor(event.clientX, event.clientY),
      returnFocus: nodeElement(node.id),
      fallbackFocus: canvas.current,
      nodeID: node.id,
      selectedIDs: [node.id],
      taskLocked: Boolean(node.data.taskLocked),
      ...groupMembershipState([node.id]),
    });
  };
}

export interface CreateGroupMenuHandlerProps {
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  groupMenu: (
    groupID: string,
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ) => CanvasMenu | null;
  canvas: RefObject<HTMLDivElement | null>;
}

export function createGroupMenuHandler({
  setMenu,
  groupMenu,
  canvas,
}: CreateGroupMenuHandlerProps): (
  event: ReactMouseEvent<Element>,
  projection: CanvasGroupProjection,
  returnFocus?: Element | null,
) => void {
  return (event, projection, returnFocus) => {
    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
    if (shouldPreserveNativeContextMenu(nativeEvent)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const next = groupMenu(
      projection.group.id,
      menuPointAnchor(event.clientX, event.clientY),
      returnFocus ??
        (event.currentTarget instanceof Element ? event.currentTarget : canvas.current),
    );
    if (next) setMenu(next);
  };
}

interface CreateCanvasKeyboardMenuOptions {
  canvas: RefObject<HTMLDivElement | null>;
  edges: Edge[];
  taskViewRef: RefObject<ProjectTaskView>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  isEdgeInteractive: (edge: Edge) => boolean;
  getTextBody: (nodeID: string) => string | undefined;
}

export function createCanvasKeyboardMenu({
  canvas,
  edges,
  taskViewRef,
  nodesRef,
  setMenu,
  isEdgeInteractive,
  getTextBody,
}: CreateCanvasKeyboardMenuOptions): {
  openContextMenuFromKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean;
  nodeElement: (nodeID: string) => HTMLElement | null;
  edgeElement: (edgeID: string) => SVGGElement | null;
  selectionMenu: (
    selectedNodes: readonly { id: string }[],
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ) => CanvasMenu;
  groupMenu: (
    groupID: string,
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ) => CanvasMenu | null;
} {
  const nodeElement = (nodeID: string): HTMLElement | null =>
    canvas.current?.querySelector<HTMLElement>(
      `.react-flow__node[data-id="${CSS.escape(nodeID)}"]`,
    ) ?? null;

  const edgeElement = (edgeID: string): SVGGElement | null =>
    canvas.current?.querySelector<SVGGElement>(
      `.react-flow__edge[data-id="${CSS.escape(edgeID)}"]`,
    ) ?? null;

  const elementAnchor = (selector: string): MenuAnchor => {
    const bounds = canvas.current?.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
    if (bounds) return menuRectAnchor(bounds);
    const point = visibleCanvasCenter(canvas.current);
    return menuPointAnchor(point.x, point.y);
  };

  const selectionMenuAnchor = (targets: SelectionMenuTargets): MenuAnchor => {
    const container = canvas.current;
    const selectionBounds = container
      ?.querySelector<HTMLElement>(".canvas-multi-selection-rect")
      ?.getBoundingClientRect();
    if (selectionBounds?.width && selectionBounds.height) {
      return menuRectAnchor(selectionBounds);
    }
    const bounds = [
      ...targets.nodeIDs.map((nodeID) =>
        container?.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(nodeID)}"]`),
      ),
      ...targets.edges.map((edge) =>
        container?.querySelector<HTMLElement>(
          `.react-flow__edge[data-id="${CSS.escape(edge.id)}"]`,
        ),
      ),
    ]
      .filter((element): element is HTMLElement => Boolean(element))
      .map((element) => element.getBoundingClientRect())
      .filter((rect) => rect.width > 0 || rect.height > 0);
    if (!bounds.length) {
      const point = visibleCanvasCenter(container);
      return menuPointAnchor(point.x, point.y);
    }
    const left = Math.min(...bounds.map((rect) => rect.left));
    const top = Math.min(...bounds.map((rect) => rect.top));
    const right = Math.max(...bounds.map((rect) => rect.right));
    const bottom = Math.max(...bounds.map((rect) => rect.bottom));
    return menuRectAnchor(new DOMRect(left, top, right - left, bottom - top));
  };

  const selectionMenu = (
    selectedNodes: readonly { id: string }[],
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ): CanvasMenu => {
    const targets = collectSelectionMenuTargets(selectedNodes, edges, isEdgeInteractive);
    const selectedIDSet = new Set(targets.nodeIDs);
    const selectedFlowNodes = nodesRef.current.filter((node) => selectedIDSet.has(node.id));
    return {
      kind: "selection",
      anchor,
      returnFocus,
      fallbackFocus: canvas.current,
      nodeIDs: targets.nodeIDs,
      edges: targets.edges,
      taskLocked: hasTaskLockedNode(targets.nodeIDs, taskViewRef.current.lockedNodeIDs),
      canExport: selectionHasExportableNode(targets.nodeIDs, nodesRef.current, getTextBody),
      canSaveDesignSheet: collectDesignSheetItemsFromNodes(selectedFlowNodes).length > 0,
      ...groupMembershipState(targets.nodeIDs),
    };
  };

  const groupMenu = (
    groupID: string,
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ): CanvasMenu | null => {
    const storeState = canvasStore.getState();
    const group = storeState.groups.find((entry) => entry.id === groupID);
    if (!group) return null;
    const memberIDs = memberIDsForGroup(
      groupID,
      storeState.records,
      storeState.activeLayoutOverlays,
    );
    if (memberIDs.length === 0) return null;
    return {
      kind: "group",
      anchor,
      returnFocus,
      fallbackFocus: canvas.current,
      groupID,
      groupColor: resolveCanvasGroupColor(group.color),
      memberIDs,
      taskLocked: hasTaskLockedNode(memberIDs, taskViewRef.current.lockedNodeIDs),
      canExport: selectionHasExportableNode(memberIDs, nodesRef.current, getTextBody),
    };
  };

  const openContextMenuFromKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>): boolean => {
    const requested = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (!requested) return false;
    const focusTarget = event.target instanceof Element ? event.target : null;
    const groupTarget =
      focusTarget instanceof HTMLElement
        ? focusTarget.closest<HTMLElement>(
            ".canvas-group[data-group-id],.canvas-group-header-host[data-group-id]",
          )
        : null;
    const onGroupBody =
      focusTarget !== null &&
      groupTarget !== null &&
      (focusTarget === groupTarget || focusTarget.classList.contains("canvas-group-title"));
    const onCanvasBody =
      focusTarget === event.currentTarget ||
      focusTarget?.classList.contains("react-flow__pane") ||
      focusTarget?.classList.contains("canvas-multi-selection-rect") ||
      focusTarget?.classList.contains("canvas-multi-selection-hit");
    if (!onCanvasBody && !onGroupBody && shouldPreserveNativeContextMenuForKeyboard(event.target)) {
      return false;
    }

    if (onGroupBody && groupTarget?.dataset.groupId) {
      const groupID = groupTarget.dataset.groupId;
      const anchor = elementAnchor(`[data-testid="canvas-group-${CSS.escape(groupID)}"]`);
      const next = groupMenu(groupID, anchor, focusTarget);
      if (!next) return false;
      event.preventDefault();
      event.stopPropagation();
      setMenu(next);
      return true;
    }

    const nodeTarget =
      focusTarget instanceof HTMLElement
        ? focusTarget.closest<HTMLElement>(".react-flow__node[data-id]")
        : null;
    const mainCardTarget = nodeTarget?.querySelector("[data-canvas-main-card]") ?? null;
    if (
      focusTarget &&
      nodeTarget &&
      (focusTarget === nodeTarget || focusTarget === mainCardTarget)
    ) {
      const nodeID = nodeTarget.dataset.id;
      const node = nodeID
        ? nodesRef.current.find((candidate) => candidate.id === nodeID)
        : undefined;
      if (!nodeID || !node) return false;
      event.preventDefault();
      event.stopPropagation();
      const selectedNodes = nodesRef.current.filter((candidate) => candidate.selected);
      if (node.selected && selectedNodes.length >= 2) {
        setMenu(
          selectionMenu(
            selectedNodes,
            menuRectAnchor(nodeTarget.getBoundingClientRect()),
            focusTarget,
          ),
        );
        return true;
      }
      setMenu({
        kind: "node",
        anchor: menuRectAnchor(nodeTarget.getBoundingClientRect()),
        returnFocus: focusTarget,
        fallbackFocus: canvas.current,
        nodeID,
        selectedIDs: [nodeID],
        taskLocked: Boolean(node.data.taskLocked),
        ...groupMembershipState([nodeID]),
      });
      return true;
    }

    const edgeTarget = focusTarget?.closest<SVGGElement>(".react-flow__edge[data-id]") ?? null;
    if (focusTarget && edgeTarget === focusTarget) {
      const edgeID = edgeTarget.dataset.id;
      const edge = edgeID ? edges.find((candidate) => candidate.id === edgeID) : undefined;
      if (!edgeID || !edge || !isEdgeInteractive(edge)) return false;
      event.preventDefault();
      event.stopPropagation();
      setMenu({
        kind: "edge",
        anchor: menuRectAnchor(edgeTarget.getBoundingClientRect()),
        returnFocus: edgeTarget,
        fallbackFocus: canvas.current,
        edgeID,
        source: edge.source,
        target: edge.target,
      });
      return true;
    }

    if (!onCanvasBody) return false;
    event.preventDefault();
    event.stopPropagation();
    const returnFocus = focusTarget ?? canvas.current;
    const selectedNodes = nodesRef.current.filter((node) => node.selected);
    const targets = collectSelectionMenuTargets(selectedNodes, edges, isEdgeInteractive);
    if (targets.nodeIDs.length + targets.edges.length > 1) {
      setMenu(selectionMenu(selectedNodes, selectionMenuAnchor(targets), returnFocus));
      return true;
    }
    if (selectedNodes.length) {
      const node = selectedNodes[0]!;
      const selectedIDs = selectedNodes.map((value) => value.id);
      setMenu({
        kind: "node",
        anchor: elementAnchor(`.react-flow__node[data-id="${CSS.escape(node.id)}"]`),
        returnFocus,
        fallbackFocus: canvas.current,
        nodeID: node.id,
        selectedIDs,
        taskLocked: Boolean(node.data.taskLocked),
        ...groupMembershipState(selectedIDs),
      });
      return true;
    }
    const activeGroupID = canvasStore.getState().selectedGroupID;
    if (activeGroupID) {
      const next = groupMenu(
        activeGroupID,
        elementAnchor(`[data-testid="canvas-group-${CSS.escape(activeGroupID)}"]`),
        returnFocus,
      );
      if (next) {
        setMenu(next);
        return true;
      }
    }
    const selectedEdge = filterInteractiveSelectedEdges(edges, isEdgeInteractive)[0];
    if (selectedEdge) {
      setMenu({
        kind: "edge",
        anchor: elementAnchor(`.react-flow__edge[data-id="${CSS.escape(selectedEdge.id)}"]`),
        returnFocus,
        fallbackFocus: canvas.current,
        edgeID: selectedEdge.id,
        source: selectedEdge.source,
        target: selectedEdge.target,
      });
      return true;
    }
    const point = visibleCanvasCenter(canvas.current);
    setMenu({
      kind: "pane",
      anchor: menuPointAnchor(point.x, point.y),
      returnFocus,
      fallbackFocus: canvas.current,
      clientX: point.x,
      clientY: point.y,
    });
    return true;
  };

  return { openContextMenuFromKeyboard, nodeElement, edgeElement, selectionMenu, groupMenu };
}

export interface CanvasContextMenuProps {
  menu: CanvasMenu;
  record?: CanvasNode;
  hasClipboardSnapshot?: boolean;
  onClose: () => void;
  onAdd: (kind: NodeKind) => void;
  onImportLocal: () => void;
  onFitView: () => void;
  onPreview: (nodeID: string) => void;
  onCrop: (nodeID: string) => void;
  onAnnotate: (nodeID: string) => void;
  onMetadata: (nodeID: string) => void;
  onReplace: (nodeID: string) => void;
  onExport: (nodeID: string) => void;
  exportBusy?: boolean;
  onSaveLibrary: (nodeID: string) => void;
  onSavePrompt: (nodeID: string) => void;
  onEditText: (nodeID: string) => void;
  onRename: (nodeID: string) => void;
  onCopyNodes: (nodeIDs: string[]) => void;
  onPasteAtPoint: (screenPoint: { x: number; y: number }) => void;
  onDeleteNodes: (nodeIDs: string[]) => void;
  onDeleteSelection: (nodeIDs: string[], edges: SelectionMenuEdge[]) => void;
  onExportSelection: (nodeIDs: string[]) => void;
  onSaveDesignSheetSelection?: (nodeIDs: string[]) => void;
  onDisconnect: (source: string, target: string) => void;
  onGroupNodes?: (nodeIDs: string[]) => void;
  onRemoveFromGroup?: (nodeIDs: string[]) => void;
  onUngroup?: (groupID: string) => void;
  onRenameGroup?: (groupID: string) => void;
  onUpdateGroupColor?: (groupID: string, color: CanvasGroupColorKey) => void;
}

export function CanvasContextMenu(props: CanvasContextMenuProps): ReactElement | null {
  const { menu, record, hasClipboardSnapshot = false, onClose, onAdd, onImportLocal } = props;
  const { onFitView, onPreview, onCrop, onAnnotate, onMetadata, onReplace, onExport } = props;
  const { exportBusy = false, onSaveLibrary, onSavePrompt, onEditText, onRename } = props;
  const { onCopyNodes, onPasteAtPoint, onDeleteNodes, onDeleteSelection } = props;
  const { onExportSelection, onSaveDesignSheetSelection, onDisconnect } = props;
  const { onGroupNodes, onRemoveFromGroup, onUngroup, onRenameGroup, onUpdateGroupColor } = props;
  const { messages } = useLocale();
  const focusReturn = useMenuFocusReturn({
    menuKey: menu,
    returnFocus: menu.returnFocus,
    fallbackFocus: menu.fallbackFocus,
  });

  const runAction = (handoffFocus: boolean, action: () => void) => {
    if (handoffFocus) focusReturn.handoff();
    action();
  };

  const closeProps = {
    open: true,
    onOpenChange: (open: boolean) => {
      if (!open) onClose();
    },
  };
  if (menu.kind === "edge") {
    return renderCanvasEdgeMenu({ closeProps, menu, focusReturn, runAction, onDisconnect });
  }

  if (menu.kind === "group") {
    return (
      <CanvasMenuSurface
        {...closeProps}
        menu={menu}
        testID="group-context-menu"
        finalFocus={focusReturn.finalFocus}
      >
        {renderGroupContextMenuItems({
          groupID: menu.groupID,
          groupColor: menu.groupColor,
          memberIDs: menu.memberIDs,
          taskLocked: menu.taskLocked,
          canExport: menu.canExport,
          runAction,
          onClose,
          onRenameGroup,
          onUpdateGroupColor,
          onCopyNodes,
          onExportSelection,
          onUngroup,
          onDeleteNodes,
        })}
      </CanvasMenuSurface>
    );
  }

  if (menu.kind === "pane") {
    return renderPaneMenu({
      closeProps,
      menu,
      hasClipboardSnapshot,
      focusReturn,
      runAction,
      onAdd,
      onPasteAtPoint,
      onImportLocal,
      onFitView,
    });
  }

  if (menu.kind === "selection") {
    const targets: SelectionMenuTargets = {
      nodeIDs: menu.nodeIDs,
      edges: menu.edges,
    };
    return (
      <CanvasMenuSurface
        {...closeProps}
        menu={menu}
        testID="selection-context-menu"
        finalFocus={focusReturn.finalFocus}
      >
        <MenuItem
          testID="selection-context-copy"
          icon={<Copy size={15} />}
          disabled={menu.nodeIDs.length === 0}
          onClick={() => runAction(false, () => onCopyNodes(menu.nodeIDs))}
        >
          {messages.canvasMenuCopy()}
        </MenuItem>
        <MenuItem
          testID="selection-context-export"
          icon={<Download size={15} />}
          disabled={!menu.canExport}
          onClick={() => runAction(true, () => onExportSelection(menu.nodeIDs))}
        >
          {messages.canvasMenuExportSelection()}
        </MenuItem>
        {onSaveDesignSheetSelection ? (
          <MenuItem
            testID="selection-context-save-design-sheet"
            icon={<Layers3 size={15} />}
            disabled={!menu.canSaveDesignSheet}
            onClick={() => runAction(true, () => onSaveDesignSheetSelection(menu.nodeIDs))}
          >
            {messages.canvasMenuSaveAsDesignSheet()}
          </MenuItem>
        ) : null}
        {renderGroupMembershipMenuItem({
          ungroupTestID: "selection-context-ungroup",
          groupTestID: "selection-context-group",
          removeTestID: "selection-context-remove-from-group",
          fullGroupID: menu.fullGroupID,
          hasGroupedMember: menu.hasGroupedMember,
          nodeIDs: menu.nodeIDs,
          runAction,
          onUngroup,
          onGroupNodes,
          onRemoveFromGroup,
        })}
        <MenuSeparator />
        <MenuItem
          testID="selection-context-delete"
          icon={<Trash2 size={15} />}
          danger
          disabled={menu.taskLocked}
          onClick={() => runAction(false, () => onDeleteSelection(menu.nodeIDs, menu.edges))}
        >
          {selectionMenuDeleteLabel(targets)}
        </MenuItem>
      </CanvasMenuSurface>
    );
  }

  if (!record) return null;
  const { node } = record;
  const taskLocked = menu.taskLocked;
  const deleting = menu.selectedIDs.length > 1;
  const MediaIcon = nodeKinds.find(({ kind }) => kind === node.type)?.Icon ?? nodeKinds[1].Icon;
  const nodeItems = renderNodeMenuItems({
    node,
    selectedIDs: menu.selectedIDs,
    runAction,
    onEditText,
    onSaveLibrary,
    MediaIcon,
    onPreview,
    onCrop,
    onAnnotate,
    onMetadata,
    taskLocked,
    onReplace,
    onSavePrompt,
    onExport,
    exportBusy,
    onCopyNodes,
    onRename,
  });
  return (
    <CanvasMenuSurface
      {...closeProps}
      menu={menu}
      testID="node-context-menu"
      finalFocus={focusReturn.finalFocus}
    >
      {nodeItems}
      {renderGroupMembershipMenuItem({
        ungroupTestID: "node-context-ungroup",
        groupTestID: "node-context-group",
        removeTestID: "node-context-remove-from-group",
        fullGroupID: menu.fullGroupID,
        hasGroupedMember: menu.hasGroupedMember,
        nodeIDs: menu.selectedIDs,
        runAction,
        onUngroup,
        onGroupNodes,
        onRemoveFromGroup,
      })}
      <MenuSeparator />
      <MenuItem
        testID="node-context-delete"
        icon={<Trash2 size={15} />}
        danger
        disabled={taskLocked}
        onClick={() => runAction(false, () => onDeleteNodes(menu.selectedIDs))}
      >
        {deleting
          ? messages.canvasMenuDeleteNodes(menu.selectedIDs.length)
          : messages.canvasMenuDeleteNode()}
      </MenuItem>
    </CanvasMenuSurface>
  );
}

interface CanvasMenuSurfaceProps {
  menu: CanvasMenu;
  testID: string;
  finalFocus: () => boolean | HTMLElement;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

function CanvasMenuSurface({
  menu,
  testID,
  finalFocus,
  open,
  onOpenChange,
  children,
}: CanvasMenuSurfaceProps): ReactElement {
  const { messages } = useLocale();
  return (
    <ContextMenu
      open={open}
      onOpenChange={onOpenChange}
      anchor={menu.anchor}
      side="bottom"
      align="start"
      sideOffset={menu.kind === "pane" ? 0 : 8}
      finalFocus={finalFocus}
      className="min-w-[188px]"
      testID={testID}
      ariaLabel={messages.canvasMenuAriaLabel()}
    >
      {children}
    </ContextMenu>
  );
}

function copyNodeMenuItem(
  selectedIDs: string[],
  runAction: (handoffFocus: boolean, action: () => void) => void,
  onCopyNodes: (nodeIDs: string[]) => void,
): ReactElement {
  return (
    <MenuItem
      testID="node-context-copy"
      icon={<Copy size={15} />}
      onClick={() => runAction(false, () => onCopyNodes(selectedIDs))}
    >
      {activeMessages().canvasMenuCopy()}
    </MenuItem>
  );
}

function renameMenuItem(
  nodeID: string,
  runAction: (handoffFocus: boolean, action: () => void) => void,
  onRename: (nodeID: string) => void,
): ReactElement {
  return (
    <MenuItem
      testID="node-context-rename"
      icon={<Pencil size={15} />}
      onClick={() => runAction(true, () => onRename(nodeID))}
    >
      {activeMessages().sharedActionRename()}
    </MenuItem>
  );
}

type RenderNodeMenuItemsOptions = Pick<
  CanvasContextMenuProps,
  | "onEditText"
  | "onSaveLibrary"
  | "onPreview"
  | "onCrop"
  | "onAnnotate"
  | "onMetadata"
  | "onReplace"
  | "onCopyNodes"
  | "onRename"
  | "onSavePrompt"
  | "onExport"
> & {
  node: CanvasNode["node"];
  selectedIDs: string[];
  runAction: (handoffFocus: boolean, action: () => void) => void;
  MediaIcon: IconComponent;
  taskLocked: boolean;
  exportBusy: boolean;
};

function renderNodeMenuItems({
  node,
  selectedIDs,
  runAction,
  onEditText,
  onSaveLibrary,
  MediaIcon,
  onPreview,
  onCrop,
  onAnnotate,
  onMetadata,
  taskLocked,
  onReplace,
  onCopyNodes,
  onRename,
  onSavePrompt,
  onExport,
  exportBusy,
}: RenderNodeMenuItemsOptions): ReactNode {
  const messages = activeMessages();
  if (node.type === "text") {
    return (
      <>
        <MenuItem
          testID="node-context-edit"
          icon={<Pencil size={15} />}
          onClick={() => runAction(true, () => onEditText(node.id))}
        >
          {messages.canvasMenuEditText()}
        </MenuItem>
        {copyNodeMenuItem(selectedIDs, runAction, onCopyNodes)}
        {renameMenuItem(node.id, runAction, onRename)}
        <MenuSeparator />
        <MenuItem
          testID="node-context-save-library"
          icon={<Library size={15} />}
          onClick={() => runAction(true, () => onSaveLibrary(node.id))}
        >
          {messages.canvasMenuSaveToLibrary()}
        </MenuItem>
      </>
    );
  }
  if (node.media) {
    const canEditImage = canEditDerivedImageSource({
      kind: node.type,
      nodeID: node.id,
      assetID: node.current_asset_id,
      mediaURL: node.media.media_url,
    });
    const hasMetadata = Boolean(node.media.has_metadata);
    const hasSourceInfo = !hasMetadata && Boolean(node.media.has_derivation);
    return (
      <>
        <MenuItem
          testID="node-context-preview"
          icon={<MediaIcon size={15} />}
          onClick={() => runAction(true, () => onPreview(node.id))}
        >
          {messages.canvasMenuPreview()}
        </MenuItem>
        {canEditImage ? (
          <>
            <MenuItem
              testID="node-context-crop"
              icon={<Crop size={15} />}
              onClick={() => runAction(true, () => onCrop(node.id))}
            >
              {messages.canvasMenuCrop()}
            </MenuItem>
            <MenuItem
              testID="node-context-annotate"
              icon={<PencilLine size={15} />}
              onClick={() => runAction(true, () => onAnnotate(node.id))}
            >
              {messages.canvasMenuAnnotate()}
            </MenuItem>
          </>
        ) : null}
        {hasMetadata || hasSourceInfo ? (
          <MenuItem
            testID="node-context-metadata"
            icon={<Info size={15} />}
            onClick={() => runAction(true, () => onMetadata(node.id))}
          >
            {hasMetadata ? messages.canvasMenuGenerationInfo() : messages.viewerSourceInfoLabel()}
          </MenuItem>
        ) : null}
        <MenuSeparator />
        {copyNodeMenuItem(selectedIDs, runAction, onCopyNodes)}
        {renameMenuItem(node.id, runAction, onRename)}
        <MenuItem
          testID="node-context-replace"
          icon={<Upload size={15} />}
          disabled={taskLocked}
          onClick={() => runAction(true, () => onReplace(node.id))}
        >
          {messages.canvasMenuReplaceLocalMedia()}
        </MenuItem>
        <MenuSeparator />
        {hasMetadata ? (
          <MenuItem
            testID="node-context-save-prompt"
            icon={<FileText size={15} />}
            onClick={() => runAction(true, () => onSavePrompt(node.id))}
          >
            {messages.canvasMenuSavePrompt()}
          </MenuItem>
        ) : null}
        <MenuItem
          testID="node-context-save-library"
          icon={<Library size={15} />}
          onClick={() => runAction(true, () => onSaveLibrary(node.id))}
        >
          {messages.canvasMenuSaveToLibrary()}
        </MenuItem>
        <MenuItem
          testID="node-context-export"
          icon={<Download size={15} />}
          disabled={exportBusy}
          onClick={() => runAction(true, () => onExport(node.id))}
        >
          {exportBusy ? messages.canvasMenuExporting() : messages.canvasMenuExport()}
        </MenuItem>
      </>
    );
  }
  return (
    <>
      <MenuItem
        testID="node-context-import"
        icon={<Upload size={15} />}
        disabled={taskLocked}
        onClick={() => runAction(true, () => onReplace(node.id))}
      >
        {messages.canvasImportLocalMedia()}
      </MenuItem>
      {copyNodeMenuItem(selectedIDs, runAction, onCopyNodes)}
      {renameMenuItem(node.id, runAction, onRename)}
    </>
  );
}

type CanvasSubmenuBase = {
  closeProps: { open: boolean; onOpenChange: (open: boolean) => void };
  focusReturn: MenuFocusReturn;
  runAction: (handoffFocus: boolean, action: () => void) => void;
};

type RenderPaneMenuProps = CanvasSubmenuBase &
  Pick<CanvasContextMenuProps, "onAdd" | "onPasteAtPoint" | "onImportLocal" | "onFitView"> & {
    menu: Extract<CanvasMenu, { kind: "pane" }>;
    hasClipboardSnapshot: boolean;
  };

function renderPaneMenu({
  closeProps,
  menu,
  hasClipboardSnapshot,
  focusReturn,
  runAction,
  onAdd,
  onPasteAtPoint,
  onImportLocal,
  onFitView,
}: RenderPaneMenuProps) {
  const messages = activeMessages();
  return (
    <CanvasMenuSurface
      {...closeProps}
      menu={menu}
      testID="canvas-context-menu"
      finalFocus={focusReturn.finalFocus}
    >
      <span className="ui-menu-section" role="presentation">
        {messages.canvasAddNode()}
      </span>
      {nodeKinds.map(({ kind, label, Icon }) => (
        <MenuItem
          key={kind}
          testID={`context-add-${kind}`}
          icon={<Icon size={15} />}
          onClick={() => runAction(false, () => onAdd(kind))}
        >
          {label}
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem
        testID="context-paste"
        icon={<ClipboardPaste size={15} />}
        disabled={!hasClipboardSnapshot}
        onClick={() => runAction(false, () => onPasteAtPoint({ x: menu.clientX, y: menu.clientY }))}
      >
        {messages.canvasMenuPaste()}
      </MenuItem>
      <MenuItem
        testID="context-import-media"
        icon={<Upload size={15} />}
        onClick={() => runAction(true, onImportLocal)}
      >
        {messages.canvasImportLocalMedia()}
      </MenuItem>
      <MenuItem
        testID="context-fit-view"
        icon={<Scan size={15} />}
        onClick={() => runAction(false, onFitView)}
      >
        {messages.canvasFitView()}
      </MenuItem>
    </CanvasMenuSurface>
  );
}

type RenderCanvasEdgeMenuProps = CanvasSubmenuBase &
  Pick<CanvasContextMenuProps, "onDisconnect"> & {
    menu: Extract<CanvasMenu, { kind: "edge" }>;
  };

function renderCanvasEdgeMenu({
  closeProps,
  menu,
  focusReturn,
  runAction,
  onDisconnect,
}: RenderCanvasEdgeMenuProps) {
  const messages = activeMessages();
  return (
    <CanvasMenuSurface
      {...closeProps}
      menu={menu}
      testID="edge-context-menu"
      finalFocus={focusReturn.finalFocus}
    >
      <MenuItem
        testID="edge-context-disconnect"
        icon={<Unplug size={15} />}
        onClick={() => runAction(false, () => onDisconnect(menu.source, menu.target))}
      >
        {messages.canvasMenuDisconnectLink()}
      </MenuItem>
    </CanvasMenuSurface>
  );
}
