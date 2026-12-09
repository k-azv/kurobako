import { useCallback, useEffect, useMemo, useRef } from "react";
import type { RefObject } from "react";
import { api, type CanvasNode } from "@/api/client";
import { focusConnectedElement } from "@/lib/focus";
import {
  type NodeNameContextValue,
  type NodeNameEditorState,
  type NodeNameSurface,
} from "./contexts";
import type { CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";

interface UseCanvasNodeNamingOptions {
  canvas: RefObject<HTMLDivElement | null>;
  records: RefObject<CanvasNode[]>;
  nodes: CanvasFlowNode[];
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
}

export function useCanvasNodeNaming({
  canvas,
  records,
  nodes,
  reloadCanvas,
  run,
}: UseCanvasNodeNamingOptions): {
  context: NodeNameContextValue;
  renameNodeFromMenu: (nodeID: string) => void;
} {
  const editorRef = useRef<NodeNameEditorState | null>(null);
  const listenersRef = useRef(new Set<() => void>());
  const reloadCanvasRef = useRef(reloadCanvas);
  const runRef = useRef(run);
  reloadCanvasRef.current = reloadCanvas;
  runRef.current = run;

  const setActiveEditor = useCallback((next: NodeNameEditorState | null) => {
    if (editorRef.current === next) return;
    editorRef.current = next;
    for (const listener of Array.from(listenersRef.current)) {
      listener();
    }
  }, []);

  const subscribeEditor = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const getEditor = useCallback(() => editorRef.current, []);

  const closeRename = useCallback(
    (restoreFocus: boolean) => {
      const current = editorRef.current;
      setActiveEditor(null);
      if (!restoreFocus) return;
      requestAnimationFrame(() => focusConnectedElement(current?.returnFocus ?? null));
    },
    [setActiveEditor],
  );

  const beginRename = useCallback(
    (nodeID: string, surface: NodeNameSurface, returnFocus: HTMLElement | null) => {
      setActiveEditor({ nodeID, surface, returnFocus });
    },
    [setActiveEditor],
  );

  useEffect(() => {
    const current = editorRef.current;
    if (!current) return;
    if (records.current.some((record) => record.node.id === current.nodeID)) return;
    closeRename(false);
  }, [closeRename, nodes, records]);

  const saveRename = useCallback(
    async (nodeID: string, name: string, restoreFocus: boolean): Promise<boolean> => {
      let saved = false;
      try {
        await runRef.current(async () => {
          await api.nodes.renameNode(nodeID, name);
          saved = true;
          await reloadCanvasRef.current(nodeID);
        });
      } catch {
        if (!saved) return false;
      }
      closeRename(restoreFocus);
      return true;
    },
    [closeRename],
  );

  const nameFor = useCallback(
    (nodeID: string) => records.current.find((record) => record.node.id === nodeID)?.node.name,
    [records],
  );

  // 所有回调通过 ref 持有最新实现，context 引用在画布生命周期内保持恒定，避免拖拽每帧触发全量节点重渲染
  const context = useMemo<NodeNameContextValue>(
    () => ({
      subscribeEditor,
      getEditor,
      nameFor,
      beginRename,
      closeRename,
      saveRename,
    }),
    [beginRename, closeRename, getEditor, nameFor, saveRename, subscribeEditor],
  );

  const renameNodeFromMenu = useCallback(
    (nodeID: string) => {
      const trigger =
        canvas.current?.querySelector<HTMLElement>(`[data-node-name="${nodeID}"]`) ??
        canvas.current?.querySelector<HTMLElement>(
          `.react-flow__node[data-id="${nodeID}"] .node-main-card`,
        ) ??
        null;
      beginRename(nodeID, "floating", trigger);
    },
    [beginRename, canvas],
  );

  return { context, renameNodeFromMenu };
}
