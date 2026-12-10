import { createContext, useContext, useEffect, useRef, useState, type ReactElement } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { enterKeyboardFocusModality } from "@/lib/focusModality";
import { cn } from "@/lib/utils";

export type NodeNameSurface = "floating" | "dock";

export interface NodeNameEditorState {
  nodeID: string;
  surface: NodeNameSurface;
  returnFocus: HTMLElement | null;
}

export interface NodeNameEditorStoreState {
  readonly editor: NodeNameEditorState | null;
}

export interface NodeNameContextValue {
  editorStore: StoreApi<NodeNameEditorStoreState>;
  nameFor: (nodeID: string) => string | undefined;
  beginRename: (nodeID: string, surface: NodeNameSurface, returnFocus: HTMLElement | null) => void;
  closeRename: (restoreFocus: boolean) => void;
  saveRename: (nodeID: string, name: string, restoreFocus: boolean) => Promise<boolean>;
}

const defaultEditorStore = createStore<NodeNameEditorStoreState>(() => ({ editor: null }));

export const NodeNameContext = createContext<NodeNameContextValue>({
  editorStore: defaultEditorStore,
  nameFor: () => undefined,
  beginRename: () => {},
  closeRename: () => {},
  saveRename: async () => false,
});

export interface NodeNameControlProps {
  nodeID: string;
  name: string;
  surface: NodeNameSurface;
}

export function NodeNameControl({ nodeID, name, surface }: NodeNameControlProps): ReactElement {
  const context = useContext(NodeNameContext);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const isEditing = useStore(
    context.editorStore,
    (state) => state.editor?.nodeID === nodeID && state.editor.surface === surface,
  );

  const begin = () => {
    context.beginRename(nodeID, surface, triggerRef.current);
  };

  return (
    <span
      className={cn(
        "node-name-control min-w-0",
        surface === "dock"
          ? "static max-w-[148px] flex-[0_1_auto]"
          : "absolute bottom-[calc(100%+6px)] left-[2px] z-[7] max-w-[calc(100%-4px)]",
        isEditing && "is-editing",
      )}
      data-surface={surface}
    >
      <button
        ref={triggerRef}
        type="button"
        className={cn(
          "node-name-trigger nodrag w-full min-w-0 truncate rounded-xs border-0 bg-transparent text-left text-[11px] font-medium leading-[1.35] tracking-[0.01em] text-ink-secondary transition-[background-color,color,opacity] duration-[160ms] ease-optical hover:bg-interactive-rest motion-reduce:transition-none",
          isEditing ? "hidden" : "block",
          surface === "dock"
            ? "min-h-6 cursor-text px-[5px] py-0.5 opacity-[0.82] hover:text-ink-primary hover:opacity-100"
            : "cursor-default px-1 py-px opacity-[0.72]",
        )}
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
      className={cn(
        "node-name-editor nodrag nowheel max-w-full rounded-xs border border-border-strong bg-panel text-[11px] font-medium leading-[1.35] text-ink-primary focus:border-ink-primary/40",
        surface === "dock"
          ? "min-h-6 w-[148px] px-1.5 py-0.5"
          : "min-h-[22px] w-[180px] px-1.5 py-px",
      )}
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
