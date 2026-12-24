import { Handle, Position, useUpdateNodeInternals, type Node as FlowNode } from "@xyflow/react";
import { useContext, useEffect, useRef, type ReactNode, type RefObject } from "react";
import { useStore } from "zustand";
import type { MediaPreview, NodeVersionPreview, TaskSummary } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import {
  taskBatchFailureSummary,
  taskNodeOverlayState,
  useTaskErrorMessage,
} from "@/lib/taskState";
import { CircleAlert, LoaderCircle } from "@/components/ui/icons";
import { Chip } from "@/components/ui/chip";
import { useCanvasStore } from "@/features/canvas/canvasStore";
import type { CanvasSearchNodeState } from "@/features/canvas/canvasSearch";
import { effectiveCanvasToolMode } from "@/features/canvas/canvasToolMode";
import {
  CanvasSearchContext,
  NodeResizeContext,
  MultiSelectionContext,
  type CanvasSearchStoreState,
} from "@/features/canvas/contexts";
import { resolveNodeDisplaySize } from "@/features/canvas/nodeGeometry";
import { NodeNameControl } from "@/components/shared/NodeNameControl";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { NodeResizeHandles } from "./NodeResizeHandles";

interface CanvasNodeData extends Record<string, unknown> {
  name: string;
  currentAssetID: string;
  media: MediaPreview | null;
  layoutWidth: number;
  layoutHeight: number;
  revision: number;
  versionCount: number;
  selectedVersionID: string;
  versionPreviews?: NodeVersionPreview[];
  taskLocked?: boolean;
  displayTask?: TaskSummary | null;
  latestTask?: TaskSummary | null;
}

export type CanvasFlowNode = FlowNode<CanvasNodeData, NodeKind>;

function selectSearchNodeState(
  state: CanvasSearchStoreState,
  nodeID: string,
): CanvasSearchNodeState {
  if (!state.open || state.normalizedQuery === "" || !state.rangesByNodeID.has(nodeID)) {
    return "none";
  }
  return state.activeTarget?.kind === "node" && state.activeTarget.id === nodeID
    ? "current"
    : "match";
}

export function EmptyMediaNode({
  kind,
  compact = false,
}: {
  kind: "image" | "video" | "audio";
  compact?: boolean;
}): React.JSX.Element {
  const { messages } = useLocale();
  let kindLabel = messages.sharedMediaKindAudio();
  if (kind === "image") kindLabel = messages.sharedMediaKindImage();
  else if (kind === "video") kindLabel = messages.sharedMediaKindVideo();
  return (
    <div
      className={cn(
        "empty-media-node grid w-full place-items-center rounded-sm border border-dashed border-interactive-strong bg-panel/72 text-ink-secondary",
        compact ? "h-full min-h-0 p-0" : "aspect-[16/9] p-[18px]",
      )}
      aria-label={messages.nodeCardImportEmptyAriaLabel(kindLabel)}
      role="img"
    >
      <svg
        width="22"
        height="22"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <rect x="3" y="3" width="18" height="18" rx="4" />
        <line x1="12" y1="8" x2="12" y2="16" />
        <line x1="8" y1="12" x2="16" y2="12" />
      </svg>
    </div>
  );
}

function useNodeInternals(nodeID: string, target: RefObject<HTMLElement | null>) {
  const updateNodeInternals = useUpdateNodeInternals();
  const onResize = useContext(NodeResizeContext);
  const frame = useRef<number | null>(null);

  useEffect(() => {
    const element = target.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        updateNodeInternals(nodeID);
        onResize(nodeID);
      });
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, [nodeID, onResize, target, updateNodeInternals]);
}

function taskChipVariant(
  tone: "active" | "uncertain" | "partial" | "failed",
): "status" | "warning" | "danger" {
  switch (tone) {
    case "failed":
      return "danger";
    case "uncertain":
    case "partial":
      return "warning";
    case "active":
      return "status";
  }
}

interface NodeFrameProps {
  nodeID: string;
  name: string;
  variant: "text" | "image" | "video" | "audio";
  layoutWidth?: number;
  layoutHeight?: number;
  media?: MediaPreview | null;
  selected?: boolean;
  resizable?: boolean;
  mainCardClassName?: string;
  hidden?: boolean;
  taskLocked?: boolean;
  displayTask?: TaskSummary | null;
  afterCard?: ReactNode;
  children: ReactNode;
}

