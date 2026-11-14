import { Handle, Position } from "@xyflow/react";
import { useRef, type ReactNode } from "react";
import { useNodeInternals } from "./useNodeInternals";

export function NodeFrame({
  nodeID,
  variant,
  mainCardClassName = "",
  hidden = false,
  children,
}: {
  nodeID: string;
  variant: "text" | "image" | "video" | "audio";
  mainCardClassName?: string;
  hidden?: boolean;
  children: ReactNode;
}) {
  const root = useRef<HTMLElement>(null);
  useNodeInternals(nodeID, root);

  return (
    <article
      ref={root}
      className={`canvas-node ${variant}-node${hidden ? " is-editor-source" : ""}`}
    >
      <div className="node-main-anchor">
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
        >
          {children}
        </div>
      </div>
    </article>
  );
}
