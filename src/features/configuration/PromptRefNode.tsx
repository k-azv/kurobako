import { mergeAttributes, Node as TiptapNode } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { createContext, useContext, type ReactElement } from "react";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { CircleAlert, XIcon } from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { resolvePromptRefState, type PromptReferenceItem } from "./promptReferences";

export interface PromptRefContextValue {
  bySlotID: ReadonlyMap<string, PromptReferenceItem>;
  lastValidLabels: ReadonlyMap<string, string>;
  readOnly: boolean;
  onHighlightSlot?: (slotID: string | null) => void;
}

export const PromptRefContext = createContext<PromptRefContextValue>({
  bySlotID: new Map(),
  lastValidLabels: new Map(),
  readOnly: false,
});

function PromptRefNodeView({ node, deleteNode }: NodeViewProps): ReactElement {
  const { messages } = useLocale();
  const ctx = useContext(PromptRefContext);
  const slotID = String(node.attrs.slotId ?? "");
  const fallbackLabel = String(node.attrs.fallbackLabel ?? "");
  const resolved = resolvePromptRefState(
    { slot_id: slotID, fallback_label: fallbackLabel },
    ctx.bySlotID,
    ctx.lastValidLabels,
  );
  const item = resolved.item;

  let tooltipText = "";
  if (!resolved.valid) {
    tooltipText = resolved.reason;
  } else if (item?.kind === "text") {
    tooltipText = item.textBodySummary;
  } else if (item?.fixedRole) {
    tooltipText = item.roleLabel;
  }

  const handleHighlightEnter = () => {
    if (resolved.valid && slotID) {
      ctx.onHighlightSlot?.(slotID);
    }
  };
  const handleHighlightLeave = () => {
    if (resolved.valid && slotID) {
      ctx.onHighlightSlot?.(null);
    }
  };

  let leadingVisual: ReactElement;
  if (!resolved.valid || !item) {
    leadingVisual = (
      <CircleAlert size={12} className="flex-none text-status-failed" aria-hidden="true" />
    );
  } else if (item.kind === "text") {
    leadingVisual = (
      <b
        className="grid size-3.5 flex-none place-items-center rounded-full bg-interactive-strong font-mono text-[11px] leading-none text-ink-secondary"
        aria-hidden="true"
      >
        T
      </b>
    );
  } else {
    leadingVisual = (
      <span
        className="grid size-3.5 flex-none place-items-center overflow-hidden rounded-micro bg-interactive-hover [&_img]:size-full [&_img]:object-cover"
        aria-hidden="true"
      >
        <MediaAssetVisual
          kind={item.kind}
          media={item.slot.media}
          name={item.slot.media?.name}
          mode={item.kind === "image" ? "thumbnail" : "icon"}
        />
      </span>
    );
  }

  let invalidAriaLabel: string | undefined;
  if (!resolved.valid) {
    invalidAriaLabel = resolved.reason ? `${resolved.label} — ${resolved.reason}` : resolved.label;
  }

  const pill = (
    <span
      className={cn(
        "prompt-ref-pill mx-0.5 inline-flex max-w-[200px] items-center gap-1 rounded-xs py-px pr-1.5 pl-1 align-middle text-xs leading-[1.35] font-medium select-none outline-none transition-colors duration-150 ease-optical",
        resolved.valid
          ? "border border-border-strong bg-interactive-active text-ink-primary hover:bg-interactive-strong"
          : "is-invalid border border-status-failed-border bg-status-failed-soft text-status-failed",
      )}
      data-testid="prompt-ref-pill"
      data-slot-id={slotID}
      data-valid={resolved.valid ? "true" : "false"}
      aria-invalid={!resolved.valid ? "true" : undefined}
      aria-label={invalidAriaLabel}
      tabIndex={0}
      onMouseEnter={handleHighlightEnter}
      onMouseLeave={handleHighlightLeave}
      onFocus={handleHighlightEnter}
      onBlur={handleHighlightLeave}
      onKeyDown={(event) => {
        if (!ctx.readOnly && (event.key === "Backspace" || event.key === "Delete")) {
          event.preventDefault();
          event.stopPropagation();
          ctx.onHighlightSlot?.(null);
          deleteNode();
        }
      }}
    >
      {leadingVisual}
      <span className="truncate">{resolved.label}</span>
      {!ctx.readOnly ? (
        <button
          type="button"
          className="ml-0.5 grid size-3.5 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-current opacity-70 transition-opacity hover:bg-interactive-strong hover:opacity-100"
          data-testid="prompt-ref-remove"
          aria-label={messages.panelRemovePromptRefAriaLabel(resolved.label)}
          tabIndex={-1}
          onMouseDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            ctx.onHighlightSlot?.(null);
            deleteNode();
          }}
        >
          <XIcon size={10} aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );

  return (
    <NodeViewWrapper
      as="span"
      className="prompt-ref-node inline-flex align-middle"
      contentEditable={false}
    >
      {tooltipText ? (
        <TooltipHint label={tooltipText} delay={0}>
          {pill}
        </TooltipHint>
      ) : (
        pill
      )}
    </NodeViewWrapper>
  );
}

export const PromptRefNode = TiptapNode.create({
  name: "promptRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      slotId: {
        default: "",
        parseHTML: (element) =>
          element.getAttribute("data-slot-id") ?? element.getAttribute("slotid") ?? "",
        renderHTML: (attributes) =>
          attributes.slotId ? { "data-slot-id": String(attributes.slotId) } : {},
      },
      fallbackLabel: {
        default: "",
        parseHTML: (element) =>
          element.getAttribute("data-fallback-label") ??
          element.getAttribute("fallbacklabel") ??
          "",
        renderHTML: (attributes) =>
          attributes.fallbackLabel
            ? { "data-fallback-label": String(attributes.fallbackLabel) }
            : {},
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-prompt-ref]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { "data-prompt-ref": "" })];
  },
  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        const { state, view } = this.editor;
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        const before = $from.nodeBefore;
        if (before && before.type.name === this.name) {
          view.dispatch(state.tr.delete($from.pos - before.nodeSize, $from.pos).scrollIntoView());
          return true;
        }
        return false;
      },
    };
  },
  addNodeView() {
    return ReactNodeViewRenderer(PromptRefNodeView, { as: "span" });
  },
});
