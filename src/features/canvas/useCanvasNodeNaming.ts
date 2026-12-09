import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { createStore } from "zustand/vanilla";
import { api, type CanvasNode } from "@/api/client";
import type {
  NodeNameContextValue,
  NodeNameEditorState,
  NodeNameEditorStoreState,
  NodeNameSurface,
} from "@/components/shared/NodeNameControl";
import { focusConnectedElement } from "@/lib/focus";

export function useCanvasNodeNaming(options: {
  canvas: RefObject<HTMLDivElement | null>;
  records: RefObject<CanvasNode[]>;
  storeRecords: readonly CanvasNode[];
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
}): {
  context: NodeNameContextValue;
  renameNodeFromMenu: (nodeID: string) => void;
} {
  const { canvas, records, storeRecords, reloadCanvas, run } = options;
  const editorStore = useMemo(
    () => createStore<NodeNameEditorStoreState>(() => ({ editor: null })),
    [],
  );
  const reloadCanvasRef = useRef(reloadCanvas);
  const runRef = useRef(run);
  reloadCanvasRef.current = reloadCanvas;
  runRef.current = run;

  const setActiveEditor = useCallback(
    (next: NodeNameEditorState | null) => {
      if (editorStore.getState().editor === next) return;
      editorStore.setState({ editor: next });
    },
    [editorStore],
  );

  const closeRename = useCallback(
    (restoreFocus: boolean) => {
      const current = editorStore.getState().editor;
      setActiveEditor(null);
      if (!restoreFocus) return;
      requestAnimationFrame(() => focusConnectedElement(current?.returnFocus ?? null));
    },
    [editorStore, setActiveEditor],
  );

  const beginRename = useCallback(
    (nodeID: string, surface: NodeNameSurface, returnFocus: HTMLElement | null) => {
      setActiveEditor({ nodeID, surface, returnFocus });
    },
    [setActiveEditor],
  );

  useEffect(() => {
    const current = editorStore.getState().editor;
    if (!current) return;
    if (storeRecords.some((record) => record.node.id === current.nodeID)) return;
    closeRename(false);
  }, [closeRename, editorStore, storeRecords]);

  const saveRename = useCallback(
    async (nodeID: string, name: string, restoreFocus: boolean): Promise<boolean> => {
      const activeSession = editorStore.getState().editor;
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
      if (editorStore.getState().editor === activeSession) {
        closeRename(restoreFocus);
      }
      return true;
    },
    [closeRename, editorStore],
  );

  const nameFor = useCallback(
    (nodeID: string) => records.current.find((record) => record.node.id === nodeID)?.node.name,
    [records],
  );

  // 所有回调通过 ref 持有最新实现，context 引用在画布生命周期内保持恒定，避免拖拽每帧触发全量节点重渲染
  const context = useMemo<NodeNameContextValue>(
    () => ({ editorStore, nameFor, beginRename, closeRename, saveRename }),
    [beginRename, closeRename, editorStore, nameFor, saveRename],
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
