import {
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { NodeNameContext, type NodeNameSurface } from "@/features/canvas/contexts";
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
