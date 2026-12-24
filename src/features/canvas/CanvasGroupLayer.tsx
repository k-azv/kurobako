import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import { useViewport, ViewportPortal, type Edge } from "@xyflow/react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import type { Position } from "@/api/client";
import { renderHighlightedName } from "@/components/shared/NodeNameControl";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { enterKeyboardFocusModality } from "@/lib/focusModality";
import { shouldPreserveNativeContextMenu } from "@/lib/desktopContextMenu";
import { focusConnectedElement } from "@/lib/focus";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { AggregateWire } from "./AggregateWire";
import {
  CANVAS_GROUP_COLOR_KEYS,
  canvasGroupColorLabel,
  resolveCanvasGroupColor,
  type CanvasGroupColorKey,
} from "./canvasGroupColors";
import { projectCanvasGroups, type CanvasGroupProjection } from "./canvasGroupGeometry";
import { canvasStore, useCanvasStore, type DragSession } from "./canvasStore";
import type { CanvasToolMode } from "./canvasToolMode";
import { CanvasSearchContext } from "./contexts";
import type { FlowInstance } from "./projectAssetPlacement";
import type { GroupNameEditorStoreState } from "./useCanvasGroups";
import type { OpenAggregateWireCreateInput } from "./useWireCreateNode";

const DRAG_THRESHOLD_PX = 5;

interface GroupDragState {
  readonly pointerID: number;
  readonly groupID: string;
  readonly startX: number;
  readonly startY: number;
  readonly zoom: number;
  readonly origins: ReadonlyMap<string, { x: number; y: number }>;
  readonly groupElement: HTMLElement | null;
  readonly captureElement: HTMLElement | null;
  groupZIndex: number | null;
  promoted: Map<string, number> | null;
  moved: boolean;
  cleanupListeners: (() => void) | null;
}

function releasePointerCaptureIfHeld(element: HTMLElement | null, pointerID: number): void {
  if (!element?.releasePointerCapture) return;
  if (element.hasPointerCapture && !element.hasPointerCapture(pointerID)) return;
  element.releasePointerCapture(pointerID);
}

function syncGroupTitleTooltip(element: HTMLButtonElement, name: string): void {
  if (element.scrollWidth > element.clientWidth) {
    element.title = name;
  } else {
    element.removeAttribute("title");
  }
}

export interface CanvasGroupLayerProps {
  readonly toolMode: CanvasToolMode;
  readonly flow: RefObject<FlowInstance | null>;
  readonly edges: Edge[];
  readonly editorStore: StoreApi<GroupNameEditorStoreState>;
  readonly dragSessions: RefObject<Map<string, DragSession>>;
  readonly setDragging: Dispatch<SetStateAction<boolean>>;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  readonly setConfigurationAnchorPending: Dispatch<SetStateAction<boolean>>;
  readonly scheduleAnchor: () => void;
  readonly promoteGroupForDrag: (
    groupID: string,
    memberIDs: readonly string[],
  ) => { groupZIndex: number; promotedNodes: Map<string, number> };
  readonly finishGroupDrag: (
    groupID: string,
    groupZIndex: number,
    positions: Position[],
  ) => Promise<void>;
  readonly abortGroupDrag: (groupID: string, memberIDs: readonly string[]) => void;
  readonly beginRenameGroup: (groupID: string, returnFocus: HTMLElement | null) => void;
  readonly closeRenameGroup: (restoreFocus: boolean) => void;
  readonly saveRenameGroup: (
    groupID: string,
    name: string,
    restoreFocus: boolean,
  ) => Promise<boolean>;
  readonly updateGroupColor: (groupID: string, color: CanvasGroupColorKey) => Promise<boolean>;
  readonly onGroupContextMenu: (
    event: ReactMouseEvent<Element>,
    projection: CanvasGroupProjection,
    returnFocus?: Element | null,
  ) => void;
  readonly aggregateDragRef: RefObject<boolean>;
  readonly aggregateCommit: (sourceIDs: string[], targetID: string) => Promise<void>;
  readonly onOpenWireCreate: (input: OpenAggregateWireCreateInput) => boolean;
}

