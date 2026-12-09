import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type RefObject,
} from "react";
import { api, type CanvasNode } from "@/api/client";
import {
  NodeNameContext,
  type NodeNameContextValue,
  type NodeNameEditorState,
  type NodeNameSurface,
} from "@/features/canvas/contexts";
import { focusConnectedElement } from "@/lib/focus";
import { enterKeyboardFocusModality } from "@/lib/focusModality";

export interface NodeNameControlProps {
  nodeID: string;
  name: string;
  surface: NodeNameSurface;
}

export function NodeNameControl({ nodeID, name, surface }: NodeNameControlProps): ReactElement {
  const context = useContext(NodeNameContext);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const isEditing = useSyncExternalStore(context.subscribeEditor, () => {
    const editor = context.getEditor();
    return editor?.nodeID === nodeID && editor.surface === surface;
  });

  const begin = () => {
    context.beginRename(nodeID, surface, triggerRef.current);
  };

  return (
    <span className={`node-name-control${isEditing ? " is-editing" : ""}`} data-surface={surface}>
      <button
        ref={triggerRef}
        type="button"
        className="node-name-trigger nodrag"
        hidden={isEditing}
        data-testid={`node-name-label-${surface}-${nodeID}`}
        data-node-name={nodeID}
        title={name}
        aria-label={`重命名节点 ${name}`}
        onDoubleClick={
          surface === "floating"
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
                begin();
              }
            : undefined
        }
        onClick={
          surface === "dock"
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
                begin();
              }
            : undefined
        }
        onKeyDown={
          surface === "floating"
            ? (event) => {
                if (event.key !== "Enter" && event.key !== "F2") return;
                event.preventDefault();
                event.stopPropagation();
                begin();
              }
            : undefined
        }
      >
        {name}
      </button>
      {isEditing ? <NodeNameEditor nodeID={nodeID} initialValue={name} surface={surface} /> : null}
    </span>
  );
}

interface NodeNameEditorProps {
  nodeID: string;
  initialValue: string;
  surface: NodeNameSurface;
}

function NodeNameEditor({ nodeID, initialValue, surface }: NodeNameEditorProps): ReactElement {
  const context = useContext(NodeNameContext);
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
      context.closeRename(false);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    const saved = await context.saveRename(nodeID, value, explicitSubmit);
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
      className="node-name-editor nodrag nowheel"
      data-testid={`node-name-input-${surface}-${nodeID}`}
      aria-label={`重命名节点 ${initialValue}`}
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
          context.closeRename(true);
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

export function useCanvasNodeNaming(options: {
  canvas: RefObject<HTMLDivElement | null>;
  records: RefObject<CanvasNode[]>;
  nodeCount: number;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
}): {
  context: NodeNameContextValue;
  renameNodeFromMenu: (nodeID: string) => void;
} {
  const { canvas, records, nodeCount, reloadCanvas, run } = options;
  const editorRef = useRef<NodeNameEditorState | null>(null);
  const listenersRef = useRef(new Set<() => void>());
  const reloadCanvasRef = useRef(reloadCanvas);
  const runRef = useRef(run);
  reloadCanvasRef.current = reloadCanvas;
  runRef.current = run;

  const setActiveEditor = useCallback((next: NodeNameEditorState | null) => {
    if (editorRef.current === next) return;
    editorRef.current = next;
    for (const listener of Array.from(listenersRef.current)) listener();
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
  }, [closeRename, nodeCount, records]);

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
    () => ({ subscribeEditor, getEditor, nameFor, beginRename, closeRename, saveRename }),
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
