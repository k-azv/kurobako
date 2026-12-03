import { Handle, Position, useUpdateNodeInternals } from "@xyflow/react";
import { useContext, useEffect, useRef, type ReactNode, type RefObject } from "react";
import type { TaskSummary } from "@/mygo";
import { taskNodeOverlayState } from "@/lib/taskState";
import { CircleAlert, LoaderCircle } from "@/components/ui/icons";
import { NodeResizeContext } from "@/features/canvas/contexts";
import { NodeNameControl } from "./NodeNameControl";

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
}: {
  nodeID: string;
  name: string;
  variant: "text" | "image" | "video" | "audio";
  mainCardClassName?: string;
  hidden?: boolean;
  taskLocked?: boolean;
  displayTask?: TaskSummary | null;
  afterCard?: ReactNode;
  children: ReactNode;
}): React.JSX.Element {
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