export const CanvasGroupLayer = memo(function CanvasGroupLayer(
  props: CanvasGroupLayerProps,
): ReactElement | null {
  const { messages } = useLocale();
  const groups = useCanvasStore((state) => state.groups);
  const records = useCanvasStore((state) => state.records);
  const nodes = useCanvasStore((state) => state.nodes);
  const activeLayoutOverlays = useCanvasStore((state) => state.activeLayoutOverlays);
  const activeGroupZOverrides = useCanvasStore((state) => state.activeGroupZOverrides);
  const selectedGroupID = useCanvasStore((state) => state.selectedGroupID);
  const dropTargetGroupID = useCanvasStore((state) => state.dropTargetGroupID);
  const searchStore = useContext(CanvasSearchContext).store;
  const searchActive = useStore(
    searchStore,
    (state) => state.open && state.normalizedQuery.length > 0,
  );
  const rangesByGroupID = useStore(searchStore, (state) => state.rangesByGroupID);
  const activeSearchTarget = useStore(searchStore, (state) => state.activeTarget);
  const activeEditor = useStore(props.editorStore, (state) => state.editor);
  const viewport = useViewport();
  const [draggingGroupID, setDraggingGroupID] = useState<string | null>(null);
  const dragRef = useRef<GroupDragState | null>(null);
  const groupElementsRef = useRef(new Map<string, HTMLDivElement>());
  const latestRef = useRef(props);
  latestRef.current = props;

  const projections = useMemo(
    () =>
      projectCanvasGroups({
        groups,
        records,
        nodes,
        overlays: activeLayoutOverlays,
        groupZOverrides: activeGroupZOverrides,
        flow: props.flow.current,
      }),
    [activeGroupZOverrides, activeLayoutOverlays, groups, nodes, props.flow, records],
  );

  const releaseGroupDragSession = useCallback((state: GroupDragState): void => {
    const sessionKey = `group:${state.groupID}`;
    latestRef.current.dragSessions.current.delete(sessionKey);
    latestRef.current.abortGroupDrag(state.groupID, Array.from(state.origins.keys()));
    if (latestRef.current.dragSessions.current.size === 0) {
      latestRef.current.setDragging(false);
      latestRef.current.setConfigurationAnchorPending(false);
      latestRef.current.scheduleAnchor();
    }
  }, []);

  const abortActiveDrag = useCallback((): void => {
    const state = dragRef.current;
    if (!state) return;
    dragRef.current = null;
    state.cleanupListeners?.();
    setDraggingGroupID(null);
    releasePointerCaptureIfHeld(state.captureElement, state.pointerID);
    if (!state.moved) return;
    releaseGroupDragSession(state);
  }, [releaseGroupDragSession]);

  useEffect(() => {
    if (props.toolMode !== "select") {
      abortActiveDrag();
    }
  }, [abortActiveDrag, props.toolMode]);

  useEffect(() => {
    const state = dragRef.current;
    if (!state) return;
    if (!projections.some((projection) => projection.group.id === state.groupID)) {
      abortActiveDrag();
    }
  }, [abortActiveDrag, projections]);

  useEffect(() => abortActiveDrag, [abortActiveDrag]);

  const applyDragDelta = (state: GroupDragState, clientX: number, clientY: number) => {
    const dx = (clientX - state.startX) / state.zoom;
    const dy = (clientY - state.startY) / state.zoom;
    const updates: Record<string, { x: number; y: number; zIndex?: number }> = {};
    for (const [nodeID, origin] of state.origins) {
      const zIndex = state.promoted?.get(nodeID);
      updates[nodeID] = {
        x: origin.x + dx,
        y: origin.y + dy,
        ...(zIndex !== undefined ? { zIndex } : {}),
      };
    }
    canvasStore.getState().setActiveLayoutOverlays(updates);
  };

  const commitDrag = (state: GroupDragState, clientX: number, clientY: number) => {
    if (state.groupZIndex === null) {
      releaseGroupDragSession(state);
      return;
    }
    const dx = (clientX - state.startX) / state.zoom;
    const dy = (clientY - state.startY) / state.zoom;
    const storeState = canvasStore.getState();
    const recordsByID = new Map(storeState.records.map((record) => [record.node.id, record]));
    const positions: Position[] = [];
    for (const [nodeID, origin] of state.origins) {
      positions.push({
        id: nodeID,
        x: origin.x + dx,
        y: origin.y + dy,
        z_index: state.promoted?.get(nodeID) ?? recordsByID.get(nodeID)?.z_index ?? 0,
      });
    }
    const groupZIndex = state.groupZIndex;
    const sessionKey = `group:${state.groupID}`;
    latestRef.current.dragSessions.current.delete(sessionKey);
    if (latestRef.current.dragSessions.current.size === 0) {
      latestRef.current.setDragging(false);
      latestRef.current.scheduleAnchor();
    }
    void latestRef.current.finishGroupDrag(state.groupID, groupZIndex, positions).catch(() => {});
  };

  const selectGroup = (groupID: string, element: HTMLElement | null) => {
    canvasStore.getState().selectOnlyGroup(groupID);
    latestRef.current.setConfigurationNode(null);
    latestRef.current.setExpandedVersionNodeID(null);
    if (element) focusConnectedElement(element);
  };

  const handleGroupMove = (pointerID: number, clientX: number, clientY: number): boolean => {
    const state = dragRef.current;
    if (!state || state.pointerID !== pointerID) return false;
    if (!state.moved) {
      if (Math.hypot(clientX - state.startX, clientY - state.startY) < DRAG_THRESHOLD_PX) {
        return true;
      }
      state.moved = true;
      const promoted = latestRef.current.promoteGroupForDrag(
        state.groupID,
        Array.from(state.origins.keys()),
      );
      state.groupZIndex = promoted.groupZIndex;
      state.promoted = promoted.promotedNodes;
      latestRef.current.dragSessions.current.set(`group:${state.groupID}`, {
        promoted: promoted.promotedNodes,
      });
      latestRef.current.setConfigurationAnchorPending(true);
      latestRef.current.setDragging(true);
      setDraggingGroupID(state.groupID);
    }
    applyDragDelta(state, clientX, clientY);
    return true;
  };

  const finishGroupPointer = (
    pointerID: number,
    clientX: number,
    clientY: number,
    captureTarget?: HTMLElement | null,
  ): boolean => {
    const state = dragRef.current;
    if (!state || state.pointerID !== pointerID) return false;
    dragRef.current = null;
    state.cleanupListeners?.();
    setDraggingGroupID(null);
    releasePointerCaptureIfHeld(captureTarget ?? state.captureElement, pointerID);
    if (!state.moved) {
      selectGroup(state.groupID, state.groupElement);
      return true;
    }
    commitDrag(state, clientX, clientY);
    return true;
  };

  const startGroupPointer = (
    event: ReactPointerEvent<HTMLElement>,
    projection: CanvasGroupProjection,
    groupElement: HTMLElement | null,
  ) => {
    if (latestRef.current.toolMode !== "select" || event.button !== 0 || dragRef.current) return;
    const target = event.target;
    const isTitleTarget =
      target instanceof Element && target.closest(".canvas-group-title") !== null;
    if (
      target instanceof Element &&
      !isTitleTarget &&
      target.closest("button,input,textarea,select,[contenteditable='true']")
    ) {
      return;
    }
    const origins = new Map<string, { x: number; y: number }>();
    for (const member of projection.memberNodes) {
      origins.set(member.id, { x: member.position.x, y: member.position.y });
    }
    if (origins.size === 0) return;
    const onWindowMove = (nativeEvent: PointerEvent) => {
      handleGroupMove(nativeEvent.pointerId, nativeEvent.clientX, nativeEvent.clientY);
    };
    const onWindowUp = (nativeEvent: PointerEvent) => {
      finishGroupPointer(nativeEvent.pointerId, nativeEvent.clientX, nativeEvent.clientY);
    };
    const onWindowCancel = (nativeEvent: PointerEvent) => {
      if (dragRef.current?.pointerID === nativeEvent.pointerId) {
        abortActiveDrag();
      }
    };
    const onWindowBlur = () => {
      abortActiveDrag();
    };
    const cleanupListeners = () => {
      window.removeEventListener("pointermove", onWindowMove, true);
      window.removeEventListener("pointerup", onWindowUp, true);
      window.removeEventListener("pointercancel", onWindowCancel, true);
      window.removeEventListener("blur", onWindowBlur);
    };
    window.addEventListener("pointermove", onWindowMove, true);
    window.addEventListener("pointerup", onWindowUp, true);
    window.addEventListener("pointercancel", onWindowCancel, true);
    window.addEventListener("blur", onWindowBlur);
    dragRef.current = {
      pointerID: event.pointerId,
      groupID: projection.group.id,
      startX: event.clientX,
      startY: event.clientY,
      zoom: viewport.zoom,
      origins,
      groupElement,
      captureElement: isTitleTarget ? null : event.currentTarget,
      groupZIndex: null,
      promoted: null,
      moved: false,
      cleanupListeners,
    };
    // 标题按钮延后捕获并跳过 preventDefault，保留浏览器原生 click/dblclick 与重命名焦点链路
    if (!isTitleTarget) {
      event.currentTarget.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    }
    event.stopPropagation();
    if (groupElement) {
      canvasStore.getState().selectOnlyGroup(projection.group.id);
      latestRef.current.setConfigurationNode(null);
      latestRef.current.setExpandedVersionNodeID(null);
    }
  };

  const moveGroupPointer = (event: ReactPointerEvent<HTMLElement>) => {
    if (handleGroupMove(event.pointerId, event.clientX, event.clientY)) {
      event.stopPropagation();
    }
  };

  const endGroupPointer = (event: ReactPointerEvent<HTMLElement>) => {
    if (finishGroupPointer(event.pointerId, event.clientX, event.clientY, event.currentTarget)) {
      event.stopPropagation();
    }
  };

  const cancelGroupPointer = (event: ReactPointerEvent<HTMLElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerID !== event.pointerId) return;
    abortActiveDrag();
  };

  const selectedProjection =
    selectedGroupID !== null
      ? (projections.find((projection) => projection.group.id === selectedGroupID) ?? null)
      : null;

  if (projections.length === 0) return null;

  // React Flow 默认启用 elevateNodesOnSelect (+1000)，选中/编辑态标题须覆盖全部节点；
  // 未选中标题按编组叠放序置于未选中节点上方，仅在严格低于全部选中节点时生效以免遮挡选中节点，仍受 .react-flow__viewport 堆叠上下文约束
  let maxNodeZ = 0;
  let maxUnselectedNodeZ = 0;
  let minSelectedNodeZ = Number.POSITIVE_INFINITY;
  for (const node of nodes) {
    const baseZ = node.zIndex ?? 0;
    const effectiveZ = baseZ + (node.selected ? 1000 : 0);
    if (effectiveZ > maxNodeZ) maxNodeZ = effectiveZ;
    if (node.selected) {
      if (effectiveZ < minSelectedNodeZ) minSelectedNodeZ = effectiveZ;
    } else if (baseZ > maxUnselectedNodeZ) {
      maxUnselectedNodeZ = baseZ;
    }
  }
  const elevatedHeaderZIndex = maxNodeZ + 10;

  const items = projections.map((projection, orderIndex) => {
    const { group } = projection;
    const color = resolveCanvasGroupColor(group.color);
    const isSelected = selectedGroupID === group.id;
    const isDropTarget = dropTargetGroupID === group.id;
    const isDragging = draggingGroupID === group.id;
    const isEditing = activeEditor?.groupID === group.id;
    const searchRanges = searchActive ? rangesByGroupID.get(group.id) : undefined;
    let searchMatch: "current" | "match" | undefined;
    if (searchRanges && searchRanges.length > 0) {
      searchMatch =
        activeSearchTarget?.kind === "group" && activeSearchTarget.id === group.id
          ? "current"
          : "match";
    }
    return {
      projection,
      orderIndex,
      color,
      colorLabel: canvasGroupColorLabel(color, messages),
      isSelected,
      isDropTarget,
      isDragging,
      isEditing,
      isHeaderElevated: isSelected || isEditing,
      searchRanges,
      searchMatch,
    };
  });

  return (
    <>
      <ViewportPortal>
        <div
          className="canvas-group-layer"
          data-testid="canvas-group-layer"
          style={{ pointerEvents: "none" }}
        >
          {items.map(
            ({
              projection,
              orderIndex,
              color,
              isSelected,
              isDropTarget,
              isDragging,
              searchMatch,
            }) => {
              const { group, bounds } = projection;
              return (
                <div
                  key={group.id}
                  ref={(element) => {
                    if (element) groupElementsRef.current.set(group.id, element);
                    else groupElementsRef.current.delete(group.id);
                  }}
                  className={cn(
                    "canvas-group",
                    isSelected && "is-selected",
                    isDropTarget && "is-drop-target",
                    isDragging && "is-dragging",
                  )}
                  style={{
                    left: bounds.x,
                    top: bounds.y,
                    width: bounds.width,
                    height: bounds.height,
                    zIndex: orderIndex,
                    pointerEvents: props.toolMode === "select" ? "all" : "none",
                  }}
                  tabIndex={-1}
                  role="group"
                  aria-label={messages.canvasGroupAriaLabel(group.name)}
                  data-testid={`canvas-group-${group.id}`}
                  data-group-id={group.id}
                  data-group-color={color}
                  data-group-search-match={searchMatch}
                  onPointerDown={(event) =>
                    startGroupPointer(event, projection, event.currentTarget)
                  }
                  onPointerMove={moveGroupPointer}
                  onPointerUp={endGroupPointer}
                  onPointerCancel={cancelGroupPointer}
                  onLostPointerCapture={cancelGroupPointer}
                  onClick={(event) => event.stopPropagation()}
                  onContextMenu={(event) => {
                    if (shouldPreserveNativeContextMenu(event.nativeEvent)) {
                      event.stopPropagation();
                      return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    selectGroup(group.id, event.currentTarget);
                    props.onGroupContextMenu(event, projection, event.currentTarget);
                  }}
                />
              );
            },
          )}
        </div>
        {/* 标题胶囊保持独立同级键控，仅切换 zIndex 不重挂载，避免 pointerdown→dblclick 与色标弹层被打断 */}
        {items.map(
          ({
            projection,
            orderIndex,
            color,
            colorLabel,
            isSelected,
            isDragging,
            isEditing,
            isHeaderElevated,
            searchRanges,
            searchMatch,
          }) => {
            const { group, bounds } = projection;
            const candidateHeaderZIndex = maxUnselectedNodeZ + 1 + orderIndex;
            let headerZIndex = -1;
            if (isHeaderElevated) {
              headerZIndex = elevatedHeaderZIndex;
            } else if (candidateHeaderZIndex < minSelectedNodeZ) {
              headerZIndex = candidateHeaderZIndex;
            }
            return (
              <div
                key={group.id}
                className={cn(
                  "canvas-group-header-host",
                  isHeaderElevated && "canvas-group-header-elevated",
                  isSelected && "is-selected",
                  isDragging && "is-dragging",
                )}
                style={{
                  left: bounds.x,
                  top: bounds.y,
                  width: bounds.width,
                  zIndex: headerZIndex,
                  pointerEvents: "none",
                }}
                data-group-id={group.id}
                data-group-color={color}
                data-group-search-match={searchMatch}
              >
                <div
                  className="canvas-group-header nodrag"
                  style={{ pointerEvents: props.toolMode === "select" ? "all" : "none" }}
                  onPointerDown={(event) => {
                    startGroupPointer(
                      event,
                      projection,
                      groupElementsRef.current.get(group.id) ?? null,
                    );
                  }}
                  onPointerMove={moveGroupPointer}
                  onPointerUp={endGroupPointer}
                  onPointerCancel={cancelGroupPointer}
                  onLostPointerCapture={cancelGroupPointer}
                  onClick={(event) => event.stopPropagation()}
                  onContextMenu={(event) => {
                    if (shouldPreserveNativeContextMenu(event.nativeEvent)) {
                      event.stopPropagation();
                      return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    const groupElement = groupElementsRef.current.get(group.id) ?? null;
                    selectGroup(group.id, groupElement);
                    props.onGroupContextMenu(event, projection, groupElement);
                  }}
                >
                  <GroupColorPopover
                    groupID={group.id}
                    color={color}
                    colorLabel={colorLabel}
                    onChangeColor={props.updateGroupColor}
                  />
                  <button
                    type="button"
                    className={cn(
                      "canvas-group-title nodrag border-0 bg-transparent p-0 text-left",
                      isEditing && "hidden",
                    )}
                    hidden={isEditing}
                    data-testid={`canvas-group-title-${group.id}`}
                    aria-label={messages.canvasGroupRenameAriaLabel(group.name)}
                    onMouseEnter={(event) => syncGroupTitleTooltip(event.currentTarget, group.name)}
                    onFocus={(event) => syncGroupTitleTooltip(event.currentTarget, group.name)}
                    onMouseLeave={(event) => event.currentTarget.removeAttribute("title")}
                    onBlur={(event) => event.currentTarget.removeAttribute("title")}
                    onClick={(event) => {
                      event.stopPropagation();
                      selectGroup(group.id, groupElementsRef.current.get(group.id) ?? null);
                    }}
                    onDoubleClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      props.beginRenameGroup(group.id, event.currentTarget);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== "F2") return;
                      event.preventDefault();
                      event.stopPropagation();
                      props.beginRenameGroup(group.id, event.currentTarget);
                    }}
                  >
                    {searchRanges && searchRanges.length > 0
                      ? renderHighlightedName(group.name, searchRanges, searchMatch === "current")
                      : group.name}
                  </button>
                  {isEditing ? (
                    <GroupTitleEditor
                      groupID={group.id}
                      initialValue={group.name}
                      onClose={props.closeRenameGroup}
                      onSave={props.saveRenameGroup}
                    />
                  ) : null}
                </div>
              </div>
            );
          },
        )}
      </ViewportPortal>
      {selectedProjection &&
      selectedProjection.memberNodes.length >= 2 &&
      props.toolMode === "select" ? (
        <AggregateWire
          rect={selectedProjection.bounds}
          members={[...selectedProjection.memberNodes]}
          edges={props.edges}
          toolMode={props.toolMode}
          activeRef={props.aggregateDragRef}
          commit={props.aggregateCommit}
          onOpenWireCreate={props.onOpenWireCreate}
        />
      ) : null}
    </>
  );
});

