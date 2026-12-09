import { Handle, Position, useUpdateNodeInternals, type Node as FlowNode } from "@xyflow/react";
import { useContext, useEffect, useRef, type ReactNode, type RefObject } from "react";
import type { MediaPreview, TaskSummary } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import { taskNodeOverlayState } from "@/lib/taskState";
import { CircleAlert, LoaderCircle } from "@/components/ui/icons";
import { NodeResizeContext } from "@/features/canvas/contexts";
import { NodeNameControl } from "@/components/shared/NodeNameControl";

interface CanvasNodeData extends Record<string, unknown> {
  name: string;
  currentAssetID: string;
  media: MediaPreview | null;
  revision: number;
  versionCount: number;
  selectedVersionID: string;
  taskLocked?: boolean;
  displayTask?: TaskSummary | null;
}

export type CanvasFlowNode = FlowNode<CanvasNodeData, NodeKind>;

export function EmptyMediaNode({ kind }: { kind: string }): React.JSX.Element {
  return (
    <div className="empty-media-node" aria-label={`导入${kind}`} role="img">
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

interface NodeFrameProps {
  nodeID: string;
  name: string;
  variant: "text" | "image" | "video" | "audio";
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
  mainCardClassName = "",
  hidden = false,
  taskLocked = false,
  displayTask = null,
  afterCard,
  children,
}: NodeFrameProps): React.JSX.Element {
  const root = useRef<HTMLElement>(null);
  useNodeInternals(nodeID, root);
  const taskOverlay = taskNodeOverlayState(displayTask);

  return (
    <article
      ref={root}
      className={`canvas-node ${variant}-node${hidden ? " is-editor-source" : ""}`}
      data-task-locked={taskLocked ? "true" : undefined}
      aria-busy={taskLocked ? "true" : undefined}
    >
      <div className="node-main-anchor">
        <NodeNameControl nodeID={nodeID} name={name} surface="floating" />
        <Handle
          type="target"
          position={Position.Left}
          className="canvas-node-handle"
          aria-label="输入连接"
        />
        <Handle
          type="source"
          position={Position.Right}
          className="canvas-node-handle"
          aria-label="输出连接"
        />
        <div
          className={`node-main-card ${variant}-node-card ${mainCardClassName}`.trim()}
          data-canvas-main-card={nodeID}
          tabIndex={-1}
        >
          {children}
          {taskOverlay && displayTask ? (
            <div className="node-task-overlay" data-task-tone={taskOverlay.tone}>
              {taskOverlay.showProgress ? (
                <div
                  className="node-task-progress"
                  data-testid={`node-task-progress-${nodeID}`}
                  data-indeterminate={taskOverlay.progress === undefined ? "true" : "false"}
                  aria-hidden="true"
                >
                  <span
                    className="node-task-progress-fill"
                    style={
                      taskOverlay.progress === undefined
                        ? undefined
                        : { width: `${taskOverlay.progress}%` }
                    }
                  />
                </div>
              ) : null}
              <span
                className="node-task-badge"
                data-testid={`node-task-badge-${nodeID}`}
                data-task-status={displayTask.status}
                title={
                  displayTask.status === "failed" && displayTask.error_message
                    ? displayTask.error_message
                    : undefined
                }
              >
                {taskOverlay.tone === "active" ? (
                  <LoaderCircle className="spin" size={11} />
                ) : (
                  <CircleAlert size={11} />
                )}
                <span>{taskOverlay.badgeLabel}</span>
              </span>
            </div>
          ) : null}
        </div>
        {afterCard}
      </div>
    </article>
  );
}