export function NodeFrame({
  nodeID,
  name,
  variant,
  layoutWidth,
  layoutHeight,
  media = null,
  selected = false,
  resizable = false,
  mainCardClassName = "",
  hidden = false,
  taskLocked = false,
  displayTask = null,
  afterCard,
  children,
}: NodeFrameProps): React.JSX.Element {
  const { messages } = useLocale();
  const root = useRef<HTMLElement>(null);
  useNodeInternals(nodeID, root);
  const toolMode = useCanvasStore(effectiveCanvasToolMode);
  const taskOverlay = taskNodeOverlayState(displayTask);
  const taskError = useTaskErrorMessage(displayTask);
  let taskBadgeTitle: string | undefined;
  if (displayTask?.status === "failed" && taskError) {
    taskBadgeTitle = taskError;
  } else if (displayTask?.status === "partial_succeeded") {
    taskBadgeTitle = taskBatchFailureSummary(displayTask) || undefined;
  }
  const multiSelected = useContext(MultiSelectionContext)?.has(nodeID) ?? false;
  const searchStore = useContext(CanvasSearchContext).store;
  const searchMatchState = useStore(searchStore, (state) => selectSearchNodeState(state, nodeID));
  const searchRanges = useStore(searchStore, (state) => state.rangesByNodeID.get(nodeID));
  const displaySize = resolveNodeDisplaySize({
    kind: variant,
    width: layoutWidth,
    height: layoutHeight,
    media,
  });
  const showResizeHandles =
    resizable && selected && !multiSelected && !hidden && toolMode === "select";
  const externalTaskBadge = variant === "audio" && Boolean(taskOverlay && displayTask);
  const taskBadge =
    taskOverlay && displayTask ? (
      <Chip
        variant={taskChipVariant(taskOverlay.tone)}
        size="xs"
        tabular
        className={cn(
          externalTaskBadge ? "flex-none" : "absolute top-1.5 right-1.5",
          "min-h-[18px] bg-media-overlay py-0.5 pr-[7px] pl-1.5 text-[11px] font-semibold leading-[1.35] [&_svg]:flex-none",
          taskOverlay.tone === "active" && "text-status-running",
        )}
        data-testid={`node-task-badge-${nodeID}`}
        data-task-status={displayTask.status}
        title={taskBadgeTitle}
      >
        {taskOverlay.tone === "active" ? (
          <LoaderCircle className="spin" size={11} />
        ) : (
          <CircleAlert size={11} />
        )}
        <span>{taskOverlay.badgeLabel}</span>
      </Chip>
    ) : null;

  return (
    <article
      ref={root}
      className={cn(
        "canvas-node overflow-visible text-ink-primary",
        `${variant}-node`,
        hidden && "is-editor-source",
      )}
      style={{ width: displaySize.width }}
      data-task-locked={taskLocked ? "true" : undefined}
      data-multi-selected={multiSelected ? "true" : undefined}
      data-search-match={searchMatchState === "none" ? undefined : searchMatchState}
      aria-busy={taskLocked ? "true" : undefined}
    >
      <div className="relative w-full">
        {externalTaskBadge ? (
          <div className="pointer-events-none absolute right-[2px] bottom-[calc(100%+6px)] left-[2px] z-[7] flex items-center justify-between gap-2">
            <NodeNameControl
              inline
              nodeID={nodeID}
              name={name}
              highlightRanges={searchRanges}
              highlightActive={searchMatchState === "current"}
            />
            {taskBadge}
          </div>
        ) : (
          <NodeNameControl
            nodeID={nodeID}
            name={name}
            highlightRanges={searchRanges}
            highlightActive={searchMatchState === "current"}
          />
        )}
        <Handle
          type="target"
          position={Position.Left}
          className="canvas-node-handle"
          aria-label={messages.nodeCardInputHandleAriaLabel()}
        />
        <Handle
          type="source"
          position={Position.Right}
          className="canvas-node-handle"
          aria-label={messages.nodeCardOutputHandleAriaLabel()}
        />
        <div
          className={cn(
            "node-main-card relative z-[6] w-full overflow-hidden rounded-sm bg-panel shadow-aperture-resting outline-none transition-[box-shadow] duration-[150ms] ease-optical",
            `${variant}-node-card`,
            variant === "text" &&
              (displaySize.explicitHeight
                ? "min-h-[126px] bg-elevated"
                : "min-h-[126px] max-h-[188px] bg-elevated"),
            variant === "video" && "bg-sunken",
            variant === "audio" && "flex h-16 flex-col px-3.5 py-3",
            mainCardClassName,
          )}
          style={
            variant === "text" && displaySize.explicitHeight
              ? { height: displaySize.height }
              : undefined
          }
          data-canvas-main-card={nodeID}
          tabIndex={-1}
        >
          {children}
          {taskOverlay && displayTask ? (
            <div
              className="pointer-events-none absolute inset-0 z-[8] overflow-hidden rounded-sm"
              data-task-tone={taskOverlay.tone}
            >
              {taskOverlay.showProgress ? (
                <div
                  className="node-task-progress absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-ink-primary/10"
                  data-testid={`node-task-progress-${nodeID}`}
                  data-indeterminate={taskOverlay.progress === undefined ? "true" : "false"}
                  aria-hidden="true"
                >
                  <span
                    className="node-task-progress-fill block h-full origin-left bg-status-running transition-transform duration-[200ms] ease-optical"
                    style={
                      taskOverlay.progress === undefined
                        ? undefined
                        : {
                            transform: `scaleX(${Math.max(0, Math.min(100, taskOverlay.progress)) / 100})`,
                          }
                    }
                  />
                </div>
              ) : null}
              {externalTaskBadge ? null : taskBadge}
            </div>
          ) : null}
        </div>
        {showResizeHandles ? (
          <NodeResizeHandles nodeID={nodeID} kind={variant} displayHeight={displaySize.height} />
        ) : null}
        {afterCard}
      </div>
    </article>
  );
}