interface GroupColorPopoverProps {
  readonly groupID: string;
  readonly color: CanvasGroupColorKey;
  readonly colorLabel: string;
  readonly onChangeColor: (groupID: string, color: CanvasGroupColorKey) => Promise<boolean>;
}

function GroupColorPopover({
  groupID,
  color,
  colorLabel,
  onChangeColor,
}: GroupColorPopoverProps): ReactElement {
  const { messages } = useLocale();
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        className="canvas-group-color-trigger nodrag nowheel"
        data-testid={`canvas-group-color-trigger-${groupID}`}
        aria-label={messages.canvasGroupColorAriaLabel(colorLabel)}
        title={colorLabel}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <span className="canvas-group-color-dot" data-swatch-color={color} aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        sideOffset={8}
        className="flex items-center gap-1.5 rounded-pill border border-border-strong bg-glass-popover px-2 py-1.5 shadow-hud-pill"
        data-testid={`canvas-group-color-popover-${groupID}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        {CANVAS_GROUP_COLOR_KEYS.map((optionKey) => {
          const label = canvasGroupColorLabel(optionKey, messages);
          const selected = optionKey === color;
          return (
            <button
              key={optionKey}
              type="button"
              className={cn("canvas-group-color-swatch", selected && "is-selected")}
              data-testid={`canvas-group-color-option-${groupID}-${optionKey}`}
              aria-label={messages.canvasGroupColorOptionAriaLabel(label)}
              aria-pressed={selected}
              title={label}
              onClick={(event) => {
                event.stopPropagation();
                setOpen(false);
                if (!selected) {
                  void onChangeColor(groupID, optionKey);
                }
              }}
            >
              <span
                className="canvas-group-color-dot"
                data-swatch-color={optionKey}
                aria-hidden="true"
              />
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

interface GroupTitleEditorProps {
  readonly groupID: string;
  readonly initialValue: string;
  readonly onClose: (restoreFocus: boolean) => void;
  readonly onSave: (groupID: string, name: string, restoreFocus: boolean) => Promise<boolean>;
}

function GroupTitleEditor({
  groupID,
  initialValue,
  onClose,
  onSave,
}: GroupTitleEditorProps): ReactElement {
  const { messages } = useLocale();
  const [value, setValue] = useState(initialValue);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const closedRef = useRef(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const finish = async (explicitSubmit: boolean) => {
    if (closedRef.current || submittingRef.current) return;
    if (!explicitSubmit && value.trim() === initialValue.trim()) {
      closedRef.current = true;
      onClose(false);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    const saved = await onSave(groupID, value, explicitSubmit);
    if (saved) {
      closedRef.current = true;
    } else {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <input
      ref={inputRef}
      type="text"
      className="group-name-editor nodrag nowheel"
      data-testid={`canvas-group-title-input-${groupID}`}
      aria-label={messages.canvasGroupRenameAriaLabel(initialValue)}
      value={value}
      disabled={submitting}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (event.nativeEvent.isComposing || composingRef.current) return;
          closedRef.current = true;
          onClose(true);
          return;
        }
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.stopPropagation();
        if (
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 ||
          composingRef.current
        ) {
          return;
        }
        enterKeyboardFocusModality();
        void finish(true);
      }}
      onBlur={() => {
        if (closedRef.current || submittingRef.current) return;
        void finish(false);
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    />
  );
}
