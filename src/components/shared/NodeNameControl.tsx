import { createContext, useContext, useEffect, useRef, useState, type ReactElement } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { enterKeyboardFocusModality } from "@/lib/focusModality";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export interface NodeNameEditorState {
  nodeID: string;
  returnFocus: HTMLElement | null;
}

export interface NodeNameEditorStoreState {
  readonly editor: NodeNameEditorState | null;
}

export interface NodeNameContextValue {
  editorStore: StoreApi<NodeNameEditorStoreState>;
  nameFor: (nodeID: string) => string | undefined;
  beginRename: (nodeID: string, returnFocus: HTMLElement | null) => void;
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
}

export function NodeNameControl({ nodeID, name }: NodeNameControlProps): ReactElement {
  const { messages } = useLocale();
  const context = useContext(NodeNameContext);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const isEditing = useStore(context.editorStore, (state) => state.editor?.nodeID === nodeID);

  const begin = () => {
    context.beginRename(nodeID, triggerRef.current);
  };

  return (
    <span
      className={cn(
        "node-name-control absolute bottom-[calc(100%+6px)] left-[2px] z-[7] min-w-0 max-w-[calc(100%-4px)]",
        isEditing && "is-editing",
      )}
      data-surface="floating"
    >
      <button
        ref={triggerRef}
        type="button"
        className={cn(
          "node-name-trigger nodrag w-full min-w-0 cursor-default truncate rounded-xs border-0 bg-transparent px-1 py-px text-left text-[11px] font-medium leading-[1.35] tracking-[0.01em] text-ink-secondary opacity-[0.72] transition-[background-color,color,opacity] duration-[160ms] ease-optical hover:bg-interactive-rest motion-reduce:transition-none",
          isEditing ? "hidden" : "block",
        )}
        hidden={isEditing}
        data-testid={`node-name-label-floating-${nodeID}`}
        data-node-name={nodeID}
        title={name}
        aria-label={messages.sharedRenameNodeAriaLabel(name)}
        onDoubleClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          begin();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== "F2") return;
          event.preventDefault();
          event.stopPropagation();
          begin();
        }}
      >
        {name}
      </button>
      {isEditing ? <NodeNameEditor nodeID={nodeID} initialValue={name} /> : null}
    </span>
  );
}

interface NodeNameEditorProps {
  nodeID: string;
  initialValue: string;
}

function NodeNameEditor({ nodeID, initialValue }: NodeNameEditorProps): ReactElement {
  const { messages } = useLocale();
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
      className="node-name-editor nodrag nowheel block h-[20px] w-[180px] max-w-full rounded-xs border border-border-strong bg-panel px-1.5 py-px text-[11px] font-medium leading-[1.35] text-ink-primary focus:border-ink-primary/40"
      data-testid={`node-name-input-floating-${nodeID}`}
      aria-label={messages.sharedRenameNodeAriaLabel(initialValue)}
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
