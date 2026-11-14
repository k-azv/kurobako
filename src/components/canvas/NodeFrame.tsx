import { Handle, Position } from "@xyflow/react";
import { motion } from "motion/react";
import { useRef, type ReactNode } from "react";
import type { NodeReference } from "../../mygo";
import { NodeReferences } from "./NodeReferences";
import { useNodeInternals } from "./useNodeInternals";

export function NodeFrame({
  nodeID,
  variant,
  references,
  mainCardClassName = "",
  layoutID,
  hidden = false,
  children,
}: {
  nodeID: string;
  variant: "text" | "image" | "video" | "audio";
  references: NodeReference[];
  mainCardClassName?: string;
  layoutID?: string;
  hidden?: boolean;
  children: ReactNode;
}) {
  const root = useRef<HTMLElement>(null);
  useNodeInternals(nodeID, root);
  const content = (
    <>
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
        <div className={`node-main-card ${variant}-node-card ${mainCardClassName}`.trim()}>
          {children}
        </div>
      </div>
      <NodeReferences nodeID={nodeID} references={references} />
    </>
  );

  return (
    <motion.article
      ref={root}
      layoutId={layoutID}
      className={`canvas-node ${variant}-node${hidden ? " is-editor-source" : ""}`}
    >
      {content}
    </motion.article>
  );
}
