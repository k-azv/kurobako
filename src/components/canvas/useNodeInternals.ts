import { useUpdateNodeInternals } from "@xyflow/react";
import { useContext, useEffect, useRef, type RefObject } from "react";
import { NodeResizeContext } from "./contexts";

export function useNodeInternals(nodeID: string, target: RefObject<HTMLElement | null>) {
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
